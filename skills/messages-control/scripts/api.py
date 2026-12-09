#!/usr/bin/env python3
"""Call Joe's Messages Control API at https://messages.lan.jlapenna.net.

The bearer token is read inside this process from MESSAGES_CONTROL_API_TOKEN or
`secrets get MESSAGES_CONTROL_API_TOKEN`; it never appears in argv or output.
"""
import argparse
import json
import os
import re
import subprocess
import sys
import time
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener


ORIGIN = "https://messages.lan.jlapenna.net"
TOKEN_KEY = "MESSAGES_CONTROL_API_TOKEN"


def read_token():
    value = os.environ.get(TOKEN_KEY, "").strip()
    if not value:
        try:
            value = subprocess.run(["secrets", "get", TOKEN_KEY], check=True, capture_output=True,
                                   text=True, timeout=60).stdout.strip()
        except (OSError, subprocess.SubprocessError):
            value = ""
    return value


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("route", help="API route, e.g. /api/events?limit=20")
    parser.add_argument("--body", help="JSON object for an authorized POST, or - to read it from stdin; omit for GET")
    parser.add_argument("--max-events", type=int, default=0, help="for /api/messages/stream: stop after N messages")
    parser.add_argument("--max-seconds", type=float, default=0, help="for /api/messages/stream: stop after S seconds")
    args = parser.parse_args()
    if args.body == "-":
        args.body = sys.stdin.read()
    route = urlsplit(args.route)
    if (route.scheme or route.netloc or route.fragment or "%" in route.path or "\\" in route.path
            or any(ord(c) <= 32 or ord(c) >= 127 for c in args.route)):
        parser.error("route must be a plain ASCII /api/ path without percent-escapes; in a query, write spaces "
                     "as + and percent-encode other characters")
    method = "POST" if args.body is not None else "GET"
    reads = {"/api/openapi.json", "/api/status", "/api/events", "/api/review", "/api/policies", "/api/verdicts",
             "/api/messages", "/api/messages/stream", "/api/threads"}
    writes = {"/api/act", "/api/undo", "/api/scan", "/api/send", "/api/digest"}
    allowed = route.path in writes if method == "POST" else (
        route.path in reads or re.fullmatch(r"/api/events/\d+", route.path)
        or re.fullmatch(r"/api/threads/[A-Za-z0-9_-]+/messages", route.path)
    )
    streaming = route.path == "/api/messages/stream"
    if streaming and not (args.max_events > 0 or args.max_seconds > 0):
        parser.error("/api/messages/stream needs --max-events or --max-seconds")
    if not allowed:
        parser.error("unsupported route for this request method")
    body = None
    if args.body is not None:
        try:
            data = json.loads(args.body)
            if not isinstance(data, dict):
                raise ValueError()
            body = json.dumps(data).encode()
        except ValueError:
            parser.error("--body must be a JSON object")
    origin = ORIGIN
    token = read_token()
    if not token or any(ord(c) <= 32 or ord(c) >= 127 for c in token):
        print(f"Cannot read {TOKEN_KEY} from the secrets store (secrets-cli skill). Do not look for another credential.", file=sys.stderr)
        return 2
    headers = {"Accept": "application/json", "Authorization": "Bearer " + token}
    if body is not None:
        headers["Content-Type"] = "application/json"
    request = Request(origin.rstrip("/") + args.route, data=body, headers=headers, method=method)
    if streaming:
        return follow(request, token, args.max_events, args.max_seconds)
    try:
        with build_opener(NoRedirect).open(request, timeout=30) as response:
            text = response.read().decode()
        print(text.replace(token, "[redacted]"))
        try:
            result = json.loads(text)
            return 1 if isinstance(result, dict) and result.get("ok") is False else 0
        except ValueError:
            return 0
    except HTTPError as error:
        try:
            detail = json.loads(error.read().decode()).get("error")
        except (ValueError, AttributeError, OSError):
            detail = None
        if detail:
            print(f"HTTP {error.code}: {str(detail).replace(token, '[redacted]')}", file=sys.stderr)
        elif error.code == 404 and route.path in {"/api/messages", "/api/messages/stream", "/api/threads", "/api/send"}:
            print("HTTP 404; the deployed watcher predates this route. Check its /healthz commit.", file=sys.stderr)
        else:
            print(f"HTTP {error.code}; check the token, the route and the selected event/thread. Redirects are refused.", file=sys.stderr)
        return 1
    except (URLError, TimeoutError, OSError):
        detail = "Outcome unknown; inspect activity before retrying." if method == "POST" else "Check the watcher's health in Grafana; do not start another watcher."
        print(f"API request did not complete. {detail}", file=sys.stderr)
        return 1


def follow(request, token, max_events, max_seconds):
    """Print each streamed message as one JSON line until a limit is reached."""
    deadline = time.monotonic() + max_seconds if max_seconds > 0 else None
    seen = 0
    try:
        with build_opener(NoRedirect).open(request, timeout=30) as response:
            sock = getattr(getattr(getattr(response, "fp", None), "raw", None), "_sock", None)
            data = None
            while True:
                if deadline is not None:
                    left = deadline - time.monotonic()
                    if left <= 0:
                        return 0
                    if sock is not None:
                        sock.settimeout(min(left, 30))
                try:
                    line = response.readline()
                except (TimeoutError, OSError):
                    if deadline is not None and time.monotonic() >= deadline:
                        return 0
                    raise
                if not line:
                    print("Stream ended; reconnect with ?after=<last id>.", file=sys.stderr)
                    return 1
                line = line.decode().rstrip("\n")
                if line.startswith("data: "):
                    data = line[6:]
                elif line == "" and data is not None:
                    print(data.replace(token, "[redacted]"), flush=True)
                    data = None
                    seen += 1
                    if max_events > 0 and seen >= max_events:
                        return 0
    except HTTPError as error:
        print(f"HTTP {error.code}; check the token and the route.", file=sys.stderr)
        return 1
    except (URLError, TimeoutError, OSError):
        print("Stream did not complete; reconnect with ?after=<last id>.", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
