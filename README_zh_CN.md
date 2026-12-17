<div align="center">

<img src="static/icon-512.png" alt="CrewDeck 图标" width="88">

# CrewDeck

**v1.3.0 · 本地优先的 AI 班组工作台：原生编程 CLI、并行子代理与跨设备控制**

[English](README.md) · **简体中文**

[![版本](https://img.shields.io/badge/version-v1.3.0-6d5dfc?style=flat-square)](https://github.com/2094163043/CrewDeck/releases/tag/v1.3.0)
[![Release](https://img.shields.io/github/v/release/2094163043/CrewDeck?style=flat-square&label=release)](https://github.com/2094163043/CrewDeck/releases/latest)
[![下载量](https://img.shields.io/github/downloads/2094163043/CrewDeck/total?style=flat-square&logo=github)](https://github.com/2094163043/CrewDeck/releases)
[![许可证](https://img.shields.io/github/license/2094163043/CrewDeck?style=flat-square)](LICENSE)
[![Python](https://img.shields.io/badge/python-3.11%2B-3776AB?style=flat-square&logo=python&logoColor=white)](#6-从源码docker-与-systemd-运行)

[AI 安装](#ai-setup) · [运行条件](#requirements) · [架构与预览](#architecture) · [v1.3.0](#v130) · [下载](#downloads) · [运行](#run) · [文档](#docs)

</div>

<a id="ai-setup"></a>

## 1. 先交给你的 AI：让 AI 帮用户一键安装与配置

**直接复制发给你的 AI 助手（Claude Code / Codex / Cursor / Antigravity / Pi 等）：**

```text
请帮我在这台电脑上安装并配置 CrewDeck v1.3.0。

先阅读 CrewDeck 仓库中的 docs/AGENT_START.md 和 docs/WORKFLOW_INTERVIEW.md。
安装前检查我的操作系统、CPU 架构、核心数、可用内存（运存 RAM）、
剩余硬盘、Python 3.11+、Git，以及 TCP 端口 18880 是否空闲。
告诉我哪种安装方案适合这台机器，以及需要多少内存和硬盘。

询问我希望作为个人电脑本机使用，还是部署成 7×24 常在线 Linux 服务器，
然后推荐一条路线：桌面安装包、源码一键启动脚本、仅 API 渠道的 Docker Compose，
或 systemd 蓝绿双槽部署。修改配置或执行高风险动作前，先等我明确确认。

完成安装并启动后，验活：
  curl -fsS http://127.0.0.1:18880/api/health
  ./bin/crewdeck-subagent --list
然后引导我登录至少 1 个原生 CLI，或配置 1 个自定义 API 渠道。
帮助我为 API 渠道设置每日或累计费用限额，并说明仍需我手动完成的
CLI 登录、HTTPS 或服务器配置步骤。
```

### 面向 AI 代理的机器可读执行摘要

1. **环境与硬件预检。** 检查操作系统、架构、CPU 核心、内存（运存 RAM）、硬盘余量、Python 3.11+、Git 与端口 `18880`。按[第 2 节](#requirements)的表格判断，不要假设 2 GB 机器可以同时运行本地标题模型和 Playwright。
2. **安装路径决策树。** 个人桌面优先 `.exe` / `.dmg` / `.AppImage`；需要调用宿主机 CLI 时用 `start.sh` / `start.bat` / `start.command`；仅 API 渠道或容器化工作区可用 Docker Compose；7×24 且需要无感发布时用 systemd 蓝绿双槽。替用户选择前先询问偏好。
3. **启动与健康检查。** 运行所选安装包或启动脚本，确认 `curl -fsS http://127.0.0.1:18880/api/health` 与 `./bin/crewdeck-subagent --list` 均成功，并按实际输出汇报 PASS/FAIL。
4. **配置至少 1 个引擎并设费用边界。** 引导用户完成原生 CLI 登录，或添加自定义 OpenAI / Responses / Anthropic API 渠道；为 API 渠道设置每日或累计费用限额。不得臆测订阅、把密钥写进文档，或把配额预测当成账单事实。
5. **关键避坑。** Docker 镜像默认不含宿主机 CLI、Node.js 或 Chromium；小内存机器默认不启用双本地标题模型与 Playwright；公网部署务必使用 HTTPS 反代并开启密码模式，严禁经 Tailscale Serve、Caddy 或其他代理暴露 `/internal/*` 与 `/__router__/*`。

完整协议见 [`docs/AGENT_START.md`](docs/AGENT_START.md)，内置配置技能见 [`skills/builtin/crewdeck-setup/SKILL.md`](skills/builtin/crewdeck-setup/SKILL.md)。

<a id="requirements"></a>

## 2. 系统运行条件（核心 / 内存运存 / 硬盘 / 环境）

CrewDeck 本身很轻，真正决定资源占用的是同时运行多少引擎、是否启用 Chromium 或本地标题模型，以及仓库规模。下面三档是实用起点，不是人为拔高的最低门槛。

| 档位 | CPU 核心 | 内存（运存 RAM） | 硬盘 | Swap | 适合负载 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **轻量单人 / 最低可运行** | 1–2 核 | **最低 2 GB，推荐 3–4 GB** | **30 GB SSD** | 2 GB | 1 个自定义 API 或 1 个原生 CLI；中小仓库；不开本地标题模型与 Playwright |
| **推荐日常多引擎并行（主力推荐）** | **4 核** | **8 GB** | **60–80 GB SSD** | 4–8 GB | 2–4 路引擎或子代理并行；可选 1 个轻量本地标题模型；多仓库日常开发 |
| **高并发多子代理 / 浏览器验收 + 本地模型** | **8–16 核** | **16–32 GB** | **150–250 GB NVMe/SSD** | 8–16 GB | 4–8 路子代理并发；多个 Node/MCP 工具；Playwright/Chromium；双本地标题模型；蓝绿发布；大型仓库 |

四点实用说明：

- **无需 GPU，也无需外置数据库。** CrewDeck 使用本地 SQLite 保存会话、租约、设置、附件元数据与用量账本。
- **内存（运存）是主要运行开销。** 需要为 Hub 主进程、并发的 Node/CLI/MCP 进程、可选 Chromium、可选本地标题模型，以及蓝绿发布期双槽短暂并存留出余量。
- **硬盘主要消耗在仓库与工具链。** 工作区与 `node_modules`、已安装 CLI、Chromium、本地模型权重、SQLite/WAL 和有自动上限的附件缓存是大头；备份应放在仓库之外。
- **软件与网络依赖。** 源码安装必需 Python 3.11+，强烈建议安装 Git；只有从 `static/src/` 重建前端时才需要 Node.js 22+。原生引擎需要可用的 HTTPS 出站或代理；浏览器验收还需要兼容的 Chromium。

<a id="architecture"></a>

## 3. 系统架构与新版界面预览

CrewDeck 由固定 HTTP 入口、本地控制面、原生 CLI 执行层与显式网络出口组成。蓝绿模式下，路由持有 `127.0.0.1:18880`，把新任务切到主槽，同时让已有会话继续留在旧槽直到排空结束。

<img alt="CrewDeck v1.3.0 架构：多端接入、控制面、原生引擎、安全出口与蓝绿路由" src="docs/images/architecture.svg" width="100%">

### 3.1 亮色主工作台

工作区分组、主对话流、并行子代理卡片，以及底栏上下文与出口状态集中在同一视图。

<img alt="CrewDeck 亮色工作台：工作区分组、主对话流与并行子代理卡片" src="docs/images/01-workbench-light.png" width="100%">

### 3.2 暗色模式与子代理详情

暗色模式展示主审子做、子代理详情抽屉的步级轨迹，以及统一 Diff。

<img alt="CrewDeck 暗色模式：子代理详情抽屉与统一 Diff" src="docs/images/02-subagent-drilldown-dark.png" width="100%">

### 3.3 用量账本与配额看板

轻量化本地账本展示 7/30 天趋势、缓存命中率，以及按服务、模型、账号排行。

<img alt="CrewDeck 用量分析：趋势、缓存命中率与服务模型账号排行" src="docs/images/03-usage-analytics.png" width="100%">

### 3.4 设置与安全出口

设置侧栏集中管理多引擎账号池、单账号并发控制与 Fail-Closed 安全出口路由。

<img alt="CrewDeck 设置侧栏：账号池、并发控制与安全出口" src="docs/images/04-settings-exits.png" width="100%">

### 3.5 IM 聊天通道

微信 / 飞书 / Telegram 多实例配置，交互提问可直接推送到聊天中回答。

<img alt="CrewDeck IM 通道：微信、飞书与 Telegram 多实例配置" src="docs/images/05-im-channels.png" width="100%">

### 3.6 手机 PWA

手机端对话与输入区适配，支持安装为 PWA。

<img alt="CrewDeck 手机 PWA 对话与输入区" src="docs/images/06-mobile-pwa.png" width="100%">

### 3.7 六端统一连接页

Windows、macOS、Linux、Android、iOS 与 HarmonyOS 共用的原生客户端连接页。

<img alt="CrewDeck 六端原生客户端统一连接页" src="docs/images/07-client-connect.png" width="100%">

<a id="v130"></a>

## 4. v1.3.0 核心能力与近期更新亮点

v1.3.0 重点提升并行执行可靠性、账号与费用可控性、远程交互体验，并让发布过程不中断正在运行的对话。

| 能力域 | v1.3.0 新增或改进 |
| :--- | :--- |
| **多引擎集成 + 公共 ACP 运行时** | 原生 CLI 驱动与通用 ACP 运行时共用流式事件、权限审批、续聊、取消与进程回收；官方 ACP 目录可离线发现并在线刷新。 |
| **Qoder + WorkBuddy 双站** | Qoder 加入可发现引擎；WorkBuddy 以中国站 / 国际站逻辑引擎接入，共享原生账号存储并支持站点感知路由。 |
| **主审子做并行 + 单账号并发均衡** | 支持 1/2/4/6/8 路并行执行，配合限定范围写锁与客观验收；账号并发槽位在显式锁号与出口容量约束内均衡分配任务。 |
| **通用账号 API Key 生命周期 + 429 冷却** | 支持的引擎统一完成账号级 Key 的设置、查看、脱敏与清除；触发限流后进入可见冷却，避免反复冲击同一账号。 |
| **本机按需单文件取件** | PC 伴随代理可在需要时读取单个白名单文件，不必同步整个磁盘；传输分块，并受工作区与路径规则约束。 |
| **轻量 SWR 用量账本** | Stale-While-Revalidate（过期数据先返回、后台刷新）提升账本响应速度；失败轮次不计入已完成轮次汇总，跨槽写入会刷新事件流。 |
| **IM 多实例 + 交互提问直达** | 微信、飞书、Telegram 支持多实例，各自独立配对、路由与运行状态；主线程和子代理提问可直接在聊天中回答。 |
| **四端 UI + 流式防抖** | 桌面明暗、iPad 与手机布局保持控件可见；流式更新合批渲染，减少重复重绘且不丢失工具或提问状态。 |
| **蓝绿双槽排空 + 租约恢复** | 路由切槽时不搬迁在跑会话；心跳租约保护运行中任务，启动恢复只回收孤儿或已过期任务。 |

v1.3.0 也保留 v1.x 基础能力：中枢 / 执行 / 顾问分工、`/relay`、`/monitor`、Meta Muse Spaces、长期记忆、动作审批、事件连接器、Dot / Muse 主动管家、六端客户端、本地用量账本与隐私审计门禁。

<a id="downloads"></a>

## 5. 下载六端原生客户端与桌面安装包

<p align="center">
  <a href="https://github.com/2094163043/CrewDeck/releases/latest">
    <img alt="在 GitHub 获取 CrewDeck" src="docs/images/get-it-on-github.svg" width="260">
  </a>
</p>

v1.3.0 官方构建位于 [GitHub Releases](https://github.com/2094163043/CrewDeck/releases/latest)，标签页为 [v1.3.0](https://github.com/2094163043/CrewDeck/releases/tag/v1.3.0)。

| 平台 | 客户端 | 安装包 |
| :--- | :--- | :--- |
| **Windows** | Tauri v2 桌面端 | `.exe`（x64） |
| **macOS** | Tauri v2 桌面端 | `.dmg`（arm64 / x64） |
| **Linux** | Tauri v2 桌面端 | `.AppImage` / `.deb`（x64 / ARM64） |
| **Android** | 原生应用 | 签名 `.apk` |
| **iOS** | 原生应用 | 启用可选构建时提供 `.ipa` / TestFlight |
| **HarmonyOS** | 原生 ArkWeb 应用 | 启用可选构建时提供 `.hap` |
| **Web / PWA** | 浏览器或可安装网页应用 | 自建工作台 |

桌面安装包已内嵌后端引擎与 PC 本机取件插件。首次启动选择本机工作台或远程服务器，之后沿用该档案；移动端共用统一多服务器连接页，所有平台也都能使用 PWA。

桌面端与 Android 是必需发布任务，iOS 与鸿蒙为可选任务，请以 Release 实际附件为准。升级前保留下一个版本安装包与兼容数据备份。Windows 构建暂未商业签名，macOS 构建未做 Apple 公证，详见[完整指南](docs/GUIDE_zh_CN.md#首次启动说明)与[代码签名政策](docs/code-signing-policy.md)。

<a id="run"></a>

## 6. 从源码、Docker 与 systemd 运行

### 源码快速开始

源码安装要求 Python 3.11+；只有重建前端时才需要 Node.js 22+。

```bash
git clone https://github.com/2094163043/CrewDeck.git
cd CrewDeck
./start.sh                 # Linux / WSL
# Windows 使用 start.bat
# macOS 使用 ./start.command
```

也可以手动创建虚拟环境：

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
python app.py
```

打开 `http://127.0.0.1:18880` 并验活：

```bash
curl -fsS http://127.0.0.1:18880/api/health
./bin/crewdeck-subagent --list
```

### Docker Compose

Docker Compose 适合自定义 API 渠道或容器化工作区：

```bash
git clone https://github.com/2094163043/CrewDeck.git
cd CrewDeck
docker compose up -d
```

镜像默认不含宿主机原生 CLI、Node.js 或 Chromium。若需要调用宿主机 CLI 或做浏览器验收，请使用源码或 systemd 路线，并显式安装这些依赖。

### systemd 蓝绿双槽部署

常在线 Linux 主机可安装 `deploy/systemd/` 中的单元，并通过部署脚本发布，不要直接重启服务：

```bash
cd /opt/crewdeck
./scripts/bluegreen_deploy.sh --bootstrap  # 仅首次迁移，且必须在空闲维护窗口
./scripts/bluegreen_deploy.sh              # 日常发布
./scripts/bluegreen_deploy.sh --wait       # 发布并等待旧槽排空退出
./scripts/bluegreen_deploy.sh --status     # 主槽、排空进度与队列
./scripts/bluegreen_deploy.sh --rollback   # 打印非破坏性回滚指引
```

反向代理始终指向固定路由 `127.0.0.1:18880`，不要代理内部控制面。详见[部署说明](docs/GUIDE_zh_CN.md#两种打开方式--一套工作台)。

### 常用 CLI 命令

当前入口为 `crewdeck-subagent`，`tailai-subagent` 保留为兼容别名。

```bash
./bin/crewdeck-subagent --list
./bin/crewdeck-subagent --harness codex --cwd ./repo --mode plan "审查缓存并发风险"
./bin/crewdeck-subagent --harness claude --cwd ./repo --mode auto "实现修复并补齐测试" \
  --allowed-paths src/cache,tests/test_cache.py --verify-cmd "pytest -q" --json
./bin/crewdeck-subagent --inspect <run_id>
./bin/crewdeck-subagent --resume <run_id> --mode auto "补齐缺失的边界测试"

# 兼容别名
./bin/tailai-subagent --list

# 步级运行监控
./bin/crewdeck-cli-monitor --list --limit 15
./bin/crewdeck-cli-monitor --thread <thread_id>

# 隐私门禁
python scripts/privacy_audit.py --root .
```

公网访问务必使用 HTTPS 反代并设置 `HUB_ACCESS_MODE=password`；`/internal/*` 与 `/__router__/*` 仅允许本机回环直连。

<a id="docs"></a>

## 7. 文档导航、能力边界与开源协议

- [完整使用文档](docs/GUIDE_zh_CN.md) · [English Guide](docs/GUIDE.md)
- [Agent 启动协议](docs/AGENT_START.md) · [访谈清单](docs/WORKFLOW_INTERVIEW.md)
- [更新日志](CHANGELOG.md) · [参与贡献](CONTRIBUTING.md) · [安全政策](SECURITY.md)
- [客户端源码与构建说明](clients/README.txt) · [代码签名政策](docs/code-signing-policy.md)

**能力边界。** 原生 CLI 必须由用户安装并授权，ACP 扩展仍需手动安装；服务商配额与账单页面仍是最终依据。CrewDeck 不承诺跨渠道故障转移，也不会把配额预测当成账单保证。测试退出码和同侧盲审是证据，不是语义正确性的证明。蓝绿部署需要 systemd，首次引导必须在会话与队列为空的维护窗口进行。

CrewDeck 以 [MIT 协议](LICENSE)开源。问题反馈与功能建议请提交至 [GitHub Issues](https://github.com/2094163043/CrewDeck/issues)。
