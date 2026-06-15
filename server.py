#!/usr/bin/env python3
"""Thin auth proxy + static file server for the Google Health dashboard.

A browser cannot talk to the Google Health API directly: it can't read the
on-disk OAuth credentials, can't refresh access tokens (that needs the client
secret), and health.googleapis.com does not allow cross-origin browser
requests. This server reuses the OAuth credentials already created under
~/.config/ghealth, keeps the access token fresh, and proxies /api/* requests
through to the Health API. It uses only the Python standard library.
"""

import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

HEALTH_API = "https://health.googleapis.com/v4"
CONFIG_DIR = Path.home() / ".config" / "ghealth"
CREDENTIALS_PATH = CONFIG_DIR / "credentials.json"
CLIENT_SECRET_PATH = CONFIG_DIR / "client_secret.json"
STATIC_DIR = Path(__file__).resolve().parent / "static"
PORT = int(os.environ.get("PORT", "8765"))

# Only health data-point endpoints may be proxied.
ALLOWED_PREFIX = "/users/me/dataTypes/"


class TokenManager:
    """Loads OAuth credentials and exchanges the refresh token for access tokens."""

    def __init__(self):
        if not CREDENTIALS_PATH.exists():
            sys.exit("No credentials at %s — authenticate with the Google "
                     "Health API first." % CREDENTIALS_PATH)
        if not CLIENT_SECRET_PATH.exists():
            sys.exit("No client secret at %s." % CLIENT_SECRET_PATH)
        self.creds = json.loads(CREDENTIALS_PATH.read_text())
        client_secret = json.loads(CLIENT_SECRET_PATH.read_text())
        self.client = client_secret.get("installed") or client_secret.get("web")
        if not self.client or "refresh_token" not in self.creds:
            sys.exit("Credentials are missing a refresh token or client config.")
        self._access_token = None

    def refresh(self):
        body = urllib.parse.urlencode({
            "client_id": self.client["client_id"],
            "client_secret": self.client["client_secret"],
            "refresh_token": self.creds["refresh_token"],
            "grant_type": "refresh_token",
        }).encode()
        token_uri = self.client.get("token_uri", "https://oauth2.googleapis.com/token")
        req = urllib.request.Request(token_uri, data=body, method="POST")
        with urllib.request.urlopen(req, timeout=30) as resp:
            tok = json.loads(resp.read())
        self._access_token = tok["access_token"]
        self.creds["access_token"] = tok["access_token"]
        CREDENTIALS_PATH.write_text(json.dumps(self.creds, indent=2))
        return self._access_token

    def token(self):
        return self._access_token or self.refresh()


class Handler(BaseHTTPRequestHandler):
    tokens = None  # TokenManager, assigned in main()

    def _send(self, code, body, ctype="application/json"):
        if isinstance(body, str):
            body = body.encode()
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        if parsed.path.startswith("/api/"):
            self._proxy("GET", parsed)
        else:
            self._serve_static(parsed.path)

    def do_POST(self):
        parsed = urllib.parse.urlparse(self.path)
        if parsed.path.startswith("/api/"):
            self._proxy("POST", parsed)
        else:
            self._send(404, '{"error":"not found"}')

    def _serve_static(self, path):
        if path == "/":
            path = "/index.html"
        target = (STATIC_DIR / path.lstrip("/")).resolve()
        if not str(target).startswith(str(STATIC_DIR)) or not target.is_file():
            self._send(404, "not found", "text/plain")
            return
        ctype = {".html": "text/html; charset=utf-8",
                 ".js": "application/javascript",
                 ".css": "text/css"}.get(target.suffix, "application/octet-stream")
        self._send(200, target.read_bytes(), ctype)

    def _proxy(self, method, parsed):
        api_path = parsed.path[len("/api"):]
        if not api_path.startswith(ALLOWED_PREFIX):
            self._send(403, '{"error":"path not allowed"}')
            return
        url = HEALTH_API + api_path
        if parsed.query:
            url += "?" + parsed.query
        body = None
        if method == "POST":
            length = int(self.headers.get("Content-Length", "0"))
            body = self.rfile.read(length) if length else b""
        status, payload = self._upstream(method, url, body)
        self._send(status, payload)

    def _upstream(self, method, url, body, retried=False):
        req = urllib.request.Request(url, data=body, method=method)
        req.add_header("Authorization", "Bearer " + self.tokens.token())
        if body is not None:
            req.add_header("Content-Type", "application/json")
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                return resp.status, resp.read()
        except urllib.error.HTTPError as e:
            if e.code == 401 and not retried:
                self.tokens.refresh()
                return self._upstream(method, url, body, retried=True)
            return e.code, e.read()
        except urllib.error.URLError as e:
            return 502, json.dumps({"error": str(e)}).encode()

    def log_message(self, fmt, *args):
        sys.stderr.write("%s - %s\n" % (self.address_string(), fmt % args))


def main():
    Handler.tokens = TokenManager()
    Handler.tokens.refresh()  # fail fast if auth is broken; start with a fresh token
    server = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    print("Google Health dashboard running at http://127.0.0.1:%d" % PORT)
    print("Press Ctrl+C to stop.")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nStopped.")


if __name__ == "__main__":
    main()
