#!/usr/bin/env python3
"""六端发布版本、M4 图标、CI/Release 与热更新兼容契约回归测试。"""

import importlib.util
import json
import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
CLIENTS = ROOT / "clients"
RELEASE_YML = ROOT / ".github" / "workflows" / "release.yml"
CI_YML = ROOT / ".github" / "workflows" / "ci-check.yml"
MANIFEST_SPEC = importlib.util.spec_from_file_location(
    "generate_manifest", CLIENTS / "scripts" / "generate_manifest.py"
)
generate_manifest = importlib.util.module_from_spec(MANIFEST_SPEC)
MANIFEST_SPEC.loader.exec_module(generate_manifest)
EXPECTED_VERSION = "1.4.3"
EXPECTED_ANDROID_VERSION_CODE = str(generate_manifest.compute_android_version_code(EXPECTED_VERSION))
EXPECTED_PUBKEY = (
    "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDNFNEQ1N0Q4NEEzNDU2ODEK"
    "UldTQlZqUksyRmROUHBMbjRmRW1nWDQxanVZaGNrcVZISUx5WDByTFQ3ME9RTFNNS3AvL0RmTUIK"
)


def _read(relative_path: str) -> str:
    return (CLIENTS / relative_path).read_text(encoding="utf-8")


def _one_match(pattern: str, text: str, label: str) -> re.Match:
    match = re.search(pattern, text, re.M)
    assert match, "%s 缺失或格式不正确" % label
    return match


