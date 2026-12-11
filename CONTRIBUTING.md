# Contributing to CrewDeck / 参与贡献

Thanks for your interest in contributing to **CrewDeck**! Bug reports, documentation fixes, and focused pull requests are all welcome.

感谢你对 **CrewDeck** 的关注！欢迎提交问题反馈、文档改进或范围清晰的 Pull Request。

## Development Setup / 开发环境

- **Backend**: Python 3.11+ (`python3 -m venv .venv && source .venv/bin/activate && pip install -r requirements.txt`)
- **Frontend**: Node.js 22+ (only needed when editing `static/src/`; rebuild with `node scripts/build_app_js.mjs`)
- **Desktop Client**: Rust + Tauri v2 (sources under `clients/desktop/`)
- **Mobile Clients**: Android, iOS, and HarmonyOS sources under `clients/`; see [`clients/README.txt`](clients/README.txt)
- **Repository**: [`2094163043/CrewDeck`](https://github.com/2094163043/CrewDeck)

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

For documentation and bundled-skill changes, run the privacy audit with the project's release exclusions (all commands must exit 0):

```bash
python scripts/privacy_audit.py --root docs --forbid 'YOUR_OLD_ACCOUNT' --forbid 'YOUR_PRIVATE_DOMAIN'
python scripts/privacy_audit.py --root skills --forbid 'YOUR_OLD_ACCOUNT' --forbid 'YOUR_PRIVATE_DOMAIN'
```

If you modified backend Python logic, run `pytest -q` as well.

## Guidelines / 提交规范

- Keep PRs focused on one clear change and explain the motivation in the description.
- Keep documentation and `skills/builtin/` aligned with real CLI flags, routes, and release assets. In particular, `--advisor-gate` accepts only `visual_or_tone`, `major_plan_fork`, and `rework_arbitration`; the break-glass flag is `--advisor-override` with `--advisor-reason`.
- Preserve compatibility identifiers: `dev.tailai.client`, the Tauri update public key, `window.TailAINative`, `tailai.servers.v1`, and `bin/tailai-subagent`.
- Do not claim quota-driven automatic dispatch or automatic account switching. Document quota forecasts, explicit account boundaries, and API channel cost limits accurately.
- When changing client icons, update the M4 master through `clients/scripts/build_icons.py`; after changing shared connect assets, run `clients/scripts/sync_connect_assets.mjs` and its `--check`.
- Document release rollback and optional iOS / HarmonyOS build behavior when changing client packaging.
- Never commit API keys, personal domains, private Tailnet IPs, `.env` files, or real chat logs/screenshots containing private data.
- Update `README.md` / `README_zh_CN.md`, `CHANGELOG.md`, or `docs/` when changing user-facing behavior or environment variables.
