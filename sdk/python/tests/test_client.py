"""Python SDK 回归与安全单元测试（无外部依赖，使用标准库 unittest 与本地 HTTP Server）。"""

from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import threading
import unittest

from jsonbin_client import JsonBin, JsonBinError, RateLimitError


class _StubHandler(BaseHTTPRequestHandler):
    requests_log = []

    def log_message(self, format, *args):
        return

    def _record(self):
        length = int(self.headers.get("Content-Length", "0") or "0")
        raw_body = self.rfile.read(length) if length > 0 else b""
        self.requests_log.append(
            {
                "method": self.command,
                "path": self.path,
                "headers": {k.lower(): v for k, v in self.headers.items()},
                "body": raw_body.decode("utf-8", errors="replace"),
            }
        )

    def do_GET(self):
        self._record()
        if self.path == "/api/v1/bins/redirect-me":
            self.send_response(302)
            self.send_header("Location", "http://127.0.0.1/evil")
            self.end_headers()
            return
        if self.path == "/api/v1/b/not-modified-slug/published":
            self.send_response(304)
            self.send_header("ETag", '"etag-pub-1"')
            self.end_headers()
            return
        if self.path == "/api/v1/bins/invalid-utf8":
            self.send_response(200)
            self.send_header("Content-Type", "text/plain")
            self.end_headers()
            self.wfile.write(b"\xff\xfehello")
            return
        if self.path == "/api/v1/bins/rate-limited":
            self.send_response(429)
            self.send_header("Retry-After", "not-a-number")
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps({"error": "rate_limit_exceeded"}).encode("utf-8"))
            return
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("ETag", '"etag-1"')
        self.end_headers()
        self.wfile.write(json.dumps({"ok": True, "path": self.path}).encode("utf-8"))

    def do_POST(self):
        self._record()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(json.dumps({"ok": True, "path": self.path}).encode("utf-8"))

    def do_PUT(self):
        self._record()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(json.dumps({"ok": True, "path": self.path}).encode("utf-8"))


class PythonSdkTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = HTTPServer(("127.0.0.1", 0), _StubHandler)
        cls.port = cls.server.server_address[1]
        cls.base_url = f"http://127.0.0.1:{cls.port}"
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()

    def setUp(self):
        _StubHandler.requests_log.clear()

    def test_base_url_scheme_validation(self):
        with self.assertRaises(ValueError):
            JsonBin("file:///etc/passwd")
        with self.assertRaises(ValueError):
            JsonBin("ftp://example.com")
        with self.assertRaises(ValueError):
            JsonBin("https://")

    def test_rejects_http_redirects(self):
        client = JsonBin(self.base_url, token="jb_live_secret")
        with self.assertRaises(JsonBinError) as ctx:
            client.bins.get_by_id("redirect-me")
        self.assertEqual(ctx.exception.status_code, 302)
        self.assertEqual(len(_StubHandler.requests_log), 1)

    def test_path_segment_encoding_prevents_traversal(self):
        client = JsonBin(self.base_url, token="jb_live_secret")
        client.bins.get("../trash/bins")
        self.assertEqual(_StubHandler.requests_log[-1]["path"], "/api/v1/b/..%2Ftrash%2Fbins")

        client.bins.get_by_id("abc/meta")
        self.assertEqual(_StubHandler.requests_log[-1]["path"], "/api/v1/bins/abc%2Fmeta")

    def test_uuid_detection_and_new_bin_methods(self):
        client = JsonBin(self.base_url, token="jb_live_secret")
        # 36 字符但非合法十六进制 UUID 的 slug 必须走 /b/
        fake_uuid_slug = "zzzzzzzz-zzzz-zzzz-zzzz-zzzzzzzzzzzz"
        client.bins.get(fake_uuid_slug)
        self.assertEqual(_StubHandler.requests_log[-1]["path"], f"/api/v1/b/{fake_uuid_slug}")

        real_uuid = "12345678-1234-4123-8123-123456789abc"
        client.bins.get(real_uuid)
        self.assertEqual(_StubHandler.requests_log[-1]["path"], f"/api/v1/bins/{real_uuid}")

        client.bins.get_by_slug("my-slug")
        self.assertEqual(_StubHandler.requests_log[-1]["path"], "/api/v1/b/my-slug")

        client.bins.clone(real_uuid, etag='"v1"')
        self.assertEqual(_StubHandler.requests_log[-1]["path"], f"/api/v1/bins/{real_uuid}/clone")
        self.assertEqual(_StubHandler.requests_log[-1]["headers"]["if-match"], '"v1"')

        not_mod = client.bins.get_published("not-modified-slug", if_none_match='"etag-pub-1"')
        self.assertEqual(not_mod, {"modified": False, "etag": '"etag-pub-1"'})
        self.assertEqual(_StubHandler.requests_log[-1]["headers"]["if-none-match"], '"etag-pub-1"')

    def test_schemas_update_requires_name_and_supports_boolean_schema(self):
        client = JsonBin(self.base_url, token="jb_live_secret")
        client.schemas.update("schema-1", etag='"e1"', name="Allow All", schema=True)
        last = _StubHandler.requests_log[-1]
        self.assertEqual(last["method"], "PUT")
        self.assertEqual(last["path"], "/api/v1/schemas/schema-1")
        self.assertEqual(json.loads(last["body"]), {"name": "Allow All", "schema": True})

    def test_invalid_utf8_and_retry_after_fallback(self):
        client = JsonBin(self.base_url, token="jb_live_secret")
        body = client.bins.get_by_id("invalid-utf8")
        self.assertIn("hello", body)

        with self.assertRaises(RateLimitError) as ctx:
            client.bins.get_by_id("rate-limited")
        self.assertEqual(ctx.exception.retry_after, 60)


if __name__ == "__main__":
    unittest.main()