class ReleaseVersionSyncTests(unittest.TestCase):
    """发布版本与兼容契约的标准 unittest 回归用例。"""

    def test_six_client_versions_are_1_4_3(self):
        """桌面三份配置与 Android/iOS/HarmonyOS 版本统一为 1.4.3。"""
        pkg_version = json.loads(_read("desktop/package.json"))["version"]
        conf_version = json.loads(_read("desktop/src-tauri/tauri.conf.json"))["version"]
        cargo_version = _one_match(
            r'(?m)^\[package\]\s*(?:[^\[]*?)^version\s*=\s*"([^"]+)"',
            _read("desktop/src-tauri/Cargo.toml"),
            "Cargo.toml 版本",
        ).group(1)

        android = _read("mobile-android/app/build.gradle.kts")
        android_code = _one_match(
            r'versionCode\s*=.*\?:\s*(\d+)', android, "Android versionCode"
        ).group(1)
        android_name = _one_match(
            r'versionName\s*=.*\?:\s*"([^"]+)"', android, "Android versionName"
        ).group(1)

        ios = _read("mobile-ios/project.yml")
        ios_versions = re.findall(r'MARKETING_VERSION:\s*"([^"]+)"', ios)
        ios_build = _one_match(
            r'CURRENT_PROJECT_VERSION:\s*"([^"]+)"', ios, "iOS CURRENT_PROJECT_VERSION"
        ).group(1)

        harmony_app = _read("mobile-harmony/AppScope/app.json5")
        harmony_code = _one_match(
            r'"versionCode":\s*(\d+)', harmony_app, "HarmonyOS versionCode"
        ).group(1)
        harmony_name = _one_match(
            r'"versionName":\s*"([^"]+)"', harmony_app, "HarmonyOS versionName"
        ).group(1)
        harmony_packages = [
            _one_match(r'"version":\s*"([^"]+)"', _read(path), path).group(1)
            for path in ("mobile-harmony/oh-package.json5", "mobile-harmony/entry/oh-package.json5")
        ]
        native_bridge_version = _one_match(
            r"const APP_VERSION = '([^']+)';",
            _read("mobile-harmony/entry/src/main/ets/bridge/NativeBridge.ets"),
            "HarmonyOS NativeBridge 版本",
        ).group(1)

        self.assertEqual(pkg_version, EXPECTED_VERSION)
        self.assertEqual(conf_version, EXPECTED_VERSION)
        self.assertEqual(cargo_version, EXPECTED_VERSION)
        self.assertEqual(android_name, EXPECTED_VERSION)
        self.assertEqual(android_code, EXPECTED_ANDROID_VERSION_CODE)
        self.assertEqual(EXPECTED_ANDROID_VERSION_CODE, "1040399")
        self.assertEqual(set(ios_versions), {EXPECTED_VERSION})
        self.assertEqual(ios_build, "10")
        self.assertEqual(harmony_name, EXPECTED_VERSION)
        self.assertEqual(harmony_code, EXPECTED_ANDROID_VERSION_CODE)
        self.assertEqual(harmony_packages, [EXPECTED_VERSION, EXPECTED_VERSION])
        self.assertEqual(native_bridge_version, EXPECTED_VERSION)

    def test_m4_client_icon_assets_are_present(self):
        """六端 M4 图标资产齐全，避免发布时缺少任一平台图标。"""
        required = (
            "desktop/src-tauri/icons/32x32.png",
            "desktop/src-tauri/icons/128x128.png",
            "desktop/src-tauri/icons/128x128@2x.png",
            "desktop/src-tauri/icons/icon.png",
            "desktop/src-tauri/icons/icon.ico",
            "desktop/src-tauri/icons/icon.icns",
            "mobile-android/app/src/main/res/mipmap-mdpi/ic_launcher.png",
            "mobile-android/app/src/main/res/mipmap-hdpi/ic_launcher.png",
            "mobile-android/app/src/main/res/mipmap-xhdpi/ic_launcher.png",
            "mobile-android/app/src/main/res/mipmap-xxhdpi/ic_launcher.png",
            "mobile-ios/Assets.xcassets/AppIcon.appiconset/Icon-1024.png",
            "mobile-harmony/AppScope/resources/base/media/app_icon.png",
            "mobile-harmony/entry/src/main/resources/base/media/icon.png",
            "mobile-harmony/entry/src/main/resources/base/media/startIcon.png",
        )
        for relative_path in required:
            path = CLIENTS / relative_path
            self.assertTrue(path.is_file(), "M4 图标缺失：%s" % relative_path)
            self.assertGreater(path.stat().st_size, 100, "M4 图标异常：%s" % relative_path)

    def test_hot_update_contract_unchanged(self):
        """应用标识、Tauri 公钥、内部 crate/sidecar 与桥接存储键保持不变。"""
        conf = json.loads(_read("desktop/src-tauri/tauri.conf.json"))
        self.assertEqual(conf["identifier"], "dev.tailai.client")
        self.assertEqual(conf["plugins"]["updater"]["pubkey"], EXPECTED_PUBKEY)
        self.assertEqual(conf["build"]["frontendDist"], "../dist")
        self.assertTrue(conf["bundle"]["createUpdaterArtifacts"])
        resources = conf["bundle"]["resources"]
        self.assertEqual(resources.get("../../shared/pc-bridge-agent/tailai_pc_agent.py"), "tailai_pc_agent.py")
        self.assertEqual(
            resources.get("../../shared/pc-bridge-agent/pc_agent_file_addon.py"),
            "pc_agent_file_addon.py",
        )
        self.assertTrue((CLIENTS / "shared/pc-bridge-agent/pc_agent_file_addon.py").is_file())

        pkg = json.loads(_read("desktop/package.json"))
        self.assertEqual(pkg["name"], "tailai-desktop")
        cargo = _read("desktop/src-tauri/Cargo.toml")
        self.assertRegex(cargo, r'(?m)^name\s*=\s*"tailai-client"')
        self.assertRegex(cargo, r'(?m)^\[lib\]\s*\nname\s*=\s*"tailai_client"')
        self.assertRegex(
            _read("scripts/build_hub_sidecar.py"),
            r'ENGINE_NAME\s*=\s*"tailai-hub-engine"',
        )

        android = _read("mobile-android/app/build.gradle.kts")
        self.assertIn('namespace = "dev.tailai.client"', android)
        self.assertIn('applicationId = "dev.tailai.client"', android)
        self.assertIn("PRODUCT_BUNDLE_IDENTIFIER: dev.tailai.client", _read("mobile-ios/project.yml"))
        self.assertIn('"bundleName": "dev.tailai.client"', _read("mobile-harmony/AppScope/app.json5"))

    def test_bridge_and_storage_contracts_unchanged(self):
        """window.TailAINative 与 tailai.servers.v1 继续兼容老客户端热更新。"""
        bridge_files = (
            "shared/bridge-contract/bridge-shim.js",
            "mobile-android/app/src/main/java/dev/tailai/client/NativeBridge.kt",
            "mobile-ios/Sources/NativeBridge.swift",
            "mobile-harmony/entry/src/main/ets/bridge/NativeBridge.ets",
        )
        for relative_path in bridge_files:
            text = _read(relative_path)
            self.assertIn("TailAINative", text, relative_path)

        connect_js = _read("shared/connect-ui/connect.js")
        self.assertIn("var STORAGE_KEY = 'tailai.servers.v1';", connect_js)
        self.assertIn("window.TailAINative", connect_js)
        self.assertIn("CrewDeck", connect_js)
        self.assertNotIn("TailAI Hub", connect_js)
        self.assertIn("PRODUCT_NAME: CrewDeck", _read("mobile-ios/project.yml"))
        self.assertIn("<string name=\"app_name\">CrewDeck</string>", _read("mobile-android/app/src/main/res/values/strings.xml"))
        self.assertIn('{ "name": "app_name", "value": "CrewDeck" }', _read("mobile-harmony/AppScope/resources/base/element/string.json"))

    def test_pi_model_catalog_compatibility_entrypoints_remain(self):
        """老客户端依赖的 Pi 模型目录公共入口保持可用。"""
        catalog = (ROOT / "modules" / "pi_model_catalog.py").read_text(encoding="utf-8")
        for function_name in ("build_pi_model_entry", "thinking_levels_from_entry", "pi_model_efforts"):
            self.assertRegex(catalog, r"(?m)^def %s\(" % function_name)

    def test_ci_and_release_privacy_audit_cover_whole_repository(self):
        """CI 与 Release 均不得忽略 tests、clients 或 modules 目录。"""
        for path in (CI_YML, RELEASE_YML):
            text = path.read_text(encoding="utf-8")
            audit_lines = [line for line in text.splitlines() if "scripts/privacy_audit.py" in line]
            self.assertTrue(audit_lines, "%s 缺少隐私审计" % path.name)
            for line in audit_lines:
                self.assertNotIn("--ignore-glob", line, "%s 仍存在隐私审计忽略项" % path.name)

    def test_release_defaults_and_build_matrix_cover_desktop_and_android(self):
        """发布默认标签为 v1.4.3，桌面五产物与 Android 均自动构建。"""
        text = RELEASE_YML.read_text(encoding="utf-8")
        self.assertIn("default: 'v1.4.3'", text)
        self.assertIn('needs.metadata.outputs.version', text)
        self.assertNotIn("v1.0.0", text)
        for marker in (
            "windows-x86_64",
            "macos-aarch64",
            "macos-x86_64",
            "linux-x86_64",
            "linux-aarch64",
            "name: release-android",
        ):
            self.assertIn(marker, text, "发布矩阵缺少：%s" % marker)
        self.assertIn("needs: [metadata, desktop, android, ios, harmony]", text)
        self.assertIn("CrewDeck_${VERSION}_android.apk", text)
        self.assertIn("TAURI_SIGNING_PRIVATE_KEY", text)

    def test_release_workflow_checks_pc_agent_addon_in_every_desktop_bundle(self):
        """Windows/macOS/Linux 安装包校验均覆盖按需文件插件。"""
        text = RELEASE_YML.read_text(encoding="utf-8")
        self.assertIn("pc_agent_file_addon.py", text)
        self.assertIn('7z l "$nsis"', text)
        self.assertIn("$app/Contents/Resources/pc_agent_file_addon.py", text)
        self.assertIn("dpkg-deb -c", text)

    def test_ci_covers_release_backend_modules_and_frontend_assets(self):
        """CI 显式覆盖 v1.4.3 核心模块、本地文件前端与隐私审计。"""
        text = CI_YML.read_text(encoding="utf-8")
        for marker in (
            "modules/account_concurrency.py",
            "modules/account_keys.py",
            "modules/acp_runtime.py",
            "modules/pc_file_routes.py",
            "static/src/15_pc_local_files.js",
            "scripts/privacy_audit.py",
            "clients/shared/pc-bridge-agent/pc_agent_file_addon.py",
        ):
            self.assertIn(marker, text)

    def test_ios_workflow_matches_xcodegen_project(self):
        """iOS workflow 的工程名、scheme 与 project.yml 严格一致。"""
        project = _read("mobile-ios/project.yml")
        workflow = RELEASE_YML.read_text(encoding="utf-8")
        project_name = _one_match(r"(?m)^name:\s*(\S+)\s*$", project, "XcodeGen 工程名").group(1)
        scheme = _one_match(r"(?ms)^schemes:\s*\n\s+([^\s:]+):", project, "XcodeGen scheme").group(1)
        self.assertIn("-project %s.xcodeproj" % project_name, workflow)
        self.assertIn("-scheme %s " % scheme, workflow)
        self.assertIn('-archivePath "$RUNNER_TEMP/%s.xcarchive" archive' % project_name, workflow)
        self.assertIn("xcodegen generate", workflow)


if __name__ == "__main__":
    unittest.main()
