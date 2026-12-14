"""Exercise the real Supabase SDK over a loopback TLS PostgREST fixture."""

from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from ipaddress import ip_address
import json
import ssl
from threading import Thread
from urllib.parse import urlsplit

import httpx
import pytest
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import NameOID

from gateway import db

REJECTED_KEY = "fixture.rejected.signature"
SERVICE_KEY = "fixture.service.signature"
FALLBACK_KEY = "fixture.fallback.signature"


@pytest.fixture
def postgrest_server(tmp_path, monkeypatch):
    key = ec.generate_private_key(ec.SECP256R1())
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "loopback PostgREST")])
    now = datetime.now(timezone.utc)
    cert = (
        x509.CertificateBuilder().subject_name(name).issuer_name(name)
        .public_key(key.public_key()).serial_number(x509.random_serial_number())
        .not_valid_before(now - timedelta(minutes=1)).not_valid_after(now + timedelta(days=1))
        .add_extension(x509.SubjectAlternativeName([x509.IPAddress(ip_address("127.0.0.1"))]), critical=False)
        .sign(key, hashes.SHA256())
    )
    certfile = tmp_path / "loopback-cert.pem"
    keyfile = tmp_path / "loopback-key.pem"
    certfile.write_bytes(cert.public_bytes(serialization.Encoding.PEM))
    keyfile.write_bytes(key.private_bytes(
        serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption(),
    ))
    monkeypatch.setenv("SSL_CERT_FILE", str(certfile))
    monkeypatch.setenv("NO_PROXY", "127.0.0.1")

    protocols, requests = [], []

    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def handle(self):
            negotiated = self.connection.selected_alpn_protocol()
            protocols.append(negotiated)
            if negotiated == "http/1.1":
                super().handle()

        def log_message(self, format, *args):
            pass

        def record(self):
            path = urlsplit(self.path).path
            requests.append((self.command, path, self.headers["apikey"],
                             self.headers["Authorization"], self.headers["Accept-Profile"]))
            return path

        def reply(self, status, value):
            body = json.dumps(value).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            path = self.record()
            if self.headers["apikey"] == REJECTED_KEY:
                self.reply(401, {"code": "PGRST301", "message": "test rejection"})
            elif path == "/rest/v1/memory_digest_runs":
                self.reply(200, [{"id": 1}])
            elif path == "/rest/v1/app_settings":
                self.reply(200, [{"key": "transport_probe", "value": True}])
            else:
                self.reply(404, {"code": "unexpected_path", "message": path})

        def do_POST(self):
            path = self.record()
            self.rfile.read(int(self.headers["Content-Length"]))
            if path == "/rest/v1/rpc/transport_test_drop":
                # The server received the write, but the client gets no response.
                self.close_connection = True
            else:
                self.reply(200, [{"ok": True}])

    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(certfile, keyfile)
    # Advertise h2 first: the SDK's unmodified transport selects it and fails this probe.
    context.set_alpn_protocols(["h2", "http/1.1"])
    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        server.socket = context.wrap_socket(server.socket, server_side=True)
        monkeypatch.setattr(db.cfg, "SUPABASE_URL", f"https://127.0.0.1:{server.server_port}")
        monkeypatch.setattr(db.cfg, "SUPABASE_SECRET_KEY", REJECTED_KEY)
        monkeypatch.setattr(db.cfg, "SUPABASE_SERVICE_ROLE_KEY", SERVICE_KEY)
        monkeypatch.setattr(db.cfg, "SUPABASE_KEY", FALLBACK_KEY)
        monkeypatch.setattr(db, "_client", None)
        monkeypatch.setattr(db, "_client_mode", "uninitialized")
        monkeypatch.setattr(db, "_client_error", "")
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield protocols, requests
        finally:
            if db._client is not None:
                db._client.postgrest.aclose()
            server.shutdown()
            thread.join()


def test_shared_client_uses_http11_for_probe_concurrent_reads_and_rpc(postgrest_server):
    protocols, requests = postgrest_server
    assert db.get_client_status()["key_mode"] == "service_role"
    client = db.get_client()

    with ThreadPoolExecutor(max_workers=8) as pool:
        assert list(pool.map(lambda _: db.load_app_settings(("transport_probe",)), range(32))) == [
            {"transport_probe": True},
        ] * 32
    assert client.rpc("transport_test_write", {"test": True}).execute().data == [{"ok": True}]
    with client.schema("another_schema") as scoped:
        assert scoped.table("app_settings").select("key").execute().data[0]["key"] == "transport_probe"

    assert set(protocols) == {"http/1.1"}
    assert requests[:2] == [
        ("GET", "/rest/v1/memory_digest_runs", REJECTED_KEY, f"Bearer {REJECTED_KEY}", "public"),
        ("GET", "/rest/v1/memory_digest_runs", SERVICE_KEY, f"Bearer {SERVICE_KEY}", "public"),
    ]
    assert requests[2:] == [
        ("GET", "/rest/v1/app_settings", SERVICE_KEY, f"Bearer {SERVICE_KEY}", "public"),
    ] * 32 + [
        ("POST", "/rest/v1/rpc/transport_test_write", SERVICE_KEY, f"Bearer {SERVICE_KEY}", "public"),
        ("GET", "/rest/v1/app_settings", SERVICE_KEY, f"Bearer {SERVICE_KEY}", "another_schema"),
    ]


def test_ambiguous_write_disconnect_is_not_retried(postgrest_server):
    protocols, requests = postgrest_server
    client = db.get_client()

    with pytest.raises(httpx.RemoteProtocolError):
        client.rpc("transport_test_drop", {"test": True}).execute()

    assert db.load_app_settings(("transport_probe",)) == {"transport_probe": True}
    assert set(protocols) == {"http/1.1"}
    assert [row[:2] for row in requests if row[0] == "POST"] == [("POST", "/rest/v1/rpc/transport_test_drop")]
