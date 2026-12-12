"""三端内置连接页必须与共享源逐字节一致，防止 CI 资产门禁失败。"""

import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[3]
SHARED = ROOT / "clients/shared/connect-ui"
TARGETS = (
    ROOT / "clients/mobile-android/app/src/main/assets/connect",
    ROOT / "clients/mobile-ios/Resources/connect",
    ROOT / "clients/mobile-harmony/entry/src/main/resources/rawfile/connect",
)


class ConnectAssetsSyncTests(unittest.TestCase):
    def test_mobile_embedded_connect_assets_match_shared_source(self):
        for target in TARGETS:
            source_names = {path.name for path in SHARED.iterdir() if path.is_file()}
            target_names = {path.name for path in target.iterdir() if path.is_file()}
            with self.subTest(target=str(target.relative_to(ROOT))):
                self.assertEqual(target_names, source_names)
                for name in source_names:
                    self.assertEqual((target / name).read_bytes(), (SHARED / name).read_bytes(), name)


if __name__ == "__main__":
    unittest.main()
