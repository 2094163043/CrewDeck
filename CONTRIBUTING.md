# Contributing to TailAI Hub / 参与贡献

Thanks for your interest in contributing to **TailAI Hub**! Bug reports, documentation fixes, and focused pull requests are all welcome.

感谢你对 **TailAI Hub** 的关注！欢迎提交问题反馈、文档改进或范围清晰的 Pull Request。

## Development Setup / 开发环境

- **Backend**: Python 3.11+ (`python3 -m venv .venv && source .venv/bin/activate && pip install -r requirements.txt`)
- **Frontend**: Node.js 22+ (only needed when editing `static/src/`; rebuild with `node scripts/build_app_js.mjs`)
- **Desktop Client**: Rust + Tauri v2 (sources under `clients/desktop/`)

## Before Opening a PR / 提交前检查

Run the same checks enforced by CI:

```bash
python3 -W error -m compileall -q app.py router.py modules/
python3 -m py_compile clients/shared/pc-bridge-agent/tailai_pc_agent.py clients/scripts/generate_manifest.py clients/scripts/generate_release_notes.py
python3 -m unittest discover -s clients/shared/pc-bridge-agent/tests -v
python3 -m unittest discover -s clients/scripts/tests -v
node --check static/app.js
node --test clients/scripts/tests/*.test.js
node clients/scripts/sync_connect_assets.mjs --check
```

If you modified backend Python logic, run `pytest -q` as well.

## Guidelines / 提交规范

- Keep PRs focused on one clear change and explain the motivation in the description.
- Never commit API keys, personal domains, private Tailnet IPs, `.env` files, or real chat logs/screenshots containing private data.
- Update `README.md` / `README_zh_CN.md` or `docs/` when changing user-facing behavior or environment variables.
