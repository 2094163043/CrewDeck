"""独立后端打包脚本的零依赖单测，不实际调用 PyInstaller。"""

import http.cookiejar
import http.server
import importlib.util
import tempfile
import threading
import unittest
import urllib.request
from contextlib import contextmanager
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location(
    "build_hub_sidecar", ROOT / "scripts" / "build_hub_sidecar.py"
)
sidecar = importlib.util.module_from_spec(SPEC)
assert SPEC.loader is not None
SPEC.loader.exec_module(sidecar)


class SmokeHandler(http.server.BaseHTTPRequestHandler):
    """模拟冻结后端的最小 HTTP 契约。"""

    index_body = b"<!doctype html><html><body>TailAI</body></html>"
    bootstrap_body = b'{"ok": true}'
    set_cookie = True

    def do_GET(self):
        path = self.path.partition("?")[0]
        if path == "/api/health":
            self.send_response(200)
            self.end_headers()
            return
        if path == "/api/auth/desktop-bootstrap":
            self.send_response(302)
            self.send_header("Location", "/")
            if self.set_cookie:
                self.send_header("Set-Cookie", "tailai_unlock=smoke-session; Path=/")
            self.end_headers()
            return
        if "tailai_unlock=smoke-session" not in self.headers.get("Cookie", ""):
            self.send_response(401)
            self.end_headers()
            return
        if path == "/":
            self.send_response(200)
            self.end_headers()
            self.wfile.write(self.index_body)
            return
        if path == "/api/bootstrap":
            self.send_response(200)
            self.end_headers()
            self.wfile.write(self.bootstrap_body)
            return
        self.send_response(404)
        self.end_headers()

    def log_message(self, format, *args):
        return


@contextmanager
def running_smoke_server(handler=SmokeHandler):
    """在回环地址启动并回收轻量模拟服务。"""
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_port}"
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=2)


