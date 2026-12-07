#!/usr/bin/env python3
"""Dev server for DoomSeek with no-store caching and a nav-state debug endpoint.

    python devserver.py [--port 8080] [--root website]

Endpoints added on top of the plain static files:

    POST /__navstate   body: JSON snapshot of the navigator state (stored)
    GET  /__navstate   the last stored snapshot
    GET  /__navlog     the last 200 stored snapshots (one per line)
    GET  /__navreset   clears the stored snapshots
    GET  /__health     "ok"

Everything is served with `Cache-Control: no-store` so the browser never runs
a stale copy of the JS (the service worker used to hide edits).
"""
import argparse
import json
import os
import threading
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

LOG = []
LOG_LOCK = threading.Lock()
MAX_LOG = 200


class Handler(SimpleHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def end_headers(self):
        self.send_header("Cache-Control", "no-store, no-cache, must-revalidate")
        self.send_header("Pragma", "no-cache")
        self.send_header("Expires", "0")
        super().end_headers()

    def send_head(self):
        # Never answer 304: the browser would keep its cached (old) body and the
        # page would run stale JS. Always send the file as-is.
        if "If-Modified-Since" in self.headers:
            del self.headers["If-Modified-Since"]
        if "If-None-Match" in self.headers:
            del self.headers["If-None-Match"]
        return SimpleHTTPRequestHandler.send_head(self)

    def log_message(self, fmt, *args):
        pass

    def _send_json(self, code, payload):
        body = json.dumps(payload).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        path = self.path.split("?")[0]
        if path == "/__health":
            return self._send_json(200, {"ok": True})
        if path == "/appServiceWorker.js":
            # Development: no service worker at all. Failing the registration
            # makes the app boot in "classic" mode, where every script URL
            # carries the manifest version (?v=...) and the browser can never
            # run a stale cached copy.
            self.send_error(404, "service worker disabled in development")
            return
        if path == "/__navstate":
            with LOG_LOCK:
                last = LOG[-1] if LOG else None
            return self._send_json(200, last if last is not None else {})
        if path == "/__navlog":
            with LOG_LOCK:
                items = list(LOG)
            body = "\n".join(json.dumps(i) for i in items).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/x-ndjson; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        if path == "/__navreset":
            with LOG_LOCK:
                LOG.clear()
            return self._send_json(200, {"ok": True})
        return super().do_GET()

    def do_POST(self):
        path = self.path.split("?")[0]
        if path == "/__navstate":
            length = int(self.headers.get("Content-Length") or 0)
            raw = self.rfile.read(length) if length else b"{}"
            try:
                data = json.loads(raw.decode("utf-8"))
            except Exception:
                data = {"raw": raw.decode("utf-8", "replace")}
            with LOG_LOCK:
                LOG.append(data)
                if len(LOG) > MAX_LOG:
                    del LOG[:len(LOG) - MAX_LOG]
            return self._send_json(200, {"ok": True})
        self.send_error(404)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=8080)
    parser.add_argument("--root", default=os.path.join(os.path.dirname(os.path.abspath(__file__)), "website"))
    args = parser.parse_args()

    os.chdir(args.root)
    server = ThreadingHTTPServer(("127.0.0.1", args.port), Handler)
    server.daemon_threads = True
    print("dev server on http://127.0.0.1:%d/ (root=%s)" % (args.port, args.root), flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
