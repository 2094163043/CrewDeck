"""验证 clients/scripts/generate_release_notes.py 的日志提取与选包指引生成。"""

import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPTS_DIR = Path(__file__).resolve().parents[1]
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

import generate_release_notes as grn


SAMPLE_CHANGELOG = """# Changelog

## v1.0.0 (2026-12-10)

- **Feature A**: First item.
- **Feature B**: Second item.
"""

SAMPLE_MANIFEST = {
    "version": "1.0.0",
    "platforms": {
        "windows": {
            "artifacts": [
                {"arch": "x86_64", "format": "exe", "filename": "CrewDeck_1.0.0_x64-setup.exe"},
            ]
        },
        "macos": {
            "artifacts": [
                {"arch": "aarch64", "format": "dmg", "filename": "CrewDeck_1.0.0_aarch64.dmg"},
                {"arch": "aarch64", "format": "app.tar.gz", "filename": "macos-aarch64-CrewDeck.app.tar.gz"},
                {"arch": "x86_64", "format": "dmg", "filename": "CrewDeck_1.0.0_x64.dmg"},
            ]
        },
        "linux": {
            "artifacts": [
                {"arch": "x86_64", "format": "appimage", "filename": "CrewDeck_1.0.0_amd64.AppImage"},
                {"arch": "x86_64", "format": "deb", "filename": "CrewDeck_1.0.0_amd64.deb"},
                {"arch": "aarch64", "format": "appimage", "filename": "CrewDeck_1.0.0_aarch64.AppImage"},
                {"arch": "aarch64", "format": "deb", "filename": "CrewDeck_1.0.0_arm64.deb"},
            ]
        },
        "android": {
            "artifacts": [
                {"arch": "universal", "format": "apk", "filename": "CrewDeck_1.0.0_android.apk"},
            ]
        },
    },
}


class GenerateReleaseNotesTest(unittest.TestCase):
    def test_extract_changelog_section(self):
        section = grn.extract_changelog_section(SAMPLE_CHANGELOG, "v1.0.0")
        self.assertIn("**Feature A**", section)
        self.assertIn("**Feature B**", section)

    def test_build_release_notes_uses_manifest_and_filters_updater_tarball(self):
        notes = grn.build_release_notes("1.0.0", SAMPLE_CHANGELOG, SAMPLE_MANIFEST)
        self.assertIn("CrewDeck_1.0.0_x64-setup.exe", notes)
        self.assertIn("CrewDeck_1.0.0_aarch64.dmg", notes)
        self.assertIn("CrewDeck_1.0.0_android.apk", notes)
        self.assertIn("releases/download/v1.0.0/SHA256SUMS.txt", notes)
        # 下载表格不应推荐内部自动更新归档 .app.tar.gz。
        self.assertNotIn("macos-aarch64-CrewDeck.app.tar.gz", notes)

    def test_plain_notes_file_preserves_all_lines(self):
        with tempfile.TemporaryDirectory() as temporary:
            changelog = Path(temporary) / "CHANGELOG.md"
            output = Path(temporary) / "notes.md"
            changelog.write_text(SAMPLE_CHANGELOG, encoding="utf-8")
            result = subprocess.run(
                [sys.executable, str(SCRIPTS_DIR / "generate_release_notes.py"),
                 "--version", "1.0.0", "--changelog", str(changelog),
                 "--plain-notes-out", str(output)], capture_output=True, text=True, timeout=20)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(output.read_text(encoding="utf-8"),
                             "- **Feature A**: First item.\n- **Feature B**: Second item.\n")

    def test_build_release_notes_fallback_without_changelog_match(self):
        notes = grn.build_release_notes("9.9.9", SAMPLE_CHANGELOG, None)
        self.assertIn("CrewDeck v9.9.9", notes)
        self.assertIn("CrewDeck_9.9.9_x64-setup.exe", notes)


if __name__ == "__main__":
    unittest.main()
