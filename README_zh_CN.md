<div align="center">

<img src="static/icon-512.png" alt="CrewDeck 图标" width="88">

# CrewDeck

**v1.4.3 · 本机桌面 & VPS 服务器双模式 AI 班组工作台**

[English](README.md) · **简体中文**

[![版本](https://img.shields.io/badge/version-v1.4.3-6d5dfc?style=flat-square)](https://github.com/2094163043/CrewDeck/releases/tag/v1.4.3)
[![Release](https://img.shields.io/github/v/release/2094163043/CrewDeck?style=flat-square&label=release)](https://github.com/2094163043/CrewDeck/releases/latest)
[![下载量](https://img.shields.io/github/downloads/2094163043/CrewDeck/total?style=flat-square&logo=github)](https://github.com/2094163043/CrewDeck/releases)
[![许可证](https://img.shields.io/github/license/2094163043/CrewDeck?style=flat-square)](LICENSE)
[![Python](https://img.shields.io/badge/python-3.11%2B-3776AB?style=flat-square&logo=python&logoColor=white)](#6-从源码docker-与-systemd-运行)

[为什么做它](#why) · [AI 安装](#ai-setup) · [运行条件](#requirements) · [架构与预览](#architecture) · [v1.4.0](#v140) · [下载](#downloads) · [运行](#run) · [文档](#docs)

</div>

<p align="center">
  <img alt="CrewDeck v1.4.0 3D 柴犬展台头图：本机桌面与 VPS 服务器双模式 AI 班组工作台" src="docs/images/00-hero-showcase.png" width="100%">
</p>

<a id="why"></a>

## 为什么做这个工作台（一点折腾思路）

手头同时用上三四个原生 AI 编程 CLI 和几家不同的 API 渠道之后，我越来越觉得日常干活的姿势不太对：不同模型脾气差很多，有的擅长把模糊想法聊透、把控架构边界，有的胜在速度快、额度划算，适合并发搬砖；但它们各自散在不同的终端黑框里，还各有各的 5 小时窗、周限额和 429 冷却周期。结果往往变成人坐在屏幕前开一堆窗口，来回复制粘贴背景、盯着哪家限流了手动切号、改完再挨个去核对。人不像是在用 AI，倒成了给几个 AI 跑腿的传话筒和调度员。

这也是为什么我一直不太感冒“拉个群让几个 Agent 互相开会讨论”的那种多智能体——真正在项目里写代码，群聊只会制造一堆来回客套的废话和上下文噪音。我更顺手的配合方式像带一个开发班组（这也是 CrewDeck 名字的由来）：主对话里只坐一个最懂我意图、全局感最好的模型当**主审**，我只跟它一个人把目标聊透；方案定下来后，由它拆成互不干扰的子单，分头派给后台不同渠道的引擎去并行干活。

重度跑这套模式之后，有几条交过不少 Token 学费才定下来的规矩，被我直接焊进了系统里：

第一条是**别轻信子代理的嘴，也别让同一个模型审自己刚写的代码**。同一个模型写完再自审，几乎必然顺着同一套盲区滑过去，甚至测试没跑通就敢报“已全部修复”。所以我把验收卡成了硬闭环：子单交卷先在后台自动跑客观验证命令，没过直接在原会话打回重改，别拿半成品和几千行报错日志来塞满主对话；命令过了再做异构盲审，最后主审只看真实的文件净变更拍板。

第二条是**视野归主控，权限归单子，额度得是明白账**。开多路并行最怕互相踩踏乱改文件，所以主对话虽然看得见全局，但派出去的每张单子都锁了路径范围，撞上同目录并发就自动隔离工作区、完工再做三方合并。至于多代理吃额度的问题，与其为了不断片去硬撑一个几千轮不关的超长对话、任由频繁回传的子任务消息打碎前缀缓存，不如把长期习惯和共享规则（`AGENTS.md`）抽出来跨会话复用，脏日志关在子任务内部消化，再用自动压缩和本地账本盯住每次调用的缓存命中率与账号冷却，花在哪一目了然。

再往后就是顺理成章的偷懒了：把这套底座做成桌面和云服务器同源，在电脑前聊完派下去的大单，出门合上盖子，路上掏出手机扫个码，或者在微信、飞书、Telegram 里收到主审推过来的待确认项点一下，活儿就能接着往下跑。开源出来，也是想把这套“把人从 AI 保姆变回拍板人”的思路和现成底座分享给有同样痛点的朋友。

<a id="ai-setup"></a>

## 1. 先交给你的 AI：让 AI 帮用户下载、安装并上手使用

**直接复制下面这段提示词，发给任意 AI 编程助手（Claude Code / Codex / Cursor / Antigravity / Pi 等）：**

```text
请帮我在这台电脑或云服务器上下载、安装并上手使用 CrewDeck v1.4.3。

开始前先阅读 CrewDeck 仓库中的 docs/AGENT_START.md 与 docs/WORKFLOW_INTERVIEW.md。
然后检测我的硬件与软件环境：操作系统、CPU 核心数、可用内存（运存 RAM）、
剩余硬盘空间、Python 3.11+、Git，以及 TCP 端口 18880 是否空闲。
用通俗的话告诉我这台机器适合哪一档配置、需要多少 CPU / 内存 / 硬盘。

接着询问我希望怎么用，并帮我二选一：
1) 本机电脑（local 模式）：优先从 GitHub Releases v1.4.3 直接下载 Windows .exe、
   macOS .dmg 或 Linux .AppImage / .deb 桌面安装包（已内嵌后端引擎，双击即用）；
   也可以 git clone 源码后运行 start.bat / start.command / start.sh。
2) 云服务器（vps 模式）：推荐用 Docker Compose 或单实例 systemd 部署（监听 18880），
   再按我的情况搭配 HTTPS 反向代理或 Tailscale 远程访问。

安装完成后，请一步步讲清楚怎么用：
- 首次启动跟着 3 步开干引导完成初始化（或选择连接远程服务器）；
- 绑定我已经登录的 CLI 引擎，或配置一个自定义 API 渠道；
- 在主对话里用「主审子做」并行派单，并按需选择「托管自动」权限模式；
- 需要离开电脑时，用手机扫描二维码接力，或绑定 IM 通道在聊天里继续。

每一条命令都先解释作用再执行；修改配置、开放公网或执行高风险动作前，先等我明确确认。
```

### 面向 AI 代理的机器可读快速摘要

```yaml
repo: https://github.com/2094163043/CrewDeck
release_latest: https://github.com/2094163043/CrewDeck/releases/latest
release_tag_v1_4_3: https://github.com/2094163043/CrewDeck/releases/tag/v1.4.3
modes:
  local:
    intent: 本机桌面 / 个人电脑
    install:
      - 桌面安装包（Windows .exe / macOS .dmg / Linux .AppImage / .deb，内嵌后端，双击即用）
      - 源码启动：git clone 后运行 start.bat / start.command / start.sh
    start_after_install: 首次启动完成 3 步开干引导，默认监听 127.0.0.1:18880
  vps:
    intent: 7x24 云服务器
    install:
      - docker compose up -d
      - 单实例 systemd（监听 18880）
    start_after_install: 搭配 HTTPS 反向代理或 Tailscale 访问，公网务必开启密码模式
default_port: 18880
health_check: curl -fsS http://127.0.0.1:18880/api/health
config_files:
  - data/（SQLite 数据库、会话、租约、设置、用量账本与附件元数据）
  - .env / docker-compose.yml / deploy/systemd/（按部署方式选择）
onboarding_flow:
  - 首启 3 步开干引导，或连接远程服务器
  - 绑定现有 CLI 引擎或自定义 API 渠道
  - 主审子做并行派单，按需选择「托管自动」权限模式
  - 手机扫码接力或绑定 IM 通道
security_red_lines:
  - 不要把 API Key、密码或令牌写入文档、代码或公开仓库
  - 公网访问必须使用 HTTPS 反向代理并设置 HUB_ACCESS_MODE=password
  - 不要把内部管控接口暴露到公网或反向代理
  - 小内存机器不要同时开启多路并行、Playwright 与本地标题模型
```

完整协议见 [`docs/AGENT_START.md`](docs/AGENT_START.md)，内置配置技能见 [`skills/builtin/crewdeck-setup/SKILL.md`](skills/builtin/crewdeck-setup/SKILL.md)。

<a id="requirements"></a>

## 2. 系统运行条件与硬件门槛（CPU 核心 / 内存运存 / 硬盘 / 环境）

CrewDeck 本体很轻，真正决定资源占用的是同时运行多少引擎、是否开启 Playwright 实时观察窗，以及仓库规模。下面三档是实用起点：

| 档位 | CPU 核心 | 内存（运存 RAM） | 可用硬盘 | 适合场景 |
| :--- | :--- | :--- | :--- | :--- |
| **本机轻量体验（local 单引擎对话）** | 2 核 | **4 GB**（空闲 ≥ 1.5 GB） | **2 GB**（桌面安装包约 150–250 MB） | 个人电脑，1 个原生 CLI 或 API 渠道，日常单会话对话 |
| **推荐日常开发（local / vps 多引擎 + 2–4 路并行子代理）** | 4 核 | **8 GB**（空闲 ≥ 4 GB） | **10 GB**（含日志 / 缓存 / 工作区） | 2–4 路引擎或子代理并行，多仓库日常开发与代码审查 |
| **重度多并发 / VPS 全功能（6–8 路并行 + Playwright 实时观察窗 + 视频附件）** | 4–8 核 | **16 GB** | **20 GB+ SSD** | 6–8 路子代理并发，浏览器验收，视频附件播放与多 IM 通道 |

软件与环境前置条件：

- **桌面安装包开箱即用。** Windows `.exe`、macOS `.dmg`、Linux `.AppImage` / `.deb` 已内嵌后端引擎，无需安装 Python，也无需手动配置数据库。
- **源码与 VPS 部署。** 需要 Python 3.11+ 与 Git；Docker 路线只需 Docker 与 Docker Compose。只有从 `static/src/` 重建前端时才需要 Node.js 22+。
- **引擎与浏览器按需安装。** 原生 CLI 引擎需由用户自行安装并登录；Playwright 实时观察窗与浏览器验收需要额外安装 Playwright Chromium。
- **无需 GPU，也无需外置数据库。** CrewDeck 使用本地 SQLite 保存会话、租约、设置、附件元数据与用量账本；硬盘主要消耗在仓库、工具链与附件缓存，备份请放在仓库之外。
- **内存是主要运行开销。** 请为 Hub 主进程、并发的 Node / CLI / MCP 进程、可选 Chromium 与本地标题模型留出余量。

<a id="architecture"></a>

## 3. 系统架构与 v1.4.0 全新界面预览

CrewDeck v1.4.0 采用单实例双模式架构：同一套代码根据运行环境自动适配本机桌面（local）与云服务器（vps），由固定 HTTP 入口（默认 `18880`）、本地控制面、原生 CLI 执行层与显式网络出口组成。

<p align="center">
  <img alt="CrewDeck v1.4.0 单实例双模式架构图：多端接入、控制面、原生引擎与安全出口" src="docs/images/architecture.svg" width="100%">
</p>

### 3.1 全新亮色工作台

v1.4.0 采用极简顶底栏与更克制的工作区布局，主对话流、并行子代理卡片与用量状态集中在同一视图。

<img alt="CrewDeck v1.4.0 亮色工作台：极简顶底栏、工作区与并行子代理卡片" src="docs/images/01-workbench-light.png" width="100%">

### 3.2 暗色模式与子代理详情

暗色模式下的主审子做视图，子代理详情抽屉展示步级轨迹与统一 Diff，并支持「托管自动」权限状态显示。

<img alt="CrewDeck v1.4.0 暗色模式：子代理详情抽屉、托管自动权限与统一 Diff" src="docs/images/02-subagent-drilldown-dark.png" width="100%">

### 3.3 用量账本与配额看板

本地账本展示 7/30 天趋势、缓存命中率，以及按服务、模型、账号排行，并接入 AGY Google Workspace Team 配额解析与 Dots 额度预警。

<img alt="CrewDeck v1.4.0 用量看板：趋势、缓存命中率、账号配额与 Dots 额度预警" src="docs/images/03-usage-analytics.png" width="100%">

### 3.4 设置、主题与安全出口

设置侧栏集中管理多引擎账号池、单账号并发、三套内置视觉风格与自定义强调色，以及 Fail-Closed 安全出口。

<img alt="CrewDeck v1.4.0 设置侧栏：账号池、主题风格、并发控制与安全出口" src="docs/images/04-settings-exits.png" width="100%">

### 3.5 IM 聊天通道

微信 / 飞书 / Telegram 多实例配置，交互提问可直接推送到聊天中回答。

<img alt="CrewDeck v1.4.0 IM 通道：微信、飞书与 Telegram 多实例配置" src="docs/images/05-im-channels.png" width="100%">

### 3.6 手机 PWA 与扫码接力

手机端对话与输入区完成四端适配，支持安装为 PWA，也可通过局域网或 Tailscale 扫码接力。

<img alt="CrewDeck v1.4.0 手机 PWA 对话界面与扫码接力" src="docs/images/06-mobile-pwa.png" width="100%">

### 3.7 六端统一连接页

Windows、macOS、Linux、Android、iOS 与 HarmonyOS 共用的原生客户端连接页。

<img alt="CrewDeck v1.4.0 六端原生客户端统一连接页" src="docs/images/07-client-connect.png" width="100%">

### 3.8 本机首启引导与扫码接力

本机桌面首次启动的 3 步开干引导，覆盖环境检测、引擎绑定与本机 / 远程模式选择。

<img alt="CrewDeck v1.4.0 本机首启 3 步开干引导与扫码接力" src="docs/images/08-local-first-run.png" width="100%">

<a id="v140"></a>

## 4. v1.4.0 核心能力与更新亮点

v1.4.0 将运行形态收敛为**单实例 + Local / VPS 双模式**，并围绕本机桌面手感、权限门控、配额治理与多端体验完成一轮集中升级。

| 能力域 | v1.4.0 新增或改进 |
| :--- | :--- |
| **Local / VPS 双运行模式** | 一套代码自适应本机桌面与云服务器，桌面安装包内置后端并默认以 local 模式启动，也可随时连接远程 VPS。 |
| **三套内置视觉风格 + 自定义强调色** | 默认风格、冷静极客 Linear、温润纸张 Paper 三套主题，支持自定义强调色、极简顶底栏与四端防抖体验。 |
| **ActionGate「托管自动（managed_auto）」** | Fail-Closed 权限门控，在授权范围内自动放行低风险动作，超出范围时默认拒绝并等待确认。 |
| **AGY 配额解析 + Dots 自动熔断** | 解析 AGY Google Workspace Team 配额，Dots 在额度达到 90% 时自动熔断，避免继续消耗。 |
| **本机桌面手感** | 首启 3 步引导、Cmd+K 零延迟命令板、本地预览元素批注，以及局域网与 Tailscale 扫码接力。 |
| **VPS 右侧 Playwright 实时观察窗** | 在 VPS 模式下从右侧实时查看浏览器执行画面，便于远程验收。 |
| **持久化多标签隐藏侧边终端** | 侧边终端支持多标签与隐藏后持久化，切换会话不丢失终端状态。 |
| **账号每日首次自动拉取新模型** | 每个账号每日首次使用时自动刷新可用模型列表，减少手动同步。 |
| **单消息 200 MiB 视频附件播放** | 支持在单条消息中上传并播放最高 200 MiB 的视频附件。 |

v1.4.0 同时保留 v1.x 基础能力：多引擎集成与公共 ACP 运行时、主审子做并行、账号与费用控制、IM 多实例、六端客户端、本地用量账本、长期记忆与隐私审计门禁。

<a id="downloads"></a>

## 5. 下载六端客户端与桌面安装包（.exe / .dmg / .AppImage / .deb / .apk）

<p align="center">
  <a href="https://github.com/2094163043/CrewDeck/releases/latest">
    <img alt="在 GitHub 获取 CrewDeck" src="docs/images/get-it-on-github.svg" width="260">
  </a>
</p>

v1.4.0 官方构建位于 [GitHub Releases](https://github.com/2094163043/CrewDeck/releases/latest)，标签页为 [v1.4.0](https://github.com/2094163043/CrewDeck/releases/tag/v1.4.0)。

| 平台 | 客户端 | 安装包 |
| :--- | :--- | :--- |
| **Windows** | Tauri v2 桌面端 | `.exe`（x64） |
| **macOS** | Tauri v2 桌面端 | `.dmg`（arm64 / x64） |
| **Linux** | Tauri v2 桌面端 | `.AppImage` / `.deb`（x64 / ARM64） |
| **Android** | 原生应用 | 签名 `.apk` |
| **iOS** | 原生应用 | 启用可选构建时提供 `.ipa` / TestFlight |
| **HarmonyOS** | 原生 ArkWeb 应用 | 启用可选构建时提供 `.hap` |
| **Web / PWA** | 浏览器或可安装网页应用 | 自建工作台 |

桌面安装包已内嵌后端引擎，安装后双击即自动以 local 本机模式启动，无需预装 Python；首次启动可选择本机工作台或连接远程 VPS，之后沿用该档案。移动端共用统一多服务器连接页，所有平台也都能使用 PWA。

桌面端与 Android 是必需发布任务，iOS 与鸿蒙为可选任务，请以 Release 实际附件为准。升级前保留下一个版本安装包与兼容数据备份。Windows 构建暂未商业签名，macOS 构建未做 Apple 公证，详见[完整指南](docs/GUIDE_zh_CN.md#首次启动说明)与[代码签名政策](docs/code-signing-policy.md)。

<a id="run"></a>

## 6. 从源码、Docker 与单实例 systemd 运行

### 源码快速开始

源码安装要求 Python 3.11+ 与 Git；只有重建前端时才需要 Node.js 22+。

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

### Docker Compose（vps 单实例）

Docker Compose 适合在云服务器上以单实例运行，或使用自定义 API 渠道与容器化工作区：

```bash
git clone https://github.com/2094163043/CrewDeck.git
cd CrewDeck
docker compose up -d
```

镜像默认不含宿主机原生 CLI、Node.js 或 Chromium。若需要调用宿主机 CLI、使用 Playwright 观察窗或做浏览器验收，请使用源码或 systemd 路线，并显式安装这些依赖。

### 单实例 systemd（VPS 常驻，监听 18880）

常在线 Linux 主机可使用 `deploy/systemd/` 中的单实例单元，将服务监听在 `127.0.0.1:18880`：

```bash
sudo cp deploy/systemd/*.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now crewdeck
sudo systemctl status crewdeck
```

升级时拉取新代码并重启单个实例即可；反向代理始终指向 `127.0.0.1:18880`，不要代理内部控制接口。详见[部署说明](docs/GUIDE_zh_CN.md#两种打开方式--一套工作台)。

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

公网访问务必使用 HTTPS 反代并设置 `HUB_ACCESS_MODE=password`；内部控制接口仅允许本机回环直连。

<a id="docs"></a>

## 7. 文档导航、能力边界与开源协议

- [完整使用文档](docs/GUIDE_zh_CN.md) · [English Guide](docs/GUIDE.md)
- [Agent 启动协议](docs/AGENT_START.md) · [访谈清单](docs/WORKFLOW_INTERVIEW.md)
- [更新日志](CHANGELOG.md) · [参与贡献](CONTRIBUTING.md) · [安全政策](SECURITY.md)
- [客户端源码与构建说明](clients/README.txt) · [代码签名政策](docs/code-signing-policy.md)

**能力边界。** 原生 CLI 必须由用户安装并授权，ACP 扩展仍需手动安装；服务商配额与账单页面仍是最终依据。CrewDeck 不承诺跨渠道故障转移，也不会把配额预测当成账单保证。测试退出码和同侧盲审是证据，不是语义正确性的证明。

CrewDeck 以 [MIT 协议](LICENSE)开源。问题反馈与功能建议请提交至 [GitHub Issues](https://github.com/2094163043/CrewDeck/issues)。
