import http.server
import json
import os
import socketserver
import webbrowser

PORT = 8000
LOGS_FILE = "logs.json"


def ensure_logs_file():
    if not os.path.exists(LOGS_FILE):
        with open(LOGS_FILE, "w", encoding="utf-8") as f:
            json.dump([], f)


class HealthMonitorHandler(http.server.SimpleHTTPRequestHandler):
    def _send_json(self, data, status=200):
        body = json.dumps(data, indent=2).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == "/api/logs":
            ensure_logs_file()
            try:
                with open(LOGS_FILE, "r", encoding="utf-8") as f:
                    logs = json.load(f)
                self._send_json(logs)
            except (json.JSONDecodeError, OSError):
                self._send_json([])
            return
        super().do_GET()

    def do_POST(self):
        if self.path == "/api/logs":
            length = int(self.headers.get("Content-Length", 0))
            raw_body = self.rfile.read(length)
            try:
                logs = json.loads(raw_body.decode("utf-8"))
                if not isinstance(logs, list):
                    self._send_json({"error": "Expected a JSON array"}, status=400)
                    return
                with open(LOGS_FILE, "w", encoding="utf-8") as f:
                    json.dump(logs, f, indent=2)
                self._send_json({"status": "saved", "count": len(logs)})
            except Exception as e:
                self._send_json({"error": str(e)}, status=400)
            return
        self.send_error(404, "Endpoint not found")


if __name__ == "__main__":
    ensure_logs_file()
    socketserver.TCPServer.allow_reuse_address = True
    with socketserver.TCPServer(("127.0.0.1", PORT), HealthMonitorHandler) as httpd:
        url = f"http://localhost:{PORT}"
        print(f"Smart Health Monitor running at {url}")
        print("Press Ctrl+C to stop.")
        webbrowser.open(url)
        try:
            httpd.serve_forever()
        except KeyboardInterrupt:
            print("\nServer stopped.")