class BuildHubSidecarTests(unittest.TestCase):
    def test_add_data_uses_platform_separator(self):
        with mock.patch.object(sidecar.sys, "platform", "win32"):
            self.assertEqual(sidecar.add_data(Path("C:/hub/modules"), "modules"), "C:/hub/modules;modules")
        with mock.patch.object(sidecar.sys, "platform", "linux"):
            self.assertEqual(sidecar.add_data(Path("/hub/modules"), "modules"), "/hub/modules:modules")

    def test_pyinstaller_command_contains_engine_contract(self):
        with tempfile.TemporaryDirectory() as temporary:
            hub = Path(temporary) / "hub"
            stage = Path(temporary) / "stage"
            command = sidecar.pyinstaller_command(hub, stage)
            self.assertEqual(command[:4], [sidecar.sys.executable, "-m", "PyInstaller", "--noconfirm"])
            for flag in ("--clean", "--onedir", "--collect-submodules", "--add-data", "--collect-data"):
                self.assertIn(flag, command)
            collect_data_index = command.index("--collect-data")
            self.assertEqual(command[collect_data_index + 1], "tzdata")
            self.assertIn("tzdata", sidecar.HIDDEN_IMPORTS)
            self.assertIn("socksio", sidecar.HIDDEN_IMPORTS)
            self.assertIn("cryptography.hazmat.primitives.asymmetric.utils", sidecar.HIDDEN_IMPORTS)
            for module in sidecar.RELEASE_BACKEND_MODULES:
                hidden_name = "modules." + module
                self.assertIn(hidden_name, command)
                self.assertEqual(command[command.index(hidden_name) - 1], "--hidden-import")
            self.assertTrue(any(str(hub / "app.py") in item for item in command))
            self.assertTrue(any(str(hub / "modules") in item for item in command))
            self.assertTrue(any(str(hub / "static") in item for item in command))

    def test_validate_source_contract_requires_release_backend_modules(self):
        with tempfile.TemporaryDirectory() as temporary:
            hub = Path(temporary)
            (hub / "modules").mkdir()
            (hub / "static/src").mkdir(parents=True)
            (hub / "app.py").write_text("", encoding="utf-8")
            (hub / "static/src/15_pc_local_files.js").write_text("", encoding="utf-8")
            with self.assertRaisesRegex(FileNotFoundError, "account_concurrency"):
                sidecar.validate_source_contract(hub)
            for name in sidecar.RELEASE_BACKEND_MODULES:
                (hub / "modules" / (name + ".py")).write_text("", encoding="utf-8")
            sidecar.validate_source_contract(hub)

    def test_validate_engine_resources_requires_release_payload(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            binary = root / sidecar.executable_name()
            binary.write_bytes(b"engine")
            internal = root / "_internal"
            (internal / "static/src").mkdir(parents=True)
            (internal / "modules").mkdir()
            (internal / "static/src/15_pc_local_files.js").write_text("", encoding="utf-8")
            with self.assertRaisesRegex(RuntimeError, "account_concurrency"):
                sidecar.validate_engine_resources(binary)
            for name in sidecar.RELEASE_BACKEND_MODULES:
                (internal / "modules" / (name + ".py")).write_text("", encoding="utf-8")
            sidecar.validate_engine_resources(binary)

    def test_smoke_endpoints_preserve_cookie_and_validate_frontend(self):
        with running_smoke_server() as base_url:
            cookie_jar = http.cookiejar.CookieJar()
            opener = urllib.request.build_opener(
                sidecar.NoRedirect, urllib.request.HTTPCookieProcessor(cookie_jar)
            )
            sidecar.check_smoke_endpoints(base_url, opener, cookie_jar)
            self.assertTrue(any(cookie.name == "tailai_unlock" for cookie in cookie_jar))

    def test_smoke_endpoints_require_bootstrap_session_cookie(self):
        class MissingCookieHandler(SmokeHandler):
            set_cookie = False

        with running_smoke_server(MissingCookieHandler) as base_url:
            cookie_jar = http.cookiejar.CookieJar()
            opener = urllib.request.build_opener(
                sidecar.NoRedirect, urllib.request.HTTPCookieProcessor(cookie_jar)
            )
            with self.assertRaisesRegex(RuntimeError, "tailai_unlock"):
                sidecar.check_smoke_endpoints(base_url, opener, cookie_jar)

    def test_smoke_endpoints_reject_frontend_without_tailai(self):
        class InvalidFrontendHandler(SmokeHandler):
            index_body = b"<html><body>unexpected</body></html>"

        with running_smoke_server(InvalidFrontendHandler) as base_url:
            cookie_jar = http.cookiejar.CookieJar()
            opener = urllib.request.build_opener(
                sidecar.NoRedirect, urllib.request.HTTPCookieProcessor(cookie_jar)
            )
            with self.assertRaisesRegex(RuntimeError, "TailAI"):
                sidecar.check_smoke_endpoints(base_url, opener, cookie_jar)

    def test_smoke_endpoints_require_json_object(self):
        class InvalidBootstrapHandler(SmokeHandler):
            bootstrap_body = b"[]"

        with running_smoke_server(InvalidBootstrapHandler) as base_url:
            cookie_jar = http.cookiejar.CookieJar()
            opener = urllib.request.build_opener(
                sidecar.NoRedirect, urllib.request.HTTPCookieProcessor(cookie_jar)
            )
            with self.assertRaisesRegex(RuntimeError, "JSON 对象"):
                sidecar.check_smoke_endpoints(base_url, opener, cookie_jar)

    def test_flatten_engine_copies_binary_and_internal(self):
        with tempfile.TemporaryDirectory() as temporary:
            stage = Path(temporary) / "stage"
            out = Path(temporary) / "out"
            source = stage / "dist" / sidecar.ENGINE_NAME
            (source / "_internal").mkdir(parents=True)
            (source / sidecar.executable_name()).write_bytes(b"engine")
            (source / "_internal" / "runtime.bin").write_bytes(b"runtime")
            result = sidecar.flatten_engine(stage, out)
            self.assertEqual(result, out / sidecar.executable_name())
            self.assertEqual(result.read_bytes(), b"engine")
            self.assertEqual((out / "_internal" / "runtime.bin").read_bytes(), b"runtime")


if __name__ == "__main__":
    unittest.main()
