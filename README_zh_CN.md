<div align="center">

<img src="static/icon-512.png" alt="CrewDeck M4 图标" width="88">

# CrewDeck

**v1.2.0 · 主动式多 CLI 编排与跨会话接力工作台**

把原生 AI CLI 组成一支能交付、能验真的班组：中枢主审负责拆单与验收，执行小队并行施工，顾问位处理高门槛分叉，Dot / Muse 主动推进长任务。

[English](README.md) · **简体中文**

[![Release](https://img.shields.io/github/v/release/2094163043/CrewDeck?style=flat-square&label=release)](https://github.com/2094163043/CrewDeck/releases/latest)
[![Downloads](https://img.shields.io/github/downloads/2094163043/CrewDeck/total?style=flat-square&logo=github)](https://github.com/2094163043/CrewDeck/releases)
[![License](https://img.shields.io/github/license/2094163043/CrewDeck?style=flat-square)](LICENSE)
[![Python](https://img.shields.io/badge/python-3.11%2B-3776AB?style=flat-square&logo=python&logoColor=white)](#从源码运行)

[下载](#下载六端原生客户端与-webpwa) · [v1.2.0 能力矩阵](#v120-核心能力矩阵) · [Agent 自动配置](#一句话交给-ai-agent-自动配置) · [完整文档](docs/GUIDE_zh_CN.md) · [更新日志](CHANGELOG.md)

</div>

<p align="center">
  <img alt="CrewDeck v1.2.0 架构：六端原生客户端、Agent OS、原生 CLI 与安全出口" src="docs/images/architecture.svg" width="92%">
</p>

## 为什么是 CrewDeck

CrewDeck 不是又一堆终端窗口，也不是把能力裁到最低公分母的 API 套壳。它直接启动本机已有的官方 CLI，保留各自的 OAuth 登录、订阅套餐、工具链、MCP、Skills、插件与斜杠命令；在此之上补齐单个 CLI 缺少的协同层：限定范围的并行执行、客观验收、跨会话交接、主动协助，以及跨设备的一致体验。

核心是**三体协同**：

| 角色 | 职责 | 边界 |
| :--- | :--- | :--- |
| **中枢主审（Hub）** | 只读拆单、派工、客观验收与终审 | 不亲手执行自己制定的方案 |
| **并行执行小队（Executor）** | 多原生引擎限定范围施工、测试与同侧盲审 | 只写 `--allowed-paths` 内路径，不能给自己打分 |
| **高门槛顾问位（Advisor）** | 视觉定调、重大方案分叉、返工仲裁 | 纯文本 ≤ 3KB、零工具、5 小时滚动窗口最多 3 次 |

**费用与账号边界。** CrewDeck 在本机记录用量、展示可获取的 5h/7d 配额并预测余量；同渠道账号存在**显式选择与锁定边界**，自定义 API 渠道支持**每日 / 累计费用限额**，达到已配置限额后停止请求。CrewDeck **不承诺**按配额自动派单、自动轮换切号或跨渠道故障转移。各服务商的配额与账单页面仍是最终依据。

## v1.2.0 核心能力矩阵

| 能力域 | v1.2.0 可以做什么 |
| :--- | :--- |
| **主审子做 + 原生多引擎调度** | 只读规划与限定范围写入可委派给 11 款原生 CLI 驱动及自定义 API 渠道；文件级写锁、零词元锁排队、`--verify-cmd` 客观验收、同侧只读盲审。 |
| **官方 ACP Registry 1.0.0 + 通用 ACP 运行时** | 内置 **47 项 Apache-2.0 官方快照**，支持在线同步与 **36 项去重 `ext:*` ACP 扩展**；含宿主 / ARM64 架构检测、手动安装命令复制、plan/auto 权限审批、多轮续聊与四端防裁切目录。 |
| **Kimi Code CLI 2.10.0 常驻 ACP** | 通过原生 ACP 适配器驱动 Kimi，支持 **256K 上下文**、`.kimi-code` / 旧版 `.kimi` 兼容、中国站 / 国际站 OAuth 与 **5h/7d 配额快照**、原生 `KIMI_MODEL_*` API Key 模式、连接池隔离，以及 plan 真只读 / auto 读写。 |
| **顾问位闸门** | `--advisor-gate` 只接受 `visual_or_tone`、`major_plan_fork`、`rework_arbitration` 三种枚举；`--advisor-dry-run` 不消耗顾问名额，`--advisor-override --advisor-reason "..."` 可留痕破格。 |
| **Dot / Muse 主动管家** | 定时巡检、定时汇报、主动进度推送；常驻任务按计划唤醒会话，轮末热缓存预压缩让长任务持续轻量运行。 |
| **Agent OS + Meta Muse Spaces** | 从目标生成动态项目空间，用状态、指标、清单、进展流、摘要与网页盯守卡片组织工作；会话可绑定空间，相关轮次携带精简空间上下文。 |
| **长期记忆 + 敏感护栏** | 跨会话保存显式偏好与既定规则，作用域覆盖全局、工作区与空间；疑似凭据在写入时拒绝、使用时过滤。 |
| **Muse Sentinel 动作审批** | 发邮件、外部 Webhook 写入、外部 IM、高危 Shell 命令、浏览器表单提交等敏感动作先审批后执行；审批单覆盖待处理、批准、拒绝、已执行与过期状态。 |
| **事件连接器** | Webhook、IMAP 邮件只读增量、公开网页盯守、接力钩子可触发目标会话；连接器密钥隔离保存，读取时仅返回脱敏信息。 |
| **新版 `/relay`** | 可从空白新对话或已有目标会话起步；支持单上游与多路汇合；通过 `resolve_safe_model_choice` 清洗继承模型；自动交接包头限制在 **1200 字**内。零词元等待状态可跨快照与详情缓存保留，上游开始新轮次时会清理旧完成状态。 |
| **`/monitor` 只读副屏监工** | 打开 `/monitor`，以明暗双主题只读查看运行工作与已登录多账号配额全池；来自监工页的写请求会被拦截，`GET /api/monitor/snapshot` 返回禁止缓存的聚合快照。 |
| **移动端 / iPad 极速微交互** | 自适应流式正文、稳定底部导航、触控友好的底部抽屉、不重叠的点击区，输入框至少 `16px`，避免 iOS 聚焦自动放大。 |
| **蓝绿双槽排空发布** | 先起备用槽，再由固定路由切流，旧槽排空在跑任务；用 `scripts/bluegreen_deploy.sh` 查状态或获取回滚指引。 |
| **隐私审计** | 发布前用 `scripts/privacy_audit.py` 检查私人账号、私密域名、本机路径与内网网段，作为发布门禁。 |

### 引擎生态：官方 ACP Registry 与 Kimi Code

**官方 ACP Registry 1.0.0 通用 ACP 运行时。** CrewDeck 内置 **47 项 Apache-2.0 官方精简快照**，与现有驱动目录融合去重后提供 **36 项 `ext:*` ACP 扩展**。在「设置 → 扩展与自动化 → CLI / ACP 自动发现」点击「同步官方 ACP 目录」（`POST /api/cli-discovery/sync-registry`）即可在线刷新；同步失败会保留上次缓存或内置快照。目录逐项展示 ACP 协议、本机 / 最新版本、宿主架构与 ARM64 兼容性；未安装工具只提供**可复制的终端手动安装命令**，不会自动安装。已安装扩展启用后以 `ext:<id>` 参与调度，停用则回退到内置驱动。

通用 ACP 运行时覆盖正文、思考、计划、工具调用与用量流式事件；执行 **plan 只读**与 **auto 读写**权限策略；支持多轮会话 load/resume 续聊，并在取消或结束后回收进程。目录行、操作按钮、安装提示与 UTC+8 同步时间在桌面明暗、iPad 与手机四端均完整显示、不横向裁切。

**Kimi Code CLI 2.10.0 常驻 ACP 适配。** `kimi` 驱动通过 `kimi acp` 与常驻连接池运行，按账号、模型、代理和 CLI 主目录隔离连接。优先读取新版 `.kimi-code`，兼容旧版 `.kimi`；支持 **kimi.com 中国站 / kimi.ai 国际站 OAuth** 与 **5h/7d 配额快照**，也可使用原生 `KIMI_MODEL_*` API Key 配置。编程模型上下文为 **256K（262,144 Token）**。plan 模式设置 Kimi 原生只读模式并拒绝写入 / 执行审批，auto 模式允许限定范围读写；原生斜杠命令与仅压缩请求会安全回退到一次性 CLI 通道。

## 下载：六端原生客户端与 Web/PWA

所有官方构建均发布在 [**GitHub Releases**](https://github.com/2094163043/CrewDeck/releases/latest)。v1.2.0 的网页与六端原生客户端统一使用 **M4 图标体系**。

| 平台 | 原生客户端 | Release 产物 |
| :--- | :--- | :--- |
| **Windows** | Tauri v2 桌面端 | `.exe`（x64），内嵌后端 |
| **macOS** | Tauri v2 桌面端 | `.dmg`（arm64 / x64），内嵌后端 |
| **Linux** | Tauri v2 桌面端 | `.AppImage` / `.deb`（x64 / ARM64），内嵌后端 |
| **Android** | 原生应用 | 签名 `.apk` |
| **iOS** | 原生应用 | 启用可选 iOS 构建时提供 `.ipa` / TestFlight |
| **HarmonyOS** | 原生 ArkWeb 应用 | 启用可选鸿蒙构建时提供 `.hap` |
| **Web / PWA** | 浏览器 / 可安装网页应用 | 自建工作台，支持添加到主屏幕或安装应用 |

桌面安装包包含本机引擎：首次启动选择本机工作台或远程服务器，之后直接复用档案。Android、iOS 与 HarmonyOS 通过统一多服务器连接页接入；所有平台也都能使用 PWA。

**产物与回滚**

- 桌面端与 Android 是必需发布任务；iOS 与鸿蒙为可选任务，未启用时可能跳过。请以 v1.2.0 Release 实际附件为准，不要默认所有可选包都存在。
- 手动安装使用对应平台包；`.sig`、`.app.tar.gz`、`latest.json`、`releases-manifest.json` 用于签名应用内更新与完整性校验，`SHA256SUMS.txt` 用于校验下载文件。
- 升级前保留下一个版本的安装包与应用数据备份。原生客户端回滚时安装旧平台包并恢复兼容数据备份；自建蓝绿部署先用 `./scripts/bluegreen_deploy.sh --status` 查状态，再用 `--rollback` 获取非破坏性指引，脚本不会直接删除数据。
- Windows 构建暂未商业签名，macOS 构建未做 Apple 公证，详见[首次启动说明](docs/GUIDE_zh_CN.md#首次启动说明)与[代码签名政策](docs/code-signing-policy.md)。

**图标来源。** `clients/scripts/build_icons.py` 从 M4 矢量母版生成平台尺寸，包括 Windows ICO、macOS ICNS、Android、iOS、HarmonyOS 与 Web/PWA。修改母版后运行 `python3 clients/scripts/build_icons.py`。`clients/scripts/sync_connect_assets.mjs` 将共享连接界面同步到 Android、iOS 与 HarmonyOS，CI 用 `node clients/scripts/sync_connect_assets.mjs --check` 检查一致性。详见 [`clients/README.txt`](clients/README.txt)。

**品牌升级兼容。** 原 `tail-ai-hub` 项目已升级为 **CrewDeck**。老客户端继续通过 `dev.tailai.client`、Tauri 更新公钥、`window.TailAINative` 与 `tailai.servers.v1` 档案存储保持热更新兼容；`bin/tailai-subagent` 与 `tailai.servers.v1` 也保留原名。仓库与发布地址统一为 `2094163043/CrewDeck`。

## 一句话交给 AI Agent 自动配置

克隆仓库后，把下面这段交给编程 Agent：

```text
请阅读 https://github.com/2094163043/CrewDeck 的 docs/AGENT_START.md，
按 docs/WORKFLOW_INTERVIEW.md 完成一轮访谈，确认分工后执行
skills/builtin/crewdeck-setup/SKILL.md，完成 CrewDeck 安装与验活。
```

可执行协议固定为**访谈摸底 → 确认分工表 → 安装验活**。未获确认前，Agent 不得假设订阅或修改配置。

```bash
git clone https://github.com/2094163043/CrewDeck.git
cd CrewDeck
./start.sh                 # Linux / WSL；Windows 用 start.bat，macOS 用 start.command
```

启动后打开 `http://127.0.0.1:18880`。内置技能位于 [`skills/builtin/crewdeck-setup/SKILL.md`](skills/builtin/crewdeck-setup/SKILL.md)，完整协议见 [`docs/AGENT_START.md`](docs/AGENT_START.md)。验活覆盖 CLI 发现、写锁与测试、顾问预检、`/relay`、`/monitor`、Spaces、记忆护栏、动作审批、事件连接器与主动提醒。

## 推荐设置（可选，效果更好）

**首次使用必选：**先选择本机工作台或远程服务器，并确保至少登录 1 个 CLI 引擎，或配置 1 个自定义 API 渠道。

推荐设置向导可以一键应用下列建议，也可以点「跳过，以后再说」，之后随时在设置页重新打开：

1. **对话标题：**AGY / Kimi 原生 CLI 标题自动优先同步，零额外模型开销。Codex / Claude / Pi / Droid 等引擎建议在「设置 → 对话标题」选用轻量模型，如 `gemini-2.5-flash`、`gpt-5.4-nano` 或本机离线小模型；避免使用高思考重模型导致 25 秒超时。Codex 还支持自动回写标题，保持终端与工作台两边一致。
2. **默认主模型与子代理分工：**在设置页按习惯固定默认引擎与子代理，减少每次任务重复选择。
3. **工作区规则与完成提醒：**用 `AGENTS.local.md` 维护项目专属规则，并为长任务开启桌面完成提醒。
4. **网络代理出口：**按需配置；直连已经可用时无需修改。

### 桌面版 EXE 首次启动与推荐向导

Windows 安装版首次启动分为真实的两步：

1. **连接选择页（必选）：**选择「使用本机工作台」或「连接远程 VPS」。
2. **工作台内推荐设置向导（可跳过）：**进入工作台后自动弹出「推荐设置向导」，可点「应用推荐设置」一键生效，也可点「跳过，以后再说」直接开始对话；之后随时能在设置里再次打开，后续启动会沿用已选连接档案。

## 使用

### 跨引擎子代理派单

`bin/tailai-subagent` 保持原名，老脚本与 CI 无需改名。

```bash
./bin/tailai-subagent --list
./bin/tailai-subagent --harness codex --cwd ./repo --mode plan "审查缓存并发风险"
./bin/tailai-subagent --harness claude --cwd ./repo --mode auto "实现修复并补齐单测" \
  --allowed-paths src/cache,tests/test_cache.py --verify-cmd "pytest -q" --json
./bin/tailai-subagent --inspect <run_id>
```

### 顾问位闸门：三种真实枚举

`--advisor-gate` 传入关口枚举后走独立顾问入口，不再执行普通子代理任务；简报用位置参数或标准输入传递，不是 `--advisor-gate` 的值。

```bash
# 视觉定调
./bin/tailai-subagent --harness agy --cwd ./repo --mode plan \
  --advisor-gate visual_or_tone "在两版仪表盘视觉中选出更克制的一版" \
  --advisor-reason "视觉方向需要旗舰判断" --json

# 重大方案分叉
./bin/tailai-subagent --harness agy --cwd ./repo --mode plan \
  --advisor-gate major_plan_fork "保留两套缓存后端，还是收敛为一套？" --json

# 返工仲裁
./bin/tailai-subagent --harness agy --cwd ./repo --mode plan \
  --advisor-gate rework_arbitration "两轮返工卡住，判断这份补丁是否继续" --json

# 仅预检，不消耗顾问名额
./bin/tailai-subagent --harness agy --cwd ./repo --mode plan \
  --advisor-gate major_plan_fork "检查这次方案分叉" --advisor-dry-run --json

# 留痕破格
./bin/tailai-subagent --harness agy --cwd ./repo --mode plan \
  --advisor-gate rework_arbitration "生产故障需要立即裁决" \
  --advisor-override --advisor-reason "故障负责人已批准" --json
```

### `/relay`、`/monitor` 与 `/remind`

```text
/relay     配置单上游或多上游交接，可自动新建空白下游会话，并清洗继承模型
/monitor   打开只读监工副屏，也可直接访问 /monitor
/remind    配置单会话提醒与「跑完推我」
```

等待本身不运行模型轮次。接力等待状态可跨快照刷新与详情缓存重载保留，上游开始新轮次时会清理旧完成状态。自动交接包头上限 1200 字；可按需选择 `summary`、`diff_only` 或 `minimal` 交接模式控制上下文携带量。

### 隐私审计与蓝绿状态

```bash
python scripts/privacy_audit.py --root . \
  --forbid '你的旧账号' --forbid '你的私密域名正则' --forbid '内网网段正则'
./scripts/bluegreen_deploy.sh --status
./scripts/bluegreen_deploy.sh --rollback
```

## 从源码运行

要求 Python 3.11+；仅修改 `static/src/` 时需要 Node.js 22+ 执行 `node scripts/build_app_js.mjs` 重建前端。

```bash
git clone https://github.com/2094163043/CrewDeck.git
cd CrewDeck
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
python app.py
```

| 平台 | 一键启动 |
| :--- | :--- |
| Windows | 双击 `start.bat` |
| macOS | 双击 `start.command` |
| Linux / WSL | `./start.sh` |

启动后打开 `http://127.0.0.1:18880`。需要 7×24 跨端工作台时，可部署在常在线 Linux 主机上，通过 Tailscale Serve 或 HTTPS 反向代理开放，并设置 `HUB_ACCESS_MODE=password`。详见[部署说明](docs/GUIDE_zh_CN.md#两种打开方式--一套工作台)。

## 能力与验证边界

| 能力 | 已实现 | 依赖环境 |
| :--- | :--- | :--- |
| 原生 CLI 直驱 | 发现并启动 `PATH` 上的 CLI，`--list` 查看驱动 | 官方 CLI 须已安装并登录 |
| ACP 目录与运行时 | 47 项官方快照、在线同步、36 项 `ext:*` ACP 扩展、权限审批、会话续聊、架构检测 | 扩展 CLI 仍需手动安装并自行登录；同步失败保留上次可用目录 |
| Kimi Code 2.10.0 | 常驻 ACP 连接池、256K 上下文、双配置目录、中国站 / 国际站 OAuth 配额快照、`KIMI_MODEL_*` API Key 模式 | 需有效 Kimi 凭据与网络；服务商配额页面仍为最终依据 |
| 配额治理 | 本机用量账本、可获取的配额卡、预测、显式选号与锁号、API 渠道费用限额 | 服务商配额与账单页面为准，不含跨渠道自动派单 |
| 写锁与验证 | 限定范围写锁、锁排队、`--verify-cmd`、同侧盲审 | 测试退出码不能证明语义正确 |
| 顾问位闸门 | 三种枚举、≤ 3KB 纯文本、5 小时 / 3 次熔断、预检与留痕破格 | 底层 CLI 与账号须可用 |
| `/relay` | 零词元等待、多路汇合、空白目标创建、安全 AGY 模型兜底、1200 字交接包头、快照与缓存保活、上游重跑状态复位 | 接力状态属于单个 Hub 数据存储，不是分布式队列 |
| `/monitor` | 明暗双主题只读监工、已登录多账号配额全池汇总、禁缓存快照接口，拦截监工来源写请求 | Hub 可达且视图权限合适 |
| Agent OS | 空间、卡片、记忆护栏、审批、事件连接器、脱敏连接器密钥 | IMAP、Webhook、网页盯守、Chromium 与外部服务需分别配置 |
| 原生客户端 | 六端源码与 CI 发布任务 | iOS / 鸿蒙可选构建可能跳过，原生 CLI 仍需兼容宿主机 |
| 蓝绿发布 | 切槽、在跑任务排空、状态与回滚指引 | 需 systemd，首次引导需维护窗口 |

## 文档

- [完整使用文档](docs/GUIDE_zh_CN.md) · [English Guide](docs/GUIDE.md)
- [Agent 启动协议](docs/AGENT_START.md) · [访谈清单](docs/WORKFLOW_INTERVIEW.md)
- [更新日志](CHANGELOG.md) · [参与贡献](CONTRIBUTING.md) · [安全政策](SECURITY.md)
- [客户端源码与构建说明](clients/README.txt) · [代码签名政策](docs/code-signing-policy.md)

## 支持与许可证

问题反馈与功能建议请提交至 [GitHub Issues](https://github.com/2094163043/CrewDeck/issues)。CrewDeck 以 [MIT 协议](LICENSE)开源。
