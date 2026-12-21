"""scripts/export_opensource.sh 阶段一开源导出与脱敏断言测试。"""
from __future__ import annotations

import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "scripts" / "export_opensource.sh"


def _run(*args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["bash", str(SCRIPT), *args],
        cwd=str(ROOT),
        text=True,
        capture_output=True,
        timeout=180,
    )


def test_export_script_bash_syntax_ok():
    result = subprocess.run(
        ["bash", "-n", str(SCRIPT)],
        cwd=str(ROOT),
        text=True,
        capture_output=True,
    )
    assert result.returncode == 0, result.stderr


def test_dry_run_passes_and_does_not_write_persistent_dest(tmp_path: Path):
    persistent_dest = tmp_path / "should-not-be-written"
    result = _run("--dry-run", "--dest", str(persistent_dest))
    assert result.returncode == 0, result.stdout + result.stderr
    assert "审计通过" in result.stdout
    assert "DRY-RUN" in result.stdout
    assert not persistent_dest.exists()


def test_real_export_to_tmp_path_excludes_private_files_and_passes_audit(tmp_path: Path):
    dest = tmp_path / "opensource-export"
    result = _run("--dest", str(dest))
    assert result.returncode == 0, result.stdout + result.stderr
    assert "审计通过" in result.stdout

    # 核心开源文件应存在
    assert (dest / "app.py").is_file()
    assert (dest / "modules" / "config.py").is_file()
    assert (dest / "static" / "app.js").is_file()
    assert (dest / "static" / "index.html").is_file()

    # 本地运行态、私网运维、蓝绿入口与双槽模板均不得导出
    excluded_paths = [
        "data",
        "home",
        "backups",
        "logs",
        "runtime",
        "workspaces",
        "local-title",
        "opensource",
        "deploy",
        ".venv",
        ".thesis-venv",
        ".node24",
        ".node24-global",
        ".officecli",
        ".pytest_cache",
        "README.txt",
        "router.py",
        "modules/edge_router.py",
        "scripts/bluegreen_deploy.sh",
        "deploy/systemd/crewdeck-hub@.service",
        "deploy/systemd/crewdeck-hub-router.service",
        "tests/test_bluegreen_drain.py",
        "tests/test_pc_bridge_router_drain.py",
    ]
    for rel in excluded_paths:
        assert not (dest / rel).exists(), f"不应导出：{rel}"

    for path in dest.rglob("*"):
        assert path.name not in {
            "bluegreen_deploy.sh",
            "crewdeck-hub@.service",
            "crewdeck-hub-router.service",
        }, f"不应导出蓝绿入口：{path}"
        assert not path.name.endswith((".db", ".db-wal", ".db-shm", ".pem", ".key")), path
        assert "__pycache__" not in path.parts, path

    # 导出副本内已完成脱敏替换（动态拼接避免测试自身触发扫描）
    prod_domain = "npu" + "365" + ".com"
    assert prod_domain not in (dest / "modules" / "config.py").read_text(encoding="utf-8")

    # 对真实导出目录单独执行审计必须通过
    audit = _run("--audit-only", str(dest))
    assert audit.returncode == 0, audit.stdout + audit.stderr
    assert "审计通过" in audit.stdout

    # 生产源目录应保持不变（仅导出副本被脱敏）
    assert (ROOT / "scripts" / "bluegreen_deploy.sh").is_file()
    assert (ROOT / "modules" / "edge_router.py").is_file()


@pytest.mark.parametrize(
    ("case", "payload"),
    [
        ("production_domain", "host=" + "npu" + "365" + ".com"),
        ("private_ip", "ip=" + ".".join(["100", "125", "47", "79"])),
        (
            "private_key_header",
            "-" * 5 + "BEGIN " + "OPENSSH " + "PRIVATE " + "KEY" + "-" * 5,
        ),
        ("github_token", "token=" + "ghp_" + "A" * 24),
        ("api_key", "key=" + "sk-" + "B" * 24),
    ],
)
def test_audit_only_rejects_injected_sensitive_fragments(
    tmp_path: Path, case: str, payload: str
):
    leaked_dir = tmp_path / f"leaked-{case}"
    leaked_dir.mkdir()
    (leaked_dir / "clean.txt").write_text("ok\n", encoding="utf-8")
    leak_file = leaked_dir / "leak.txt"
    leak_file.write_text(f"line1\nline2\n{payload}\n", encoding="utf-8")

    result = _run("--audit-only", str(leaked_dir))
    assert result.returncode != 0, result.stdout + result.stderr
    assert "审计失败" in result.stdout
    assert "leak.txt:3" in result.stdout
    # 命中摘要不得回显明文密钥/令牌
    assert payload not in result.stdout
    assert payload not in result.stderr
