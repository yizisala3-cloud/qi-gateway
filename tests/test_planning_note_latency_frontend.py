"""Exercise the unmodified production editor modules in a real Edge browser."""
import http.server
import json
import os
from pathlib import Path
import subprocess
import threading


def run_editor_browser(script, minimum_cases=10):
    root = Path(__file__).resolve().parents[1]

    class Handler(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            path = self.path.split('?', 1)[0]
            if path == '/':
                data, mime = b'<!doctype html><html><body></body></html>', 'text/html'
            elif path.startswith('/admin/js/') and path.endswith('.js') and '..' not in path:
                file = root / path.lstrip('/')
                if not file.is_file():
                    self.send_error(404)
                    return
                data, mime = file.read_bytes(), 'text/javascript'
            else:
                self.send_error(404)
                return
            self.send_response(200)
            self.send_header('Content-Type', mime + '; charset=utf-8')
            self.end_headers()
            self.wfile.write(data)

        def log_message(self, *_args):
            # This disposable transport has no application logging side effects.
            return

    server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Handler)
    worker = threading.Thread(target=server.serve_forever, daemon=True)
    worker.start()
    try:
        env = {**os.environ, 'NOTE_PREVIEW_URL': f'http://127.0.0.1:{server.server_port}'}
        result = subprocess.run(['node', str(root / 'tests' / script)],
                                capture_output=True, text=True, encoding='utf-8', env=env, timeout=120)
        assert result.returncode == 0, result.stdout + result.stderr
        summary = json.loads(result.stdout.strip().splitlines()[-1])
        assert len(summary['passed']) >= minimum_cases
        assert summary['errors'] == []
        return summary
    finally:
        server.shutdown()
        server.server_close()
        worker.join(timeout=2)


def test_immediate_note_input_slow_reads_retries_and_selection_ownership():
    run_editor_browser('planning_note_latency.browser.cjs')
