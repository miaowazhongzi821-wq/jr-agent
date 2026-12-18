#!/usr/bin/env python3
"""Read-only HTTPS checks for a prepared staging or deployed inf-agent edge."""
import argparse
import ipaddress
import os
import re
import stat
import subprocess
import sys
from urllib.parse import urljoin, urlsplit

def check_origin(origin):
    u = urlsplit(origin)
    if not u.hostname or u.scheme != "https" or u.username or u.password or u.path not in ("", "/") or u.query or u.fragment:
        raise ValueError("supply an HTTPS origin only")
    return u

def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--origin", required=True)
    p.add_argument("--mode", choices=["candidate", "rollback"], required=True,
                   help="rollback is an isolated rehearsal with known v1.0.7 backend, not a production downgrade")
    p.add_argument("--resolve", help="optional staging IP for this hostname; TLS still verifies")
    p.add_argument("--cacert", help="optional trusted staging CA certificate; TLS verification is never disabled")
    p.add_argument("--cookie-jar", help="optional mode-0600 test-device curl/Netscape jar; candidate only")
    a = p.parse_args()
    try:
        u = check_origin(a.origin)
        origin = u.scheme + "://" + u.netloc
        options = ["curl","--disable","--silent","--show-error","--proto","=https","--max-time","8",
                   "--connect-timeout","4","--dump-header","-","--output",os.devnull]
        if a.resolve:
            ip = ipaddress.ip_address(a.resolve)
            addr = f"[{ip}]" if ip.version == 6 else str(ip)
            options += ["--resolve",f"{u.hostname}:{u.port or 443}:{addr}"]
        if a.cacert:
            options += ["--cacert",a.cacert]
        if a.cookie_jar:
            st = os.lstat(a.cookie_jar)
            if a.mode != "candidate" or not stat.S_ISREG(st.st_mode) or st.st_uid != os.geteuid() or st.st_mode & 0o077:
                raise ValueError("provide an owner-only regular staging cookie jar in candidate mode")
        def read(path, expected, session=False, login_redirect=False):
            # Never follow redirects, print credentials, read response bodies, or write cookie state.
            opts = [*options, *(["--cookie",os.path.abspath(a.cookie_jar)] if session else []), "--",origin+path]
            out = subprocess.run(opts, capture_output=True, timeout=10)
            if out.returncode:
                raise ValueError(f"{path}: HTTPS connection failed (curl {out.returncode})")
            heads = re.split(r"\r?\n\r?\n", out.stdout.decode("iso-8859-1"))
            blocks = [h.splitlines() for h in heads if h.startswith("HTTP/")]
            if not blocks: raise ValueError(f"{path}: missing HTTP status")
            first, *lines = blocks[-1]
            code = int(first.split()[1])
            headers = [(k.strip().lower(), v.strip()) for k,v in (line.split(":",1) for line in lines if ":" in line)]
            if any(k == "www-authenticate" for k,_ in headers): raise ValueError(f"{path}: unwanted authentication challenge")
            if code not in expected: raise ValueError(f"{path}: expected {expected}, got {code}")
            if login_redirect and not any(k == "location" and urljoin(origin+"/",v) == origin+"/auth/login" for k,v in headers):
                raise ValueError(f"{path}: expected same-origin /auth/login")
            print(f"{'signed-in' if session else 'anonymous'} {path} -> {code}")
        read("/auth/check",[404]); read("/_inf_session_check",[404])
        if a.mode == "candidate":
            read("/auth/login",[200]); read("/auth/login.js",[200]); read("/",[302],login_redirect=True)
            read("/api/system-update",[401]); read("/api/workspace/settings",[401]); read("/api/stream",[401])
            if a.cookie_jar:
                read("/api/system-update",[200],session=True)
                read("/api/workspace/settings",[200],session=True)
        else:
            # Old image is known to serve / and /api/system-update with 200 when unprotected.
            # No old-image login route; auth_request receives 404 -> generic 500 before proxying.
            read("/auth/login",[404]); read("/",[500]); read("/api/system-update",[500])
        return 0
    except (ValueError, OSError, subprocess.TimeoutExpired) as e:
        print(f"FAIL: {e}", file=sys.stderr)
        return 1
if __name__ == "__main__":
    sys.exit(main())
