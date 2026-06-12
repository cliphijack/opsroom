#!/usr/bin/env python3
"""최소 브릿지 서버 — 옵스룸 결정/트리거를 로컬 tmux pane에 주입.

옵스룸 Worker(클라우드)는 로컬 tmux에 직접 닿을 수 없으므로,
이 서버를 로컬에서 띄우고 Cloudflare Tunnel 등으로 노출한 뒤
그 주소를 Worker의 BRIDGE_URL로 설정한다.

실행:
    BRIDGE_SECRET=<랜덤 시크릿> python3 bridge.py
터널 예 (Named Tunnel 권장 — Quick Tunnel은 URL 휘발):
    cloudflared tunnel --url http://localhost:7788
"""
import json
import os
import subprocess
import time
from http.server import BaseHTTPRequestHandler, HTTPServer

SECRET = os.environ.get("BRIDGE_SECRET", "")
PORT = int(os.environ.get("BRIDGE_PORT", "7788"))
SESSION = os.environ.get("TMUX_SESSION", "swarm")  # 에이전트들이 사는 tmux 세션


class Handler(BaseHTTPRequestHandler):
    def _send(self, code, obj):
        body = json.dumps(obj, ensure_ascii=False).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json;charset=UTF-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        if self.path != "/ops/inject":
            return self._send(404, {"error": "not found"})
        if not SECRET or self.headers.get("X-Bridge-Secret") != SECRET:
            return self._send(403, {"error": "forbidden"})
        try:
            data = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))))
        except Exception:
            return self._send(400, {"error": "invalid JSON"})

        agent = (data.get("agent") or "").strip()
        # 개행은 조기 제출을 유발하므로 공백으로 치환
        message = (data.get("message") or "").replace("\n", " ").strip()[:1500]
        if not agent or not message:
            return self._send(400, {"error": "agent/message 필수"})

        pane = f"{SESSION}:{agent}"
        try:
            # ⚠️ 메시지와 Enter는 반드시 분리 전송 — 합치면 조기 제출/깨짐
            subprocess.run(["tmux", "send-keys", "-t", pane, "-l", message], check=True)
            time.sleep(0.3)
            subprocess.run(["tmux", "send-keys", "-t", pane, "Enter"], check=True)
        except subprocess.CalledProcessError as e:
            return self._send(500, {"error": f"tmux inject 실패: {e}"})
        return self._send(200, {"ok": True, "pane": pane})

    def log_message(self, *a):  # 조용히
        pass


if __name__ == "__main__":
    if not SECRET:
        raise SystemExit("BRIDGE_SECRET 환경변수를 설정하세요")
    print(f"bridge listening :{PORT} → tmux session '{SESSION}'")
    HTTPServer(("127.0.0.1", PORT), Handler).serve_forever()
