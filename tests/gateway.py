"""Linux smoke test against a real Magpie CLI in an isolated home, with local model servers."""
import json
import os
import shutil
import subprocess
import tempfile
import threading
import time
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path


class Upstream(BaseHTTPRequestHandler):
    def do_POST(self):
        self.rfile.read(int(self.headers.get("Content-Length", 0)))
        primary = self.path.startswith("/coding/")
        message = {"role": "assistant", "content": "Tencent" if primary else "Spare"}
        choice = {"index": 0, "delta" if primary else "message": message, "finish_reason": "stop"}
        body = json.dumps({"id": "x", "object": "chat.completion.chunk" if primary else "chat.completion",
                           "model": "test-model", "created": 1, "choices": [choice]})
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream" if primary else "application/json")
        self.end_headers()
        if primary:
            body = "data: " + body + "\n\ndata: [DONE]\n\n"
        self.wfile.write(body.encode())


with tempfile.TemporaryDirectory() as home, ThreadingHTTPServer(("127.0.0.1", 0), Upstream) as server:
    threading.Thread(target=server.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{server.server_port}"
    target = Path(home) / "plugin"
    shutil.copytree("src", target / "src")
    shutil.copytree("page", target / "page")
    shutil.copy("package.json", target)
    entry = target / "src/index.ts"
    entry.write_text(entry.read_text().replace("https://api.lkeap.cloud.tencent.com", base))
    assert base in entry.read_text()
    with ThreadingHTTPServer(("127.0.0.1", 0), Upstream) as probe:
        addr = f"127.0.0.1:{probe.server_port}"
    env = dict(PATH=os.environ["PATH"], HOME=home, MAGPIE_ADDR=addr,
               MAGPIE_BUN=shutil.which("bun"), NO_PROXY="127.0.0.1,localhost")

    def cli(*args, answer=None):
        subprocess.run(["magpie", *args], env=env, cwd=home, input=answer, text=True, check=True, timeout=30)

    cli("plugin", "add", str(target))
    cli("provider", "add", "spare", "url="+base+"/v1", "key=dummy", "models=test-model")
    at = int(time.time()*1000)
    options = {"models": ["test-model"], "free": True, "calibration": {
        "at": at, "plan": "Lite", "left": [1200, 1, 18000], "weekly": at+20000, "monthly": at+86400000}}
    cli("plugin", "options", str(target), json.dumps(options))
    cli("plugin", "login", "tencent-coding-plan", answer="sk-sp-test\n")
    cli("group", "add", "verify", "models=tencent-coding-plan/test-model,spare/test-model", "routing=order", "stays=off")
    cli("group", "add", "expiry", "models=spare/test-model,tencent-coding-plan/test-model", "routing=expiring", "stays=off")
    gateway = subprocess.Popen(["magpie", "serve"], env=env, cwd=home, stdout=subprocess.DEVNULL)
    url = "http://"+addr+"/v1/"
    def check(group, expected):
        data = {"model": "group/"+group, "messages": [{"role": "user", "content": "test"}]}
        req = urllib.request.Request(url+"chat/completions", json.dumps(data).encode(), {"Content-Type": "application/json"})
        with urllib.request.urlopen(req, timeout=10) as response:
            actual = json.load(response)["choices"][0]["message"]["content"]
        print(group, actual, flush=True)
        assert actual == expected, (actual, expected)
    try:
        for _ in range(40):
            try:
                with urllib.request.urlopen(url+"models", timeout=2) as response:
                    if b"group/verify" in response.read():
                        break
            except OSError:
                time.sleep(.25)
        else:
            raise RuntimeError("Gateway unavailable")
        check("verify", "Tencent")
        check("verify", "Spare")
        time.sleep(max(0, at/1000+23-time.time()))
        check("verify", "Tencent")
        check("expiry", "Tencent")
        # Magpie converts an Anthropic Messages client to the configured Chat upstream.
        payload = {"model": "group/verify", "max_tokens": 64, "messages": [{"role":"user","content":"test"}]}
        req = urllib.request.Request(url+"messages", json.dumps(payload).encode(),
                                     {"Content-Type":"application/json", "anthropic-version":"2023-06-01"})
        with urllib.request.urlopen(req, timeout=10) as response:
            assert json.load(response)["content"][0]["text"] == "Tencent"
        print("Messages client passed")
    finally:
        gateway.terminate()
        gateway.wait(timeout=10)
