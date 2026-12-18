import json
import tempfile
import threading
import unittest
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import parse_qs, urlsplit
from urllib.request import urlopen

from quota import (QuotaError, Snapshot, baseline_limit, count_calls, estimate,
                   handler_for, loopback_url, page_reader, save_state)

NOW = datetime(2026, 1, 19, 0, 5, tzinfo=timezone.utc)
START = "2026-01-19T00:00:00+00:00"
STATE = {"provider": "tc-plan", "calibrated_at": START, "windows": {
    "five_hours": {"remaining": 3, "limit": 10},
    "week": {"remaining": 8, "limit": 20},
    "month": {"remaining": 1, "limit": 30},
}}


def row(t, status=200, **extra):
    return {"provider": "tc-plan", "t": f"2026-01-19T00:{t}:00Z", "status": status, **extra}


def page(offset, total, rows):
    return {"offset": offset, "total": total, "rows": rows}


def server_for(handler):
    server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
    worker = threading.Thread(target=server.serve_forever, daemon=True)
    worker.start()
    return server, worker


def stop(server, worker):
    server.shutdown()
    server.server_close()
    worker.join()


class QuotaTests(unittest.TestCase):
    def test_counts_selected_2xx_only_excludes_ambiguous_and_saturates(self):
        rows = [row("06"), row("04", rejected=True), row("04", source="log"), row("04", computer="remote"),
                row("04", provider="other"), row("03", 503), row("03", 429),
                row("02"), row("01", 201), row("00")]
        out = estimate(STATE, lambda *_: page(0, len(rows), rows), NOW)
        self.assertEqual((2, 1), (out["counted_calls"], out["uncertain_calls"]))
        self.assertEqual({"used": 9, "remaining": 1, "limit": 10}, out["five_hours"])
        self.assertEqual(6, out["week"]["remaining"])
        self.assertEqual(0, out["month"]["remaining"])

    def test_paginates_and_filters_nonmatching_key(self):
        pages = {0: [row("04", providerKeyId="too")], 1: [row("03", providerKeyId="right"), row("00")]}
        seen = []

        def fetch(params, _):
            self.assertEqual("through", params["via"])
            self.assertEqual("all", params["period"])
            seen.append(params["offset"])
            return page(params["offset"], 3, pages[params["offset"]])

        s = {**STATE, "key_id": "right"}
        self.assertEqual(1, estimate(s, fetch, NOW)["counted_calls"])
        self.assertEqual([0, 1], seen)

    def test_retries_moving_pages_instead_of_counting_twice(self):
        answer = iter([page(0, 2, [row("04")]), page(1, 3, [row("04")]),
                       page(0, 3, [row("04"), row("03"), row("02")])])
        self.assertEqual(3, estimate(STATE, lambda *_: next(answer), NOW)["counted_calls"])

    def test_invalid_ledger_does_not_look_like_full_quota(self):
        with self.assertRaises(QuotaError):
            estimate(STATE, lambda *_: {"error": "bad credentials"}, NOW)

    def test_recalibration_busts_cache(self):
        with tempfile.TemporaryDirectory() as d:
            f = Path(d) / "state.json"
            save_state(f, STATE)
            s = Snapshot(f, lambda *_: page(0, 0, []))
            self.assertEqual(3, s.read()["five_hours"]["remaining"])
            update = {**STATE, "windows": {**STATE["windows"], "five_hours": {"remaining": 5, "limit": 10}}}
            save_state(f, update)
            self.assertEqual(5, s.read()["five_hours"]["remaining"])

    def test_url_must_be_loopback_and_limits_bounded(self):
        for base in ("http://169.254.169.254", "http://localhost@evil.example", "https://127.0.0.1",
                     "http://127.0.0.1/anything", "http://localhost:1?a=key"):
            with self.assertRaises(QuotaError):
                loopback_url(base)
        self.assertEqual({"remaining": 0, "limit": 100}, baseline_limit("0/100"))

    def test_mock_magpie_http_to_quota_card(self):
        requests = []

        class Gateway(BaseHTTPRequestHandler):
            def log_message(self, *_): pass

            def do_GET(self):
                requests.append((urlsplit(self.path).path, parse_qs(urlsplit(self.path).query),
                                 self.headers.get("Authorization")))
                data = json.dumps(page(0, 0, [])).encode()
                self.send_response(200)
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

        try:
            upstream, tu = server_for(Gateway)
        except PermissionError as exc:
            self.skipTest(f"host cannot open loopback port: {exc}")
        try:
            with tempfile.TemporaryDirectory() as d:
                f = Path(d) / "state.json"
                save_state(f, STATE)
                s = Snapshot(f, page_reader(f"http://127.0.0.1:{upstream.server_port}"))
                downstream = ThreadingHTTPServer(("127.0.0.1", 0), BaseHTTPRequestHandler)
                downstream.RequestHandlerClass = handler_for(s, downstream.server_port)
                td = threading.Thread(target=downstream.serve_forever, daemon=True)
                td.start()
                try:
                    with urlopen(f"http://127.0.0.1:{downstream.server_port}/quota") as resp:
                        out = json.load(resp)
                    self.assertEqual((7, 10), (out["five_hours"]["used"], out["five_hours"]["limit"]))
                    self.assertEqual("/v1/magpie/usage/requests", requests[0][0])
                    self.assertEqual(["tc-plan"], requests[0][1]["provider"])
                    self.assertIsNone(requests[0][2])
                    with self.assertRaises(HTTPError) as err:
                        urlopen(f"http://127.0.0.1:{downstream.server_port}/not-a-route")
                    self.assertEqual(404, err.exception.code)
                finally:
                    stop(downstream, td)
        finally:
            stop(upstream, tu)


if __name__ == "__main__":
    unittest.main()
