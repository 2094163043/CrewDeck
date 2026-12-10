<div align="center">

<img src="static/icon-512.png" alt="TailAI Hub" width="88">

# TailAI Hub

驱动本机原生 AI 编程 CLI 的统一工作台，桌面、手机与命令行无缝协作。

[English](README.md) · **简体中文**

[![Release](https://img.shields.io/github/v/release/2094163043/tail-ai-hub?style=flat-square&label=release)](https://github.com/2094163043/tail-ai-hub/releases/latest)
[![Downloads](https://img.shields.io/github/downloads/2094163043/tail-ai-hub/total?style=flat-square&logo=github)](https://github.com/2094163043/tail-ai-hub/releases)
[![License](https://img.shields.io/github/license/2094163043/tail-ai-hub?style=flat-square)](LICENSE)
[![Python](https://img.shields.io/badge/python-3.11%2B-3776AB?style=flat-square&logo=python&logoColor=white)](#从源码运行)

[下载](#下载) · [功能](#功能) · [更新日志](CHANGELOG.md) · [完整文档](docs/GUIDE_zh_CN.md) · [从源码运行](#从源码运行)

</div>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/preview-dark.png">
    <img alt="TailAI Hub 在 MacBook 与手机上的工作台界面" src="docs/images/preview.png" width="92%">
  </picture>
</p>

## 功能

- **原生 AI CLI 统一调度**：直接驱动本机已安装的官方 CLI（`claude`、`codex`、`agy`、`dsh`、`droid`、`pi`、`kimi`、`glm`、`workbuddy`、`muse`、`openclaw`）及自定义 OpenAI / Anthropic 渠道，完整保留各 CLI 原生 OAuth、订阅配额、工具链、MCP、Skills、插件与 `/` 斜杠命令。
- **「主审子做」与文件级写锁**：支持跨引擎只读规划、并行子代理派单、`--allowed-paths` 路径写锁零词元排队、步级工具轨迹回放与 Git Diff 行内批注返工。
- **开箱即用桌面版与六端协同**：Windows、macOS、Linux 桌面安装包已内嵌独立后端引擎，无需预装 Python 或配置 Tailscale，首次打开可一键选择本机工作台或连接远程 VPS；配合 Android APK、手机 PWA 与 PC Bridge 实现跨端无缝接力。
- **本地用量账本与透明配额**：实时展示会话上下文占用（如 `44.7k / 272k`）、缓存命中率、TTFT / TPS、5 小时与周限额及等效费用，数据全留本地 SQLite，无第三方遥测。
- **Fail-Closed 多出口路由**：按引擎或会话分配直连与自定义 HTTP / SOCKS5 上游代理，开启保护后代理不可用即显式阻断，绝不静默回落裸连。
- **IM 远程遥控与多会话并排**：通过一次性配对码绑定个人微信、飞书或 Telegram，离开电脑也能发起、查看或终止长任务；`/split` 最多支持 6 个引擎并排对比。
- **本机单用或 7×24 VPS 蓝绿部署**：同一套代码支持本机启动，也支持 VPS 蓝绿双槽无感排空发布（`router.py` 固定 `:18880`）、活跃租约保护与仅回环控制面。
- **完全开源且数据留在本机**，以 MIT 协议发布。

## 下载

按你的使用习惯三选一：

| 使用方式 | 推荐做法 | 体验效果 |
| --- | --- | --- |
| **本机桌面版** | 从下方下载 `.exe` / `.dmg` / `.AppImage` | 内嵌后端引擎，首次打开可选本机工作台或连接远程 VPS，免配 Python。 |
| **本机纯网页版（不装 `.exe`）** | 克隆源码运行 `start.bat` / `start.command` / `./start.sh` | 浏览器打开 `http://127.0.0.1:18880`，Edge / Chrome 一键安装到桌面。 |
| **手机 + iPad + 电脑 24h 跨端网页版** | 在 Linux VPS 跑起服务（源码或 `docker compose up -d`）+ Tailscale Serve 或 Caddy | 全设备打开同一 HTTPS 网址随时续聊，关电脑长任务继续跑。 |

从 [GitHub Releases](https://github.com/2094163043/tail-ai-hub/releases/latest) 获取最新安装包。桌面版内置后端引擎：首次打开可一键选择「本机工作台」（免配 Python 与 Tailscale）或连接远程 VPS，之后启动自动进入所选工作台。

| 平台 | 安装包 | 说明 |
| --- | --- | --- |
| Windows 10 及以上 | 安装版（`.exe`，x64） | 内嵌本机后端引擎与 PC Bridge，支持自动检查更新。 |
| macOS 12 及以上 | Apple Silicon（`arm64`）与 Intel（`x64`）DMG | 内嵌本机后端引擎，支持应用内更新。 |
| Linux | `.AppImage` 与 `.deb`，分 `x64` 与 `ARM64` | 内嵌本机后端引擎，支持应用内更新。 |
| Android | 签名 `.apk` | 支持多服务器档案、主题同步与后台完成提醒。 |
| iOS / 鸿蒙 | PWA（添加到主屏幕）/ 原生壳 | 完整流式工作台，移动端输入防自动缩放。 |

<p>
  <a href="https://github.com/2094163043/tail-ai-hub/releases/latest"><img alt="Get it on GitHub" src="docs/images/get-it-on-github.svg" height="54"></a>
</p>

**Windows 与 macOS 首次打开**

- **Windows**：开源 `.exe` 暂未配备商业签名证书，首次运行如遇 SmartScreen 蓝屏拦截，点 **更多信息 → 仍要运行** 即可。
- **macOS**：应用未经 Apple 公证，拖进「应用程序」后运行 `xattr -dr com.apple.quarantine /Applications/TailAI.app`，或在「系统设置 → 隐私与安全性」点「仍要打开」。

<details>
<summary>查看更多界面实拍（子代理 Diff 抽屉、用量账本、多出口路由、IM 远程遥控）</summary>

<p align="center">
  <img src="docs/images/02-subagent-drilldown-dark.png" alt="暗色模式与子代理执行详情抽屉" width="48%">
  <img src="docs/images/03-usage-analytics.png" alt="用量账本与缓存命中率统计" width="48%">
</p>
<p align="center">
  <img src="docs/images/04-settings-exits.png" alt="Fail-Closed 多出口路由设置" width="48%">
  <img src="docs/images/05-im-channels.png" alt="个人微信、飞书与 Telegram 配对设置" width="48%">
</p>

</details>

## 使用

**跨引擎子代理命令行派单**

```bash
./bin/tailai-subagent --list
./bin/tailai-subagent --harness codex --cwd ./repo --mode plan "审查缓存并发击穿风险"
./bin/tailai-subagent --harness claude --cwd ./repo --mode auto "实现修复并补齐单测" \
  --allowed-paths src/cache,tests/test_cache.py --json
./bin/tailai-subagent --inspect <run_id>
```

**步级运行诊断与 VPS 蓝绿发布**

```bash
./bin/tailai-cli-monitor --list --limit 15
./scripts/bluegreen_deploy.sh --status
```

完整的 11 款原生 CLI 与自定义 API 渠道接入清单、多账号自动切号、系统架构图、环境变量、安全隐私设计与全部命令行参数，请查阅 [完整使用文档](docs/GUIDE_zh_CN.md)。

## 从源码运行

需要 [Python](https://www.python.org/) 3.11+（仅修改 `static/src/` 前端源码时需要 [Node.js](https://nodejs.org/) 22+ 重新构建）。

```bash
git clone https://github.com/2094163043/tail-ai-hub.git
cd tail-ai-hub
```

| 平台 | 一键启动 | 手动启动 |
| --- | --- | --- |
| Windows | 双击 `start.bat` | `python -m venv .venv && .venv\Scripts\activate && pip install -r requirements.txt && python app.py` |
| macOS | 双击 `start.command` | `python3 -m venv .venv && source .venv/bin/activate && pip install -r requirements.txt && python app.py` |
| Linux / WSL | `./start.sh` | `python3 -m venv .venv && source .venv/bin/activate && pip install -r requirements.txt && python app.py` |

启动后浏览器自动打开 `http://127.0.0.1:18880`。修改 `static/src/` 后运行 `node scripts/build_app_js.mjs` 重建静态包。六端桌面与移动客户端源码统一维护在 [`clients/`](clients/README.txt) 目录。

**3 步自建 7×24 跨端网页版（VPS / 家用主机）**

1. 在 Linux 主机拉起服务：需直接调用宿主机原生 CLI 时运行 `./start.sh`（或配置 `deploy/systemd/`）；偏好容器隔离时直接执行 `docker compose up -d`（首次管理员密码写入 `data/initial_admin_password.txt`，登录后自动销毁）。
2. 为 `127.0.0.1:18880` 套上 HTTPS 网页入口（二选一）：
   - **免买域名私有网址（最省事）**：安装 [Tailscale](https://tailscale.com/) 后执行一行 `tailscale serve --bg http://127.0.0.1:18880`，立即获得专属 HTTPS 网址，自己名下电脑、iPad、手机直开免登。
   - **绑定自有域名密码登录**：开启 `HUB_ACCESS_MODE=password`，参照 [`deploy/Caddyfile.example`](deploy/Caddyfile.example) 用 Caddy 自动签发证书。
3. 在浏览器打开网址（支持 Edge / Chrome「安装应用」与 Safari「添加到主屏幕」），或在桌面/安卓客户端填入该地址。详细步骤见 [VPS 网页版部署说明](docs/GUIDE_zh_CN.md#vps-3-步自建跨端网页版)。

## 支持

给仓库点一个 Star 是支持本项目最简单的方式。问题反馈与功能建议请提交至 [GitHub Issues](https://github.com/2094163043/tail-ai-hub/issues)。

## 许可证

TailAI Hub 以 [MIT 协议](LICENSE)开源发布。另见 [代码签名政策](docs/code-signing-policy.md)。
