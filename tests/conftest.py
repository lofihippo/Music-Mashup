"""Shared isolated HTTP fixture; never touches the user's working project."""

import threading
from http.server import ThreadingHTTPServer

import pytest

from musicmashup import server


@pytest.fixture
def server_client(tmp_path, monkeypatch):
    monkeypatch.setattr(server, "WORK_DIR", tmp_path)
    monkeypatch.setattr(server, "UPLOAD_DIR", tmp_path / "uploads")
    monkeypatch.setattr(server, "OUTPUT_DIR", tmp_path / "outputs")
    server._ensure_dirs()
    httpd = ThreadingHTTPServer(("127.0.0.1", 0), server.Handler)
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{httpd.server_address[1]}"
    finally:
        httpd.shutdown()
        httpd.server_close()
        thread.join(timeout=2)
