"""Local, read-only estimator for Tencent Coding Plan via Magpie."""
import argparse
import json
import os
import tempfile
import threading
import time
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.error import URLError
from urllib.parse import urlencode, urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

WINDOWS = ("five_hours", "week", "month")
DEFAULT_STATE = Path.home() / ".magpie-tencent-coding-plan" / "state.json"
UTC = timezone.utc


class QuotaError(Exception):
    pass


def parse_time(value):
    date = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if date.tzinfo is None:
        raise ValueError("timestamp needs a timezone")
    return date.astimezone(UTC)


def baseline_limit(value):
    left, sep, limit = value.partition("/")
    if not sep or not left.isdecimal() or not limit.isdecimal():
        raise argparse.ArgumentTypeError("expected REMAINING/LIMIT, e.g. 800/1200")
    left, limit = int(left), int(limit)
    if not 0 <= left <= limit or not 0 < limit <= 1_000_000_000:
        raise argparse.ArgumentTypeError("expected 0 <= remaining <= limit <= 1000000000")
    return {"remaining": left, "limit": limit}


def save_state(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(data, f, ensure_ascii=False)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
    finally:
        Path(tmp).unlink(missing_ok=True)


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def loopback_url(base):
    u = urlsplit(base)
    if (u.scheme != "http" or u.hostname not in {"127.0.0.1", "localhost", "::1"}
            or u.username is not None or u.password is not None
            or u.path not in {"", "/"} or u.query or u.fragment):
        raise QuotaError("Magpie URL must be a local HTTP origin, e.g. http://127.0.0.1:3425")
    return base.rstrip("/")


def page_reader(base):
    endpoint = loopback_url(base) + "/v1/magpie/usage/requests"
    opener = build_opener(ProxyHandler({}), NoRedirect())

    def fetch(params, timeout):
        try:
            req = Request(endpoint + "?" + urlencode(params),
                          headers={"Accept": "application/json"})
            with opener.open(req, timeout=timeout) as r:
                raw = r.read(16_000_001)
                if len(raw) > 16_000_000:
                    raise QuotaError("Magpie returned too much usage data")
                return json.loads(raw)
        except (OSError, URLError, ValueError, TimeoutError):
            raise QuotaError("Unable to read local Magpie usage. Check its address and access.") from None

    return fetch


def count_calls(fetch, provider, start, end, key_id=None):
    # Read the ledger, not asynchronous onUsage events. Use a fixed end
    # so new rows cannot be charged in this sample; retry a moving page set.
    deadline = time.monotonic() + 8
    for _ in range(3):
        offset, total, count, uncertain = 0, None, 0, 0
        while offset <= 100_000:
            seconds = deadline - time.monotonic()
            if seconds <= 0:
                raise QuotaError("Magpie usage scan timed out; retry or recalibrate")
            page = fetch({"provider": provider, "via": "through", "period": "all",
                          "offset": offset, "limit": 500}, min(3, seconds))
            if not isinstance(page, dict):
                raise QuotaError("Unsupported Magpie usage response")
            rows, reported_total = page.get("rows"), page.get("total")
            if (not isinstance(rows, list) or type(reported_total) is not int
                    or type(page.get("offset")) is not int or reported_total < 0):
                raise QuotaError("Unsupported Magpie usage response")
            if page["offset"] != offset or total is not None and total != reported_total:
                break
            total = reported_total
            older = False
            for row in rows:
                if not isinstance(row, dict):
                    raise QuotaError("Invalid Magpie usage row")
                try:
                    ts = parse_time(row["t"])
                except (AttributeError, KeyError, ValueError, TypeError):
                    raise QuotaError("Invalid Magpie usage timestamp") from None
                if ts <= start:
                    older = True
                if (not start < ts <= end or row.get("provider") != provider
                        or row.get("source") or row.get("rejected") or row.get("computer")
                        or key_id and row.get("providerKeyId") != key_id):
                    continue
                status = row.get("status")
                if type(status) is int and 200 <= status < 300 and not row.get("canceled"):
                    count += 1
                elif status in (None, 0, 408, 499) or type(status) is int and status >= 500 or row.get("canceled"):
                    uncertain += 1
            # The Magpie ledger is newest first.
            if older or offset + len(rows) >= total:
                return count, uncertain
            if not rows:
                raise QuotaError("Magpie returned an incomplete usage page")
            offset += len(rows)
        else:
            raise QuotaError("Too much usage history; refresh the manual baseline")
    raise QuotaError("Magpie usage changed during pagination; retry in a moment")


def estimate(state, fetch, now):
    start = parse_time(state["calibrated_at"])
    if now < start:
        raise QuotaError("Calibration time is in the future")
    count, uncertain = count_calls(fetch, state["provider"], start, now, state.get("key_id"))
    windows = {}
    for window in WINDOWS:
        entry = state["windows"][window]
        limit = entry["limit"]
        remaining = max(0, entry["remaining"] - count)
        windows[window] = {"used": limit - remaining, "limit": limit, "remaining": remaining}
    return {"estimate": True, "calibrated_at": start.isoformat(), "checked_at": now.isoformat(),
            "provider": state["provider"], "counted_calls": count, "uncertain_calls": uncertain,
            "calibration_over_5h_old": (now - start).total_seconds() >= 5 * 3600, **windows}


class Snapshot:
    def __init__(self, path, fetch):
        self.path, self.fetch = path, fetch
        self.lock = threading.Lock()
        self.cache = None

    def read(self):
        # Read the same bytes used as the cache key; a recalibration takes effect immediately.
        with self.lock:
            try:
                raw = self.path.read_bytes()
            except FileNotFoundError:
                raise QuotaError("Run calibrate first") from None
            now = time.monotonic()
            if self.cache and self.cache[0] == raw and now - self.cache[1] < 15:
                return self.cache[2]
            try:
                state = json.loads(raw)
                result = estimate(state, self.fetch, datetime.now(UTC))
            except (ValueError, KeyError, TypeError):
                raise QuotaError("Invalid calibration file; run calibrate again") from None
            self.cache = (raw, time.monotonic(), result)
            return result


def handler_for(snapshot, port):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_):
            # Magpie can attach supplier credentials; never log incoming headers or URLs.
            pass

        def do_GET(self):
            if self.headers.get("Host") not in {f"127.0.0.1:{port}", f"localhost:{port}"}:
                return self.respond(403, {"error": "Only local requests are allowed"})
            if self.path == "/health":
                return self.respond(200, {"ok": True})
            if self.path != "/quota":
                return self.respond(404, {"error": "Not found"})
            try:
                return self.respond(200, snapshot.read())
            except (QuotaError, OSError) as exc:
                msg = str(exc) if isinstance(exc, QuotaError) else "Unable to read calibration"
                return self.respond(503, {"error": msg})

        def respond(self, status, obj):
            body = json.dumps(obj, ensure_ascii=False).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    return Handler


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--state", type=Path, default=DEFAULT_STATE)
    subs = p.add_subparsers(dest="command", required=True)
    c = subs.add_parser("calibrate", help="enter three remaining/limit pairs from Tencent")
    c.add_argument("--provider", required=True, help="Magpie provider ID, not Tencent API key")
    c.add_argument("--key-id", help="optional Magpie key fingerprint if provider has multiple keys")
    for flag in WINDOWS:
        c.add_argument("--" + flag.replace("_", "-"), type=baseline_limit, required=True)
    c.add_argument("--at", type=parse_time, help="time the values were read, ISO8601 with offset")
    for cmd in ("serve", "status"):
        sub = subs.add_parser(cmd)
        sub.add_argument("--magpie-url", default="http://127.0.0.1:3425")
        if cmd == "serve":
            sub.add_argument("--port", type=int, default=8765)
    a = p.parse_args()
    try:
        if a.command == "calibrate":
            now = datetime.now(UTC)
            if a.at and a.at > now:
                raise QuotaError("Calibration time is in the future")
            if not a.provider.strip() or a.provider.strip().lower().startswith(("sk-", "bearer ")):
                raise QuotaError("Use the Magpie provider ID, never an API key")
            if a.key_id and a.key_id.strip().lower().startswith(("sk-", "bearer ")):
                raise QuotaError("Use the Magpie key fingerprint, never an API key")
            save_state(a.state, {"provider": a.provider.strip(), "key_id": a.key_id,
                                 "calibrated_at": (a.at or now).isoformat(),
                                 "windows": {w: getattr(a, w) for w in WINDOWS}})
            print("Calibration saved. Use status to read the estimate.")
            return
        snapshot = Snapshot(a.state, page_reader(a.magpie_url))
        if a.command == "status":
            print(json.dumps(snapshot.read(), ensure_ascii=False, indent=2))
        else:
            if not 1 <= a.port <= 65535:
                raise QuotaError("Invalid port")
            with ThreadingHTTPServer(("127.0.0.1", a.port), handler_for(snapshot, a.port)) as server:
                print(f"Local quota: http://127.0.0.1:{a.port}/quota", flush=True)
                try:
                    server.serve_forever()
                except KeyboardInterrupt:
                    pass
    except (QuotaError, OSError, OverflowError) as exc:
        p.exit(1, f"Error: {exc}\n")


if __name__ == "__main__":
    main()
