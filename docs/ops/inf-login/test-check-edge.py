"""Local TLS fixture only. Tests the checker, not Nginx, Docker, or production."""
import http.server, ssl, tempfile, pathlib, subprocess, threading, os
with tempfile.TemporaryDirectory() as d:
    cert=pathlib.Path(d)/"cert"; key=pathlib.Path(d)/"key"
    subprocess.run(["openssl","req","-x509","-newkey","rsa:2048","-nodes","-keyout",str(key),"-out",str(cert),"-days","1","-subj","/CN=localhost","-addext","subjectAltName=DNS:localhost"],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,check=True)
    class H(http.server.BaseHTTPRequestHandler):
        mode="candidate"
        challenge=False
        def log_message(self,*a): pass
        def do_GET(self):
            auth=self.headers.get('Cookie') == 'testdevice=synthetic'
            if self.path in ['/auth/check','/_inf_session_check']: status=404
            elif self.mode=='rollback': status=404 if self.path=='/auth/login' else 500
            elif self.path.startswith('/auth/login'): status=200
            elif auth: status=200
            elif self.path=='/': status=302
            else: status=401
            self.send_response(status)
            if self.challenge: self.send_header('WWW-Authenticate','Basic realm="fixture"')
            if status==302:self.send_header('Location','/auth/login')
            self.send_header("Content-Length","0")
            self.end_headers()
    server=http.server.HTTPServer(('127.0.0.1',0),H)
    ctx=ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER);ctx.load_cert_chain(str(cert),str(key));server.socket=ctx.wrap_socket(server.socket,server_side=True)
    t=threading.Thread(target=server.serve_forever,daemon=True);t.start()
    jar=pathlib.Path(d)/'cookies'
    jar.write_text('# Netscape HTTP Cookie File\nlocalhost\tFALSE\t/\tTRUE\t0\ttestdevice\tsynthetic\n')
    jar.chmod(0o600)
    script=str(pathlib.Path(__file__).with_name('check-edge.py'))
    base=['python3',script,'--origin',f'https://localhost:{server.server_port}','--resolve','127.0.0.1','--cacert',str(cert),'--mode']
    def run(args, expect):
        p=subprocess.run(base+args,capture_output=True,text=True);assert p.returncode==expect,(p.stderr,p.stdout);print('PASS', ' '.join(args[:1]), 'expected exit',expect)
    run(['candidate','--cookie-jar',str(jar)],0)
    H.mode='rollback';run(['rollback'],0)
    H.challenge=True;run(['rollback'],1)
    H.challenge=False;H.mode='candidate';run(['rollback'],1)
    server.shutdown();server.server_close();t.join()
