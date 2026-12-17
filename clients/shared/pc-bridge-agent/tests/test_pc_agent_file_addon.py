"""按需只读取件插件的独立回归测试。"""

import importlib.util
import json
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location(
    "pc_agent_file_addon", ROOT / "pc_agent_file_addon.py"
)
addon = importlib.util.module_from_spec(SPEC)
assert SPEC.loader is not None
SPEC.loader.exec_module(addon)


class PcAgentFileAddonTests(unittest.TestCase):
    def test_enrich_sync_payload_declares_read_only_file_capability(self):
        payload = {"host_id": "pc-test", "capabilities": {}, "sessions": []}
        enriched = addon.enrich_sync_payload(payload)
        self.assertTrue(enriched["capabilities"]["read_local_file"])
        self.assertEqual(enriched["capabilities"]["max_read_file_bytes"], 20971520)
        self.assertNotIn("read_local_file", payload["capabilities"])

    def test_file_rpc_lists_and_reads_only_allowed_regular_files(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            workspace = root / "workspace"
            workspace.mkdir()
            (workspace / "note.md").write_text("hello", encoding="utf-8")
            (workspace / ".env").write_text("SECRET=1", encoding="utf-8")
            allowed = [str(root)]

            listed = addon.handle_file_rpc_message(
                {"type": "rpc_list_files", "req_id": "list-1", "workspace_dir": str(workspace)},
                allowed_roots=allowed,
            )
            self.assertTrue(listed["ok"])
            self.assertEqual([item["name"] for item in listed["entries"]], ["note.md"])

            read = addon.handle_file_rpc_message(
                {
                    "type": "rpc_read_file_chunk",
                    "req_id": "read-1",
                    "workspace_dir": str(workspace),
                    "rel_path": "note.md",
                    "offset": 0,
                    "length": 100,
                },
                allowed_roots=allowed,
            )
            self.assertTrue(read["ok"])
            self.assertTrue(read["eof"])

            denied = addon.handle_file_rpc_message(
                {
                    "type": "rpc_read_file_chunk",
                    "req_id": "read-2",
                    "workspace_dir": str(workspace),
                    "rel_path": ".env",
                },
                allowed_roots=allowed,
            )
            self.assertFalse(denied["ok"])

    def test_wrapper_install_is_idempotent_and_uninstall_restores_core(self):
        with tempfile.TemporaryDirectory() as temporary:
            target = Path(temporary) / "tailai_pc_agent.py"
            original = "#!/usr/bin/env python3\ndef main():\n    return 0\n"
            target.write_text(original, encoding="utf-8")

            self.assertTrue(addon.install_wrapper(target))
            self.assertIn(addon.WRAPPER_MARKER, target.read_text(encoding="utf-8"))
            self.assertEqual(target.with_name("tailai_pc_agent_core.py").read_text(encoding="utf-8"), original)
            self.assertTrue(target.with_name("pc_agent_file_addon.py").is_file())
            self.assertFalse(addon.install_wrapper(target))

            self.assertTrue(addon.uninstall_wrapper(target))
            self.assertEqual(target.read_text(encoding="utf-8"), original)
            self.assertFalse(addon.uninstall_wrapper(target))

    def test_non_file_rpc_message_is_left_to_core_agent(self):
        self.assertIsNone(addon.handle_file_rpc_message(json.dumps({"type": "heartbeat"})))


if __name__ == "__main__":
    unittest.main()
