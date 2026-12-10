"""调用零依赖 Node 测试，纳入 Python 统一单测入口。"""

import subprocess
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[3]


class ConnectUiTests(unittest.TestCase):
    def test_node_connect_ui(self):
        result = subprocess.run(
            ["node", "--test", str(ROOT / "clients/scripts/tests/connect_ui.test.js")],
            cwd=ROOT,
            capture_output=True,
            text=True,
            timeout=30,
            check=False,
        )
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
