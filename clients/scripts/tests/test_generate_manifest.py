import json
import re
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import generate_manifest

# 模拟 Tauri v2 生成的签名正文（非真实密钥，仅用于校验读取逻辑）。
SIGNATURE = ("dW50cnVzdGVkIGNvbW1lbnQ6IFRhaUxBSSB0ZXN0IHNpZ25hdHVyZQpydW50aW1l"
             "IHNpZ25hdHVyZSBib2R5Cg==")
ARTIFACT_FIELDS = {
    "filename", "arch", "format", "size", "sha256", "signature", "tauri_target",
    "version", "channel", "notes", "notes_lines", "version_code",
    "pub_date", "remote_url", "updater_url", "local_cached",
}


def write_files(root, mapping):
    for name, content in mapping.items():
        data = content if isinstance(content, bytes) else content.encode("utf-8")
        (root / name).write_bytes(data)


class ManifestTests(unittest.TestCase):
    def test_windows_nsis_signed_exe_is_updater(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            write_files(root, {
                "TailAI_1.0.0_x64-setup.exe": b"nsis-installer",
                "TailAI_1.0.0_x64-setup.exe.sig": SIGNATURE,
            })
            manifest, latest = generate_manifest.generate(root, "1.0.0", "Windows 安装包")
            entry = manifest["platforms"]["windows"]
            self.assertEqual(entry["store_url"], "")
            self.assertEqual(len(entry["artifacts"]), 1)
            item = entry["artifacts"][0]
            self.assertEqual(item["filename"], "TailAI_1.0.0_x64-setup.exe")
            self.assertEqual(item["arch"], "x86_64")
            self.assertEqual(item["format"], "exe")
            self.assertEqual(item["tauri_target"], "windows")
            self.assertEqual(item["signature"], SIGNATURE)
            self.assertEqual(latest["platforms"]["windows-x86_64"]["signature"], SIGNATURE)
            self.assertEqual(latest["platforms"]["windows-x86_64"]["url"], "TailAI_1.0.0_x64-setup.exe")

    def test_multi_platform_classification_including_harmony(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            write_files(root, {
                "TailAI_1.0.0_x64-setup.exe": b"windows",
                "TailAI_1.0.0_aarch64.dmg": b"macos",
                "TailAI_1.0.0_amd64.AppImage": b"linux-x64",
                "TailAI_1.0.0_arm64.deb": b"linux-arm64",
                "TailAI_1.0.0_universal.apk": b"android",
                "TailAI_1.0.0.ipa": b"ios",
                "TailAI_1.0.0.hap": b"harmony",
            })
            manifest, _ = generate_manifest.generate(root, "1.0.0")
            self.assertEqual(set(manifest["platforms"]), set(generate_manifest.STANDARD_PLATFORMS))
            self.assertIn("harmony", manifest["platforms"])
            self.assertNotIn("harmonyos", manifest["platforms"])
            archs = {(platform, item["arch"]) for platform, entry in manifest["platforms"].items()
                     for item in entry["artifacts"]}
            self.assertIn(("windows", "x86_64"), archs)
            self.assertIn(("macos", "aarch64"), archs)
            self.assertIn(("linux", "x86_64"), archs)
            self.assertIn(("linux", "aarch64"), archs)
            for platform in ("android", "ios", "harmony"):
                self.assertIn((platform, "universal"), archs)
            self.assertNotIn("x64", {arch for _, arch in archs})
            self.assertNotIn("arm64", {arch for _, arch in archs})

    def test_unsigned_artifact_has_empty_signature_and_no_updater(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            write_files(root, {
                "TailAI_1.0.0_x64-setup.exe": b"windows",
                "TailAI_1.0.0_x64.msi": b"windows-msi",
                "TailAI_1.0.0_aarch64.dmg.sig": SIGNATURE,  # 无同名安装包，应被忽略
            })
            manifest, latest = generate_manifest.generate(root, "1.0.0")
            self.assertEqual(len(manifest["platforms"]["windows"]["artifacts"]), 2)
            for item in manifest["platforms"]["windows"]["artifacts"]:
                self.assertEqual(item["signature"], "")
            self.assertEqual(latest["platforms"], {})
            self.assertNotIn("dmg.sig", [item["filename"] for item in manifest["artifacts"]])

    def test_repeated_scan_is_idempotent(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            write_files(root, {
                "TailAI_1.0.0_x64-setup.exe": b"windows",
                "TailAI_1.0.0_x64-setup.exe.sig": SIGNATURE,
                "TailAI_1.0.0_aarch64.dmg": b"macos",
            })
            first, first_latest = generate_manifest.generate(root, "1.0.0", "重复扫描")
            second, second_latest = generate_manifest.generate(root, "1.0.0", "重复扫描")
            self.assertEqual(
                [item["filename"] for item in first["artifacts"]],
                [item["filename"] for item in second["artifacts"]])
            self.assertEqual(first_latest["platforms"], second_latest["platforms"])
            self.assertNotIn("releases-manifest.json", [item["file"] for item in second["artifacts"]])
            self.assertNotIn("SHA256SUMS.txt", [item["file"] for item in second["artifacts"]])

    def test_release_1_0_1_four_platform_multi_arch_manifest(self):
        """v1.0.1 四端多架构产物：清单覆盖四端，latest.json 含 5 个桌面更新键。"""
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            write_files(root, {
                "TailAI_1.0.1_x64-setup.exe": b"windows-x64",
                "TailAI_1.0.1_x64-setup.exe.sig": SIGNATURE,
                "macos-aarch64-TailAI.app.tar.gz": b"macos-arm64",
                "macos-aarch64-TailAI.app.tar.gz.sig": SIGNATURE,
                "macos-x86_64-TailAI.app.tar.gz": b"macos-x64",
                "macos-x86_64-TailAI.app.tar.gz.sig": SIGNATURE,
                "TailAI_1.0.1_aarch64.dmg": b"macos-arm64-dmg",
                "TailAI_1.0.1_x64.dmg": b"macos-x64-dmg",
                "TailAI_1.0.1_amd64.AppImage": b"linux-x64-appimage",
                "TailAI_1.0.1_amd64.AppImage.sig": SIGNATURE,
                "TailAI_1.0.1_aarch64.AppImage": b"linux-arm64-appimage",
                "TailAI_1.0.1_aarch64.AppImage.sig": SIGNATURE,
                "TailAI_1.0.1_amd64.deb": b"linux-x64-deb",
                "TailAI_1.0.1_aarch64.deb": b"linux-arm64-deb",
                "TailAI_1.0.1_android.apk": b"android-apk",
            })
            manifest, latest = generate_manifest.generate(root, "1.0.1", "TailAI v1.0.1 多端发布")
            self.assertEqual(set(manifest["platforms"]), {"windows", "macos", "linux", "android"})
            self.assertEqual(manifest["version"], "1.0.1")

            archs = {(platform, item["arch"]) for platform, entry in manifest["platforms"].items()
                     for item in entry["artifacts"]}
            self.assertIn(("windows", "x86_64"), archs)
            self.assertIn(("macos", "aarch64"), archs)
            self.assertIn(("macos", "x86_64"), archs)
            self.assertIn(("linux", "x86_64"), archs)
            self.assertIn(("linux", "aarch64"), archs)
            self.assertIn(("android", "universal"), archs)

            expected_latest = {
                "windows-x86_64": "TailAI_1.0.1_x64-setup.exe",
                "darwin-aarch64": "macos-aarch64-TailAI.app.tar.gz",
                "darwin-x86_64": "macos-x86_64-TailAI.app.tar.gz",
                "linux-x86_64": "TailAI_1.0.1_amd64.AppImage",
                "linux-aarch64": "TailAI_1.0.1_aarch64.AppImage",
            }
            self.assertEqual(set(latest["platforms"]), set(expected_latest))
            for key, url in expected_latest.items():
                self.assertEqual(latest["platforms"][key]["signature"], SIGNATURE)
                self.assertEqual(latest["platforms"][key]["url"], url)

    def test_generated_manifest_matches_backend_contract(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            write_files(root, {
                "TailAI_1.0.0_x64-setup.exe": b"windows",
                "TailAI_1.0.0_x64-setup.exe.sig": SIGNATURE,
                "TailAI_1.0.0_aarch64.dmg": b"macos",
                "TailAI_1.0.0_amd64.AppImage": b"linux",
                "TailAI_1.0.0_universal.apk": b"android",
            })
            generate_manifest.generate(root, "1.0.0", "兼容性测试")
            manifest = json.loads((root / "releases-manifest.json").read_text(encoding="utf-8"))
            self.assertEqual(manifest["schemaVersion"], 1)
            self.assertEqual(manifest["min_supported_version"], "0.0.0")
            self.assertEqual(manifest["version"], "1.0.0")
            self.assertIsInstance(manifest["platforms"], dict)
            self.assertIsInstance(manifest["artifacts"], list)
            for field in ("pub_date", "notes", "generatedAt"):
                self.assertIn(field, manifest)
            self.assertTrue(set(manifest["platforms"]).issubset(set(generate_manifest.STANDARD_PLATFORMS)))
            for platform, entry in manifest["platforms"].items():
                self.assertEqual(entry["version"], "1.0.0")
                self.assertEqual(entry["store_url"], "")
                self.assertIsInstance(entry["artifacts"], list)
                for item in entry["artifacts"]:
                    self.assertEqual(set(item), ARTIFACT_FIELDS)
                    self.assertRegex(item["filename"], r"^[A-Za-z0-9][A-Za-z0-9._-]*$")
                    self.assertFalse(item["filename"].endswith(".sig"))
                    self.assertRegex(item["sha256"], r"^[0-9a-f]{64}$")
                    self.assertIsInstance(item["size"], int)
                    self.assertEqual(item["remote_url"], "")
                    self.assertEqual(item["updater_url"], "")
                    self.assertFalse(item["local_cached"])
                    if platform in ("windows", "macos", "linux"):
                        self.assertIn(item["arch"], ("x86_64", "aarch64"))
                        self.assertIn(item["tauri_target"], ("windows", "darwin", "linux"))
                    else:
                        self.assertEqual(item["arch"], "universal")
                        self.assertEqual(item["tauri_target"], "")
            windows = manifest["platforms"]["windows"]["artifacts"][0]
            self.assertEqual(windows["signature"], SIGNATURE)
            self.assertNotEqual(windows["signature"], windows["signature"] + ".sig")
            latest = json.loads((root / "latest.json").read_text(encoding="utf-8"))
            self.assertIn("windows-x86_64", latest["platforms"])
            self.assertEqual(latest["platforms"]["windows-x86_64"]["signature"], SIGNATURE)
            self.assertRegex(latest["platforms"]["windows-x86_64"]["url"],
                             r"^[A-Za-z0-9][A-Za-z0-9._-]*$")
            sums = (root / "SHA256SUMS.txt").read_text(encoding="utf-8")
            self.assertIn("  releases-manifest.json\n", sums)
            self.assertIn("  latest.json\n", sums)
            for name in ("TailAI_1.0.0_x64-setup.exe", "TailAI_1.0.0_x64-setup.exe.sig"):
                self.assertIn(name, sums)

    def test_android_version_code_is_monotonic_across_stages(self):
        versions = ["1.1.1", "1.2.0-beta.1", "1.2.0-beta.2", "1.2.0-beta.10",
                    "1.2.0-rc.1", "1.2.0-rc.2", "1.2.0"]
        codes = [generate_manifest.compute_android_version_code(version) for version in versions]
        self.assertEqual(codes, sorted(set(codes)))
        self.assertEqual(codes[0], 1_010_199)
        self.assertEqual(codes[-1], 1_020_099)
        self.assertGreater(codes[1], codes[0])
        self.assertGreater(codes[-1], codes[-2])
        self.assertEqual(generate_manifest.compute_android_version_code("1.2.0-alpha.2"), 1_020_002)

    def test_android_version_code_rejects_stage_serial_overflow(self):
        self.assertEqual(generate_manifest.compute_android_version_code("1.2.0-beta.80"), 1_020_089)
        self.assertEqual(generate_manifest.compute_android_version_code("1.2.0-rc.9"), 1_020_098)
        for version in ("1.2.0-beta.81", "1.2.0-beta.100", "1.2.0-rc.10", "1.2.0-alpha.10"):
            with self.subTest(version=version):
                with self.assertRaisesRegex(ValueError, "可表示范围"):
                    generate_manifest.compute_android_version_code(version)

    def test_beta_channel_never_auto_notifies_and_notes_stay_multiline(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            write_files(root, {"CrewDeck_1.2.0-beta.1_android.apk": b"apk"})
            notes_file = root / "notes.md"
            notes_file.write_bytes("- 第一条\r\n\r\n- 第二条\r\n- 第三条\r\n".encode("utf-8"))
            # 即便显式误传 stable，beta 版本也必须防御性关闭自动通知。
            manifest, latest = generate_manifest.generate(
                root, "1.2.0-beta.1", channel="stable", notes_file=notes_file)
            expected = "- 第一条\n\n- 第二条\n- 第三条"
            self.assertFalse(manifest["auto_notify"])
            self.assertFalse(latest["auto_notify"])
            self.assertEqual(manifest["notes"], expected)
            self.assertEqual(manifest["notes_lines"], expected.split("\n"))
            self.assertEqual(latest["notes"], expected)
            apk = manifest["platforms"]["android"]["artifacts"][0]
            self.assertEqual(apk["version_code"], 1_020_010)
            self.assertEqual(apk["channel"], "stable")
            self.assertEqual(apk["notes_lines"], expected.split("\n"))

    def test_channel_inference_and_stable_notification(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            write_files(root, {"CrewDeck_1.2.0-rc.1_android.apk": b"apk"})
            manifest, latest = generate_manifest.generate(root, "1.2.0-rc.1", "第一行\n第二行")
            self.assertEqual(manifest["channel"], "beta")
            self.assertEqual(latest["channel"], "beta")
            self.assertFalse(manifest["auto_notify"])
            write_files(root, {"CrewDeck_1.2.0_android.apk": b"apk"})
            manifest, latest = generate_manifest.generate(root, "1.2.0", "正式版")
            self.assertEqual(manifest["channel"], "stable")
            self.assertTrue(manifest["auto_notify"])
            self.assertTrue(latest["auto_notify"])


if __name__ == "__main__":
    unittest.main()
