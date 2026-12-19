# CrewDeck 完整使用与架构文档

[← 返回中文主页](../README_zh_CN.md) · [English Documentation](GUIDE.md)

---

## 支持的原生 AI CLI 与接入方式

CrewDeck 不重写模型协议，也不把官方 CLI 的能力裁剪成一组聊天接口。工作台发现本机 CLI 后，直接启动对应的官方原生进程；你在终端里登录的账号、订阅配额、工具链、MCP、Skills、插件和斜杠命令继续由该 CLI 自己管理。命令行子代理也走同一条原生驱动链路。想让 AI Agent 替你自动完成三体分工配置，请把 [Agent 启动协议](AGENT_START.md) 丢给它。CrewDeck v1.4.0 新增 local / vps 双运行形态（`HUB_RUNTIME_PROFILE`）、Default / Linear / Paper 三套视觉主题与强调色、托管自动（`managed_auto`）权限门控、AGY Google Workspace Team 配额与 Dots 90% 额度自动熔断、本机首启引导 / Cmd+K / 预览批注 / 局域网扫码接力、VPS Playwright 实时观察窗、多标签侧边隐藏终端、200 MiB 视频附件与账号每日自动拉取新模型；同时保留 Qoder、WorkBuddy 中国站 / 国际站、单账号并发均衡、通用账号 API Key 生命周期、429 冷却、本机按需单文件取件、IM 多实例与 Agent OS 等能力。

### 系统运行条件

| 档位 | CPU | 内存（运存 RAM） | 硬盘 | Swap | 建议负载 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| 轻量单人 / 最低可运行 | 1–2 核 | 最低 2 GB，推荐 3–4 GB | 30 GB SSD | 2 GB | 1 个 CLI 或 API；不开本地标题模型与 Playwright |
| 推荐日常多引擎 | 4 核 | 8 GB | 60–80 GB SSD | 4–8 GB | 2–4 路并行；可选 1 个轻量本地标题模型 |
| 高并发 / 浏览器验收 + 本地模型 | 8–16 核 | 16–32 GB | 150–250 GB NVMe/SSD | 8–16 GB | 4–8 路子代理、Chromium / Playwright、双本地标题模型 |

无需 GPU 或外置数据库，内置 SQLite。内存主要被 Hub、并发 Node/CLI/MCP、可选 Chromium / 本地标题模型与 VPS Playwright 观察窗占用；硬盘主要被仓库、`node_modules`、CLI、模型权重、SQLite/WAL 与附件缓存占用。源码安装要求 Python 3.11+，强烈建议 Git；只有重建前端时才需要 Node.js 22+。桌面安装包内嵌后端引擎，不要求预装 Python。

### 支持的 CLI 清单

| 驱动 ID | 原生 CLI | 检测命令 | 接入与凭证复用 |
| :--- | :--- | :--- | :--- |
| `claude` | Claude Code | `command -v claude && claude --version` | 复用终端登录状态；未登录时可在工作台内置 PTY 终端运行官方登录流程 |
| `codex` | OpenAI Codex | `command -v codex && codex --version` | 复用终端 OAuth / API Key 登录状态；支持同引擎多账号与手动锁号 |
| `agy` | Google Antigravity / Gemini | `command -v agy && agy --version` | 复用 AGY 原生登录状态，可通过内置 PTY 完成扫码或 OAuth |
| `dsh` | DeepSeek Harness | `command -v dsh && dsh --version` | 读取 `~/.dsh/.credentials.yaml`；可用 `./bin/dsh-auth` 配置 Key |
| `droid` | Factory Droid | `command -v droid && droid --version` | 复用 Droid 终端登录状态；未登录时从工作台唤起原生登录 |
| `pi` | Pi Coding Agent | `command -v pi && pi --version` | 复用 Pi 原生配置、技能与插件；可在插件中心统一管理 |
| `kimi` | Kimi Code | `command -v kimi && kimi --version` | 复用 Kimi CLI 登录状态与订阅配额 |
| `glm` | GLM Coding | `command -v glm && glm --version` | 复用 GLM Coding 登录状态与 Coding Plan 配额 |
| `workbuddy` | WorkBuddy 中国站 | `command -v workbuddy && workbuddy --version` | 复用中国站原生账号；显式选号、锁号与单账号并发上限生效 |
| `workbuddy_intl` | WorkBuddy 国际站 | `command -v workbuddy && workbuddy --version` | 共享原生账号存储，按站点感知路由国际站账号 |
| `qoder` | Qoder | `command -v qoder && qoder --version` | 复用 Qoder 原生 CLI 登录与工具链 |
| `muse` | Meta Muse | `command -v muse && muse --version` | 复用 Muse 原生登录与配置 |
| `openclaw` | OpenClaw | `command -v openclaw && openclaw --version` | 复用 OpenClaw 原生智能体配置与工具链 |
| 自定义渠道 | OpenAI / Responses / Anthropic API | 在工作台「设置 → 模型与账号」添加 | 不依赖原生 CLI；填写 Base URL、协议类型、模型与 API Key，适合自建网关或纯 API 账户 |

检测命令只用于确认可执行文件已进入 `PATH`。工作台还会识别版本、登录状态和账号目录；在终端或自动化环境里，可用下面的命令直接查看 Harness 当前能调度哪些原生引擎：

```bash
./bin/crewdeck-subagent --list
# 兼容别名：./bin/tailai-subagent --list
```

### 官方 ACP Registry 1.0.0 与通用 ACP 运行时

CrewDeck 内置 **47 项 Apache-2.0 官方 ACP Registry 精简快照**。核心引擎映射回已有驱动，旧版重复 ID 被过滤，其余 **36 项去重 ACP 扩展**以 `ext:<id>` 引擎接入。内置快照保证离线也能发现目录；在线刷新只更新官方目录元数据，不替换原生核心驱动。

| 目录字段 | 含义 |
| :--- | :--- |
| 官方 ACP | 条目来自官方 Registry，通过 ACP 接入，而非通用 Headless 包装 |
| 最新 / 本机版本 | 官方目录版本与本机探测版本并列显示 |
| 宿主架构 / ARM64 | 显示 `linux-aarch64` 等归一化目标；缺少对应二进制时明确提示不兼容 |
| 终端手动安装 | 可复制的 npm/uvx 命令或官方下载指引，CrewDeck 不会代自动安装 |
| 快照 / 同步时间 | 区分内置快照与上次在线缓存；同步时间统一显示为 UTC+8 |

**启用扩展与回退：**

1. 打开「设置 → 扩展与自动化 → CLI / ACP 自动发现」。
2. 点「同步官方 ACP 目录」，工作台调用 `POST /api/cli-discovery/sync-registry`；失败时保留上次缓存或内置快照。
3. 搜索或筛选「官方 ACP」，核对宿主架构与 ARM64 徽标，把手动安装命令复制到自己的终端执行。
4. 安装并按该 CLI 官方流程登录 / 授权后，点「重新扫描」并启用条目；它会以 `ext:<id>` 出现在选模与调度列表。
5. 先跑一个 **plan 只读**小任务，再在一次性工作区跑 **auto 读写**任务；追加一轮对话验证上下文续聊，并在工具时间线检查权限决策。
6. 需要回退时停用扩展，重新选择内置驱动即可。停用不会卸载 CLI，也不会删除其凭据。

通用 ACP 客户端覆盖正文、思考、计划、工具调用与用量流式事件。**plan** 只放行明确只读的工具，未知或写入 / 执行请求一律拒绝；**auto** 允许限定范围的读写操作。会话优先 load/resume，失败时安全新建会话；正常结束或取消后都会回收进程。目录在桌面明暗、iPad 与手机四端逐项验证，目录行、按钮、安装提示和同步时间均不横向裁切。

### Kimi Code CLI 2.10.0 常驻 ACP

Kimi Code CLI **2.10.0** 默认通过 `kimi acp` 驱动。常驻适配器复用连接，并按账号、模型、代理与 CLI 主目录隔离；编程模型上下文为 **256K（262,144 Token）**。CrewDeck 优先读取新版 `.kimi-code`，并兼容旧版 `.kimi` 目录。

**安装与版本验活：**

```bash
npm install -g @moonshot-ai/kimi-code@2.10.0
kimi --version                    # 预期输出 2.10.0
```

**二选一配置授权：**

- **OAuth（订阅配额推荐）**：运行 `kimi login`，按终端提示选择 **kimi.com 中国站**或 **kimi.ai 国际站**。CrewDeck 复用原生登录凭据，并可展示 **5h / 7d 配额快照**；服务商页面仍为最终依据。
- **原生 API Key**：在工作台「配置 Kimi 授权」中保存，或通过安全的进程环境注入以下变量。占位值只在本地替换，严禁把真实 Key 提交到仓库、文档或日志。

```bash
export KIMI_MODEL_API_KEY='YOUR_KIMI_CODING_KEY'
export KIMI_MODEL_BASE_URL='https://api.kimi.com/coding/v1'      # 中国站
export KIMI_MODEL_NAME='kimi-for-coding'
# 国际站使用 https://api.kimi.ai/coding/v1
```

**常驻 ACP 验活：**

1. 在 CLI 发现或「设置 → 模型与账号」确认 `kimi` 已安装且已授权。
2. 在一次性工作区发 **plan 只读**请求，只让 Kimi 检查文件；不得修改文件或执行写入命令，写入 / 执行审批会被拒绝。
3. 发 **auto 读写**请求，只做一个明确允许的小改动；工具调用应出现在时间线，改动不得越过指定工作区。
4. 追加一轮引用上轮回答，验证会话连续性；若 resume/load 不可用或已失效，适配器会安全新建会话。
5. 刷新用量页，核对可获取的 **5h / 7d** 窗口。配额仅作信息展示，不会自动派单或轮换账号。

原生斜杠命令与仅压缩请求会按设计走 Kimi 一次性 CLI 通道，因为常驻 ACP 适配器不处理这两类流程；普通对话、plan/auto 权限、思考、用量与多轮续聊仍走 ACP。

**凭证与多账号规则：**

- 已登录 CLI 直接复用终端凭据，不需要把 Key 再交给网页。
- 未登录时，点选模浮层里的「去授权」，在内置 PTY 原生终端中扫码、OAuth 或配置 Key；纯 SSH 环境可用 `./bin/dsh-auth`。
- 在「设置 → 模型与账号」中添加同引擎账号，为每个账号单独完成原生登录或绑定 API 渠道。
- 同渠道账号采用显式选择与锁定边界；需要固定账单或隔离测试时锁定账号，不被自动切换覆盖。
- 积分制渠道的消耗优先级由渠道自身规则决定；需要稳定账单时显式选号并锁定。

### 配额、费用与账号边界

本机账本记录 Token、缓存命中、TTFT / TPS、上下文占用、可获取的配额窗口与等效费用。配额看板与预测用于规划，**不会自动派单**；同渠道内显式锁号仍然优先，并发槽位在可用账号间均衡分配，429 冷却账号会被暂时跳过。自定义 API 渠道可设置每日 / 累计费用限额，达到配置限额后停止请求；配置限额却无法安全计费的请求也会被阻止。各服务商的配额与账单页面仍是最终依据；CrewDeck 不承诺跨渠道故障转移，也不把预测当成账单保证。

## v1.4.0 运行形态、账号、本机文件与 IM 控制

### Local 与 VPS 双运行形态（`HUB_RUNTIME_PROFILE`）

CrewDeck v1.4.0 通过环境变量 `HUB_RUNTIME_PROFILE` 显式区分 `local` 与 `vps` 两种运行形态。桌面安装包（Windows / macOS / Linux）与桌面外壳默认启用 `local`，展示本机文件选择、预览批注等本地能力并隐藏服务器专属选项；云服务器与容器默认按 `vps` 处理，保留出口节点、PC Bridge 与管理员面板。显式设置 `local` 或 `vps` 时以环境变量为准，未知值按 `vps` 保守处理。

### 三套视觉主题与强调色

「设置 → 外观」提供三套视觉预设：Default（默认）、Linear（冷静极客）与 Paper（温润纸张），并支持自定义强调色。预设只调整视觉层级、底色与氛围，不改变内容布局；选择会持久化并同步到已登录端。

### 托管自动（`managed_auto`）权限门控

底栏权限档新增「托管自动（`managed_auto`）」：常规读写操作自动放行，删改越界、高危命令与敏感动作会弹出审批卡，由用户确认或拒绝后继续；审批不可用或评估异常时按 Fail-Closed 挂起等待审批。需要严格只读的红线任务仍使用「只读规划」或人工审批。

### AGY Google Workspace Team 配额与 Dots 90% 额度自动熔断

AGY 配额探测可识别 Google Workspace Team Standard / Team Premium、Gemini for Business 等企业套餐，并展示 Teams Quota / Workspace AI Credits 窗口（以账号实际套餐为准）。Dots 常驻任务默认启用 90% 额度保护阈值：账号额度使用率达到阈值时跳过本轮派发并记录跳过原因，阈值可逐任务配置（1–100，留空或 0 关闭），不影响正常调度节奏。

### 首启引导、快捷面板、预览批注与局域网扫码接力

本机 `local` 模式首次启动提供「3 步开干引导」：选择工作区、扫描本机 CLI、设置默认权限档（默认推荐 `managed_auto`），可跳过并在之后重新打开。`Cmd/Ctrl+K` 命令面板聚合 `/split`、`/diff`、Worktree、`AGENTS.md`、插件中心与文件实时预览；Git Diff 与子代理详情支持行内批注并加入引用或立即返工。设置页新增「手机扫码接力（局域网 / Tailscale）」：生成一次性高熵配对二维码，手机与主机同局域网或同 Tailnet 时扫码即可复用现有 PWA 与鉴权 Cookie；令牌仅保存 SHA-256 哈希、默认 5 分钟有效且一次消费。

### VPS Playwright 实时观察窗与多标签侧边隐藏终端

VPS 工作台右侧 Dock 提供「观察窗」页签，展示 Playwright 驱动的实时浏览器快照，快照按会话落盘并通过 WebSocket 推送轻量更新；观察窗为只读副屏，不提供写控制，小内存机器默认不启用。终端面板支持多标签，并可隐藏到右侧边继续在后台运行，按需恢复且不中断进程。

### 200 MiB 视频附件与账号每日自动拉取新模型

消息附件支持视频，单条消息附件合计上限提升至 **200 MiB**，超限返回 413；附件缓存与清理按配额执行。账号每日首次使用会自动拉取该账号可用新模型列表（默认开启，可在设置中关闭），拉取记录按账号保存，避免重复探测。

### 单账号并发与 429 冷却

每个账号可配置并发上限。跨进程文件锁租约统计活跃任务，超限请求只排队、不运行模型轮次；所属进程退出后锁自动释放。显式锁号与出口容量仍然优先。瞬时 429 / 频率限制会进入短暂的可见冷却，选号时跳过该账号，冷却到期后恢复，而不是反复冲击同一账号。这是同渠道调度，不承诺跨渠道故障转移。

### 通用账号 API Key 生命周期

支持的引擎统一提供账号级 Key 的设置、查看、脱敏与清除。回包只包含脱敏状态；新接口拒绝旧版清除哨兵，必须走显式清除操作，空值或非法格式不会被当成有效 Key。真实 Key 只保存在 CLI 凭据库或安全进程环境中，不得写入文档或日志。

### 本机按需单文件取件

桌面安装包内嵌 PC 伴随代理与文件取件插件。远程工作台需要已同步工作区中的文件时，代理可以分块读取单个白名单文件，不必同步整个磁盘。工作区白名单、路径逃逸检查、符号链接 / 重解析点拒绝、敏感文件阻断与大小限制继续生效；该能力不提供任意 Shell 执行或全盘遍历。

### IM 多实例与提问直达

微信、飞书、Telegram 支持多实例，每个实例独立配对、默认路由、白名单与运行状态，并共享持久化数据。主线程与子代理提问可渲染到来源聊天，直接回答后等待中的任务继续运行。

### 轻量 SWR 用量账本

用量读取采用 Stale-While-Revalidate（过期数据先返回、后台刷新），失败轮次不计入已完成轮次汇总。SQLite `data_version` 变化时，`/ws/events` 会刷新，分析页与实时状态无需整页重载。

## 完整使用说明（5 分钟上手）

### 步骤 1：安装与启动

**推荐：直接安装桌面版**

从 GitHub Releases 下载 Windows `.exe`、macOS `.dmg` 或 Linux `.AppImage` / `.deb` 安装包；手机接力可另下 Android `.apk`。桌面安装包已内嵌独立后端引擎并自动启用 `HUB_RUNTIME_PROFILE=local`，无需预装 Python 或配置 Tailscale；首次启动可一键选择「本机工作台」或连接远程 VPS，之后启动自动进入已选工作台。

**源码运行：跨平台一键启动（自动配置虚拟环境并打开浏览器）**

- Windows：双击仓库根目录的 `start.bat`（或命令行运行 `start.bat`）。
- macOS：双击 `start.command`（或终端运行 `./start.command`）。
- Linux / WSL：终端运行 `./start.sh`。

启动脚本会自动创建或更新 `.venv`、安装依赖并打开 `http://127.0.0.1:18880`。

**高级用户：手动配置虚拟环境**

要求 Python 3.11+。原生 CLI 按需安装至少一个；暂时不装 CLI 也可以先启动工作台，再配置自定义 API 渠道。

```bash
git clone https://github.com/2094163043/CrewDeck.git
cd CrewDeck

python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt

# 如果修改了 static/src/ 前端源码，先重新构建静态包
# node scripts/build_app_js.mjs

python app.py
```

浏览器打开 <http://127.0.0.1:18880>。首次进入是空工作台：新建工作区、选引擎、输入任务即可。Windows PowerShell 下激活虚拟环境用 `.venv\Scripts\Activate.ps1`。

### 步骤 2：推荐设置（可选，效果更好）

**首次使用必选：**先选择本机工作台或远程服务器，并确保至少登录 1 个 CLI 引擎，或配置 1 个自定义 API 渠道。其余推荐项均可自由选择：可在向导里一键应用，也可先跳过，之后在设置页重新打开。

| 推荐项 | 实用配置 |
| :--- | :--- |
| **对话标题** | AGY / Kimi 原生 CLI 标题自动优先同步，零额外模型开销。Codex / Claude / Pi / Droid 等引擎可在「设置 → 对话标题」选择 `gemini-2.5-flash`、`gpt-5.4-nano` 或本机离线小模型等轻量模型；避免使用高思考重模型导致 **25 秒超时**。Codex 支持自动回写标题，保持原生 CLI 与工作台两边一致。 |
| **默认主模型与子代理分工** | 在设置页固定常用默认引擎与子代理，不必每个任务都重新选择。 |
| **工作区规则与完成提醒** | 在 `AGENTS.local.md` 维护项目专属规则；长任务需要离开电脑时，开启「设置 → 通知 → 系统桌面通知」。 |
| **网络代理出口** | 按需配置代理；直连已经可用时保持原样即可。 |

### 本机首启引导与桌面版首次启动

Windows 安装版首次启动是真实的两步流程：

1. **连接选择页（必选）：**选择「使用本机工作台」或「连接远程 VPS」。
2. **推荐设置向导（可跳过）：**进入工作台后自动弹出「推荐设置向导」，可点「应用推荐设置」一键生效，也可点「跳过，以后再说」直接开始对话；之后可随时在设置里再次打开。后续启动会沿用已选连接档案。

本机 `local` 模式首次进入还会显示「3 步开干引导」：选择工作区目录 → 扫描并确认本机 CLI 状态 → 设置默认权限档（推荐「托管自动（`managed_auto`）」）；同样可跳过并在之后重新打开。

### 步骤 3：接入与管理你的 AI CLI

在终端安装并登录任意一个受支持 CLI，例如 Claude Code、Codex 或 `dsh`：

```bash
# 示例：先确认 CLI 已安装，再按官方方式登录
command -v claude
claude
```

回到工作台，点击底栏模型选择器。已检测到的 CLI 会出现在选模浮层里，模型列表与登录状态来自该 CLI 自身。

**未登录或需要在服务器里授权：**

1. 在选模浮层点击「去授权」。
2. 工作台打开内置 PTY 原生终端，在里面执行官方扫码、OAuth 或 Key 配置命令。
3. 登录完成后关闭终端，重新打开选模浮层即可看到账号与模型。

**纯 SSH 环境配置 DeepSeek Harness：**

```bash
cd CrewDeck
./bin/dsh-auth                 # 交互式输入或更新 DEEPSEEK_API_KEY
./bin/dsh-auth --status        # 查看是否已配置，不明文显示完整 Key
```

凭据写入 `~/.dsh/.credentials.yaml`，文件权限为 `0600`。

**添加同引擎多账号：**

1. 打开「设置 → 模型与账号」，选择引擎。
2. 点「添加账号」，填写备注，例如「工作账号」或「测试账号」。
3. 在新增账号的原生目录中完成登录，或选择 API Key / 网关接入并填写对应渠道。
4. 需要固定账号时点「锁定」；切换账号时显式选择目标账号。

### 步骤 4：工作台日常用法

**选择工作目录。** 点击工作区选择器后，可以逐层进入子目录、新建子目录；桌面客户端也可以唤起操作系统原生目录选择框。Hub 只把最终选定的目录作为 CLI 工作目录，不会把整个文件系统默认开放给模型。

**底栏单浮层切换运行参数。** 模型、思考深度和执行模式放在同一个浮层里：

| 模式 | 行为 | 适用场景 |
| :--- | :--- | :--- |
| `读写执行` | 主 CLI 直接修改文件、运行命令 | 明确的修复、重构与自动化任务 |
| `只读规划` | 强制只读巡检出方案，确认后一键批准执行 | 先看改动范围、风险评估与实施步骤 |
| `主审子做` | 主模型只读拆解与核验，执行委派给子代理 | 多文件、跨引擎、需要独立验收的复杂改动 |
| `托管自动`（`managed_auto`） | 常规读写自动放行，删改越界与高危命令弹审批卡 | 希望少打断、同时保留高危动作审批的日常任务 |

「主审子做」会给子代理加 `--allowed-paths` 文件级写锁。多个子代理修改重叠路径时按锁排队，等锁期间暂停运行且不消耗 Token；主模型最后检查净 Diff 与测试结果，不打「自述通过」的分。

**输入框快捷操作：**

| 操作 | 效果 |
| :--- | :--- |
| `/` | 直连官方 CLI 的实时上游斜杠命令与技能，例如 `/compact` 原生压缩 |
| `@` | 检索并引用工作区文件 |
| `@sub:codex`、`@sub:claude` | 在当前工作区指派指定引擎的子代理 |
| 运行中按 `Enter` | 在同一条运行中追加指示，引导当前任务，不新开一轮 |
| 运行中按 `Tab` | 把消息放入发送队列，当前步骤结束后发送 |
| `Ctrl+K` / `⌘K` | 打开工作台全局命令面板 |

全局命令面板里可以打开 Git Diff 行内批注、Worktree 隔离分支、`AGENTS.md` 规则维护、`/split` 多对话并排看板，以及 AGY / Codex / Pi 原生插件中心。选中改动行即可写批注，批注可以加入下一轮引用，也可以直接打回给子代理返工。

### 步骤 5：命令行工具用法

以下命令都在仓库根目录执行，可直接用于终端、SSH 或自动化脚本。

#### `./bin/crewdeck-subagent`：跨引擎派单

当前入口为 `crewdeck-subagent`，`tailai-subagent` 保留为兼容别名。

```bash
# 查看本机可用 CLI、账号与默认模型
./bin/crewdeck-subagent --list

# 只读规划：让 Codex 先审查方案，不修改文件
./bin/crewdeck-subagent --harness codex --cwd ./repo --mode plan \
  "审查 src/cache 的并发与过期策略，列出实施风险"

# 读写派单：让 Claude 按方案改代码、补测试并运行验证
./bin/crewdeck-subagent --harness claude --cwd ./repo --mode auto \
  "实现已确认的缓存修复，补单测并跑通" \
  --allowed-paths src/cache,tests/test_cache.py --verify-cmd "pytest -q" --json

# 审查指定 run 的净 Diff；run_id 来自上一条 JSON 输出的 run_id 字段
./bin/crewdeck-subagent --inspect <run_id>

# 在原会话上打回续跑，保留已有上下文
./bin/crewdeck-subagent --resume <run_id> --mode auto \
  "审查指出缺少过期边界测试，请补齐并重新验证"

# 把任务从标准输入交给子代理，便于脚本组合
printf '%s\n' "总结当前目录的模块边界" | \
  ./bin/crewdeck-subagent --harness codex --cwd ./repo --mode plan --json
```

常用参数：

- `--harness`：原生引擎，如 `claude`、`codex`、`agy`、`dsh`、`pi`、`qoder`、`workbuddy`、`workbuddy_intl`。
- `--cwd`：子代理工作目录。
- `--mode auto|plan`：读写执行或只读规划；工作台内部还可使用 `delegate` 主审模式。
- `--allowed-paths`：逗号分隔的相对路径或文件，限定写入范围并参与并发锁。
- `--verify-cmd`：客观验收 Shell 命令，跑完并确认工作区恢复干净才算通过。
- `--advisor-gate`：独立顾问入口，只接受 `visual_or_tone` / `major_plan_fork` / `rework_arbitration`；简报用位置参数或标准输入传入。纯文本 ≤ 3KB、零工具，5 小时滚动窗口最多 3 次。
- `--advisor-dry-run`：仅预检与组装提示词，不消耗顾问名额、不落账本。
- `--advisor-override`：越过顾问预算 / 熔断的破格开关，必须用 `--advisor-reason` 说明原因并留痕。
- `--model` / `--effort`：指定模型与思考深度。
- `--json`：输出包含 `run_id`、变更摘要、Diff 摘要和自述的结构化结果。
- `--inspect <run_id>`：查看该次运行的净 Diff；可加 `--file <path>` 只看单个文件。
- `--resume <run_id>`：回到原运行会话继续整改。

#### `./bin/crewdeck-cli-monitor`：步级运行监控

`tailai-cli-monitor` 保留为兼容别名。

```bash
# 列出最近会话，附上下文窗口、缓存命中与异常数
./bin/crewdeck-cli-monitor --list --limit 15

# 按工作台 thread_id 查看逐步 Token、TTFT、TPS 与工具调用
./bin/crewdeck-cli-monitor --thread <thread_id>

# 按原生引擎会话 ID 查看诊断
./bin/crewdeck-cli-monitor --engine codex --session <native_session_id>

# 只输出 JSON，方便监控脚本采集
./bin/crewdeck-cli-monitor --thread <thread_id> --json

# 切到同引擎下一个可用备用账号
./bin/crewdeck-cli-monitor --switch-next workbuddy
```

#### `./bin/dsh-auth`：终端配置 DeepSeek CLI

```bash
./bin/dsh-auth            # 输入 / 更新 / 清除 DeepSeek API Key
./bin/dsh-auth --status   # 只查看配置状态与凭据文件位置
```

#### 单实例 systemd 与 Docker 部署（VPS）

```bash
# 首次初始化虚拟环境与依赖
./start.sh

# 单实例 systemd：使用 deploy/systemd/ 模板，显式设置运行形态与监听地址
# HUB_RUNTIME_PROFILE=vps
# HUB_HTTP_HOST=127.0.0.1
# HUB_HTTP_PORT=18880
sudo systemctl enable --now crewdeck-hub
sudo systemctl status crewdeck-hub

# Docker Compose（隔离环境或纯 API 渠道）
docker compose up -d
docker compose logs -f crewdeck-hub

# 升级流程：备份数据与源码，替换新版本后重启单实例服务
sudo systemctl restart crewdeck-hub
curl -fsS http://127.0.0.1:18880/api/health
```

单实例服务只监听回环 `127.0.0.1:18880`，由 Caddy 或 Tailscale Serve 对外提供 HTTPS 入口；发布前先备份 `data/` 与源码，并确认新版本通过语法检查和健康检查。

## 两种打开方式 · 一套工作台

同一份代码，两种部署方式：在自己的电脑上当日常工具，或者放到常在线的主机上当远程中枢。数据格式、界面、客户端一致，随时可以搬家。

| | **打开方式 A：个人电脑本机** | **打开方式 B：VPS / 实验室主机** |
| :--- | :--- | :--- |
| **一句话定位** | 原生 AI CLI 的统一图形工作台 | 7×24 跨端远程 AI 中枢 |
| **前置条件** | 无需 VPS、域名、Tailscale；内存最低 2 GB，推荐 3–4 GB | 一台常在线主机；日常多引擎推荐 4 核 / 8 GB，可选域名 |
| **启动方式** | 桌面安装包自动 `HUB_RUNTIME_PROFILE=local`，或 `python app.py` 打开 `127.0.0.1:18880` | 单实例 systemd 或 Docker，`HUB_RUNTIME_PROFILE=vps`，监听 `127.0.0.1:18880` |
| **访问入口** | 本机浏览器 | Tailscale 内网免登 / 公网密码，双模鉴权 |
| **升级体验** | 应用内更新或重启进程 | 备份 `data/` 与源码后替换版本并重启单实例服务 |
| **跨端能力** | 本机浏览器 | 手机 PWA + 六端原生客户端 + IM 双向遥控 |
| **网络出口** | 本机直连或自定义代理 | Fail-Closed 多出口路由，按引擎 / 会话分流 |
| **适合谁** | 想把 Claude Code、Codex、AGY 等 CLI 收进一个图形界面的人 | 想让长任务在关机后继续跑、随时用手机接手的人 |

> 从 A 迁到 B 不需要重装：把 `data/` 目录和 `deploy/systemd/` 中的相关单元带过去，入口端口保持 `18880` 不变即可。客户端地址统一填 `http://127.0.0.1:18880` 或你的服务器入口，例如 `https://hub.example.com`。

### VPS 3 步自建跨端网页版

#### 第 1 步：在 Linux 主机拉起服务（监听 `127.0.0.1:18880`）

- **方式 A（推荐，直接调用宿主机 `claude` / `codex` / `agy` 等原生 CLI）**：

```bash
git clone https://github.com/2094163043/CrewDeck.git
cd CrewDeck
./start.sh
```

长期常驻可配合 `deploy/systemd/` 单实例单元常驻。服务显式设置 `HUB_RUNTIME_PROFILE=vps`、`HUB_HTTP_HOST=127.0.0.1`、`HUB_HTTP_PORT=18880`；升级时备份 `data/` 与源码，替换版本后执行 `sudo systemctl restart crewdeck-hub` 并复查 `/api/health`。

- **方式 B（Docker 一键启动，适合隔离环境与 API 渠道）**：

```bash
git clone https://github.com/2094163043/CrewDeck.git
cd CrewDeck
docker compose up -d
cat data/initial_admin_password.txt   # 一次性初始密码，首次登录后自动销毁
```

#### 第 2 步：套上 HTTPS 网页入口（二选一）

- **免买域名私有 HTTPS（Tailscale Serve，最省心）**：

```bash
tailscale serve --bg http://127.0.0.1:18880
```

执行后会输出你的专属 `https://<机器名>.<尾域>.ts.net` 地址；名下电脑、iPad、手机开着 Tailscale 打开即可免密使用。（若采用 Docker 方式并改用 `HUB_ACCESS_MODE=private`，按 `docker-compose.yml` 注释打开 `HUB_TRUST_PROXY_IPS` 与 `HUB_ALLOWED_CIDRS`。）

- **绑定自有域名公网登录（Caddy + 密码模式）**：

设置 `HUB_ACCESS_MODE=password`，将 [`deploy/Caddyfile.example`](../deploy/Caddyfile.example) 中的 `hub.example.com` 改为你的域名并重载 Caddy，即可自动签发 HTTPS 证书并支持流式对话与 WebSocket。

#### 第 3 步：全设备打开使用

- **电脑浏览器**：用 Edge 或 Chrome 打开网址，点地址栏「安装应用」即成独立桌面窗口，零系统拦截。
- **iPhone / iPad / 鸿蒙**：用自带浏览器打开网址并「添加到主屏幕 / 桌面」，即享全屏独立图标。
- **原生客户端**：下载桌面端或 Android APK，在连接页填入该网址即可多端同步。

## 六端原生客户端、M4 图标与 Release 回滚

CrewDeck v1.4.0 提供 Windows、macOS、Linux、Android、iOS、HarmonyOS 六端原生客户端与 Web/PWA。桌面端内嵌后端（自动 `HUB_RUNTIME_PROFILE=local`）与 PC 本机取件插件，移动端共用连接页；官方产物统一发布在 [GitHub Releases](https://github.com/2094163043/CrewDeck/releases/latest)。

- **M4 图标**：`clients/scripts/build_icons.py` 从统一矢量母版生成全端尺寸，修改后运行 `python3 clients/scripts/build_icons.py`。
- **共享连接资源**：`clients/scripts/sync_connect_assets.mjs` 同步 Android / iOS / HarmonyOS，使用 `node clients/scripts/sync_connect_assets.mjs --check` 验活。
- **Release 产物**：桌面与 Android 为必需任务；iOS（`.ipa` / TestFlight）与鸿蒙（`.hap`）为可选构建，可能跳过，以实际附件为准。`SHA256SUMS.txt` 校验下载，更新签名与 `releases-manifest.json` 支持应用内更新。
- **回滚路径**：升级前保留上一版本安装包与兼容数据备份；原生客户端装回旧包并恢复数据。自建服务器部署恢复上一版本源码与备份的 `data/` 目录，然后重启单实例服务。
- **兼容标识**：从 `tail-ai-hub` 升级后继续保留 `dev.tailai.client`、Tauri 更新公钥、`window.TailAINative`、`tailai.servers.v1`；当前入口为 `bin/crewdeck-subagent`，`bin/tailai-subagent` 保留为兼容别名。

### 首次启动说明

Windows 开源构建暂未商业签名，遇到 SmartScreen 可选择「更多信息 → 仍要运行」。macOS 构建未公证，可运行 `xattr -dr com.apple.quarantine /Applications/CrewDeck.app`，或在「系统设置 → 隐私与安全性」允许打开。详见[代码签名政策](code-signing-policy.md)。

## 系统架构

<img src="images/architecture.svg" alt="CrewDeck v1.4.0 架构：多端接入、控制面、原生引擎与安全出口" width="100%" />

| 层级 | 职责 | 关键点 |
| :--- | :--- | :--- |
| **多端接入层** | 浏览器、手机 PWA、六端原生客户端、IM 机器人、命令行 Harness | 共用会话、配对与权限边界 |
| **CrewDeck 控制面** | 会话与线程、任务队列、写锁、租约与恢复、用量账本、配对与权限、CLI / ACP 目录与扩展启停 | 单实例运行；本机 `local` 或服务器 `vps` 由 `HUB_RUNTIME_PROFILE` 区分 |
| **原生 CLI 执行与安全出口层** | 启动本机官方 CLI 进程，或连接自定义 API 渠道 | CLI 自己管理 OAuth、工具链、MCP、Skills 与插件；上游出口策略 Fail-Closed |

数据流可以概括成四步：任一端发起请求 → 单实例 Hub 在 `127.0.0.1:18880` 接收并鉴权 → Hub 启动对应原生 CLI 子进程，工具调用与流式输出经 `/ws/events` 回传 → 上游请求按出口规则发出，Token 与费用写入本机账本。

```text
                      ┌──────────────────────────────┐
 Caddy / tailscale ──▶│  CrewDeck Hub  :18880        │  单实例，监听回环
                      └──────────────┬───────────────┘
                                     │
                          原生 CLI / API 渠道
                                     │
                          上游出口（可选代理）
```

单实例 Hub 只监听回环地址，Caddy 与 `tailscale serve` 永远只指向 `18880`。启动恢复只回收所属进程已退出或租约过期的僵尸任务，不会批量中断全部 `running` / `streaming` 会话；SQLite `data_version` 变化会刷新 `/ws/events`。

## 七大核心场景

下面七个场景对应工作台中的真实功能路径，并附可以直接复制的命令或配置。v1.4.0 的架构图与七张新版界面图统一展示在 [README 第 3 节](../README_zh_CN.md#architecture)，本文聚焦实际操作路径。

### 1. 多引擎 CLI 工作台：一个窗口，上下文不断线

左侧按工作区把会话分组，点开就回到上次的现场；中间是统一的对话区，思考生成时展开，正文出现后自动折叠，展开后可查看完整 Markdown 与步骤时序。工具调用按执行顺序排列，子代理分段折叠，代码块带高亮；底栏显示真实上下文占用、当前账号与出口。

原生插件中心集中管理 AGY、Codex、Pi 的插件安装、启停、校验与多账号同步，不另起一套插件运行时。终端里的官方 CLI 与工作台读取同一份原生配置。

以排查 `src/cache/order_cache.py` 的缓存击穿为例：Claude 给出定位与修复建议，两个子代理卡片并排展示执行进度，底栏显示真实上下文占用与当前出口。此时把引擎切到 AGY，历史消息、文件引用与待办会一并带过去，新引擎接着往下做，不用重述背景。

对话里引用的本机图片会渲染成缩略图卡片，点击打开灯箱查看原图：服务端按 `480 / 960 / 1600` 三档转成 WebP，读取前校验路径白名单、扩展名与文件头魔数；`/tmp` 下的临时图片在回复落库前自动快照，重启后仍能打开。

```bash
# 本机启动后，固定入口就是唯一地址
open http://127.0.0.1:18880        # macOS
xdg-open http://127.0.0.1:18880    # Linux / WSL2

# 查看当前 Harness 可调度的原生引擎
./bin/crewdeck-subagent --list
```

### 2. 「主审子做」：跨引擎并行派单，步级轨迹可审计

长任务最怕黑盒。CrewDeck 把一次复杂改动拆成「一个引擎主审、多个引擎执行」：主审负责定方案和验收，子代理各自在独立工作区里动手，每一步工具调用、每一次文件写入都留在轨迹里。

子代理详情抽屉会列出逐个工具步骤、变更文件统计与红绿统一的 Diff，谁改了什么一眼可查。执行过程按子代理分段折叠，需要时展开查看完整步骤、思考时序与写锁等待状态。

```bash
# 主审：只读规划，先出方案和风险清单
./bin/crewdeck-subagent --harness codex --cwd ./repo --mode plan \
  "审查 src/cache 的缓存击穿修复方案，列出并发与过期策略的风险点"

# 子做：限定写入范围，按审查意见落地实现
./bin/crewdeck-subagent --harness claude --cwd ./repo --mode auto \
  "按上一步的审查意见实现修复，补单测并跑通" \
  --allowed-paths src/cache,tests/test_cache.py --verify-cmd "pytest -q" --json
```

### 3. 用量账本：上下文、缓存命中率与成本全部透明

用量页按天聚合、按模型拆分，展示 7 天总览、缓存命中率、等效 API 价值与柱线趋势。具体数值以当前账号的真实账本为准。

配合 5 小时限额、周限额与重置倒计时，能提前判断今天还能不能跑完一个大任务；对话底栏显示当前会话真实占用，比如 `44.7k / 272k`，不是一个笼统的百分比。逐步耗时、TTFT（首 Token 时间）与 TPS（每秒生成 Token 数）可在运行监控中查看。

账本采用轻量 SWR（过期数据先返回、后台刷新）与 `usage_revision` 水位缓存，后台用 WAL PASSIVE 检查点摊平写入开销，接口默认走 orjson 快速编码。失败轮次不计入已完成轮次汇总；SQLite `data_version` 变化会刷新 `/ws/events`，终态用量及时更新，流式中间态不会反复触发重算。

```bash
# 账本就在本机数据目录里，随 data/ 一起备份即可
sqlite3 "$(ls data/*.db | head -n1)" ".backup 'backup/usage-$(date +%F).db'"

# 从终端查看最近会话的窗口与缓存情况
./bin/crewdeck-cli-monitor --list --limit 15
```

### 4. 多出口路由：按引擎 / 会话选线路，Fail-Closed 防裸连

不同引擎、不同项目对网络的要求不一样。出口页把选择做成显式开关：开启代理保护后，一旦选定出口不可用，请求直接失败并提示，不会悄悄回落到直连——这就是 Fail-Closed。代理保护状态、智能路由、本机直连与自定义 SOCKS5 出口都在同一个弹窗里完成切换。

```bash
# 快速追加单条上游代理，留空表示直连
export HUB_UPSTREAM_PROXY="socks5://127.0.0.1:1080"

# 多出口：按出口 ID 索引的字典，可分配给指定引擎或会话
export HUB_EXITS_JSON='{
  "socks_lab": {
    "name": "自定义 SOCKS5 出口",
    "short_name": "SOCKS5 代理",
    "mode": "socks5",
    "upstream_host": "127.0.0.1",
    "upstream_port": 1080,
    "fail_closed": true,
    "description": "按需分配给指定引擎或会话，隧道不可用时自动阻断"
  }
}'
```

设置页的改动不会悄悄丢失：底栏常驻保存按钮，切换页签、关闭弹窗或离开页面前若仍有未保存修改，会先拦截确认。

### 5. 离开电脑：在微信 / 飞书 / Telegram 里双向遥控

微信、飞书、Telegram 均支持多实例，可同时开启。每个实例独立配对，配对码一次性有效，输入 `/pair <配对码>` 即完成绑定；之后在聊天窗口里发指令，和在工作台里输入等价：新建会话、切换线程、停止任务都能做，长任务的完成提醒也会回到同一个对话。配对码只在实际设置页生成，不要写进文档或日志。

每个实例可以单独预设默认引擎、默认工作区、白名单与权限模式。主线程和子代理的交互提问会直达来源实例，直接在聊天中回答后，等待中的任务继续运行。

```text
/pair <配对码>              绑定当前聊天（一次性配对码，过期作废）
/new 修复订单缓存击穿         新建会话并直接下达任务
/threads                    列出最近会话
/use <序号>                 切到指定会话继续
/stop                       停止当前任务
```

### 6. 手机 PWA 与六端客户端：同一份会话，换个屏幕继续

手机端不是缩水版：多轮对话、子代理分段卡片、代码高亮、流式输出都在，底部输入区固定且输入框字号不小于 `16px`，iOS 聚焦时不会把页面放大。Windows、macOS 与 Linux 桌面客户端附带 PC Bridge，可以直接桥接本机工作区，远程发起、本机执行。

六端共用一套连接页：填服务器地址、起个档案名、点连接，排查提示也放在同一页，换机器不用重新学。Android APK 会记住主题色；冷启动直接进入已保存服务器的工作台。iOS 与鸿蒙客户端可从连接页直达工作台，也可按系统支持添加到主屏幕。

桌面安装包（Windows `.exe` / macOS `.dmg` / Linux `.AppImage` 与 `.deb`）已内嵌独立后端引擎，无需预装 Python 或配置 Tailscale；首次打开可在「本机工作台」与「连接远程 VPS」之间一键切换，后续自动记住偏好。Android APK、iOS 与鸿蒙客户端同样通过统一连接页接入服务器。源码运行则使用主目录的 `start.bat` / `start.command` / `./start.sh` 跨平台一键启动。

独立窗口模式（添加到桌面 / 主屏幕的 PWA 或原生客户端壳）无浏览器地址栏时，顶栏、侧栏底部与 Ctrl+K / ⌘K 命令面板均提供一键刷新最新资源入口，并自动保留输入框未发送草稿；iOS 与鸿蒙卡片支持原地展开添加桌面指引（服务端未同步 .hap 时鸿蒙卡片可回退下载兼容 APK）。桌面端与 Android 客户端内置自动更新检查，发现新版本后可直接下载并按提示安装；iOS 通过 TestFlight 更新，鸿蒙侧安装 HAP。

| 客户端 | 安装形态 | 多服务器档案 | 会话与流式输出 | PC Bridge 桥接本机 |
| :--- | :--- | :---: | :---: | :---: |
| Windows | Tauri v2 原生桌面应用（`.exe`，内嵌后端） | 支持 | 支持 | 支持 |
| macOS | Tauri v2 原生桌面应用（`.dmg`，内嵌后端） | 支持 | 支持 | 支持 |
| Linux | Tauri v2 原生桌面应用（`.AppImage` / `.deb`，内嵌后端） | 支持 | 支持 | 支持 |
| Android | 原生 App（APK） | 支持 | 支持 | 经桌面桥接 |
| iOS | TestFlight / PWA | 支持 | 支持 | 经桌面桥接 |
| HarmonyOS NEXT | 原生 App（HAP） | 支持 | 支持 | 经桌面桥接 |

```text
桌面版                     本机：双击安装包即可，无需填写地址
http://127.0.0.1:18880     源码运行：客户端与浏览器都填这个
https://hub.example.com    VPS：反代到 127.0.0.1:18880，客户端同样只填这一个
```

安装包统一发布在 GitHub Releases。客户端更新包由对应服务器下发，安装前校验版本、签名与 SHA-256；连接页和应用壳须按版本同步发布。

### 7. 多对话并排与行内批注：横向对比，就地讨论

同一个问题想看看不同引擎怎么答，不必来回切会话。点顶栏「并排」或输入 `/split`，最多六个会话会以卡片形式铺在一块看板上：每张卡片有独立的输入框、流式正文和折叠的思考块，正在跑的会话带旋转指示点。列数随屏幕自适应——宽屏三栏、iPad 两栏、手机收成顶部标签条加单栏，刷新后自动恢复上次的选择；后台只定向刷新有事件的那张卡片，收起或页面不可见时不再重绘。

代码审查也不再只能「看着 diff 想」。在 Git 改动审查弹窗和子代理执行详情里，点任意改动行就能就地写批注，汇总栏会列出全部意见，可一键「加入引用」带进下一轮提问，或直接作为「立即返工」的指令发回子代理。批注按工作区目录或执行 run 分别存放，互不串味。

```text
/split          打开或切换多对话并排看板
/diff           查看工作区 Git 改动，点行号即可写批注
```

## 工作台高频交互与新能力详解

以下功能都在工作台界面内直接使用，无需额外配置；命令行相关项单独标注。

### Git Diff 多行范围批注与本轮筛选

1. 用命令面板或 `/diff` 打开 Git 改动审查。
2. 点行号写单行批注；按住 `Shift+点击` 或拖选多行，即可圈定 `file:Lstart-Lend` 范围批注——批注自动附上代码摘录。
3. Diff 面板顶栏提供「全部未提交 / 仅看本轮改动」分段筛选：一轮子代理跑完后切到「仅看本轮改动」，只核对这轮动过的文件。
4. 汇总栏列出全部意见，可「加入引用」带进下一轮提问，或直接「立即返工」发回子代理。
5. 批注按工作区目录或执行 run 分别存放，互不串味。

### 发图前 Canvas 圈画标注

1. 在输入区粘贴或拖入图片后，点击待发图片缩略图打开标注器。
2. 提供矩形 / 箭头 / 画笔 / 序号圆标四种工具，四色切换，`Undo / Ctrl+Z` 逐步撤销。
3. 点「保存」后以标注好的新图随消息发出，原图不受影响。

### 大文本粘贴自动折附件

- 纯文本粘贴超过 32 KiB 时自动折叠为附件卡片，避免撑爆上下文与输入区。
- 需要原位插入时按住 `Shift+粘贴` 强制原样插入；附件卡片可一键展开还原回光标处。

### Prompt Stash 草稿暂存箱

- 输入区右上角的暂存图标按内容自动显隐：点击可把当前草稿（含附件）压栈暂存，最多 20 条。
- 再次打开浮层可无损交换恢复任意一条草稿，也支持单条删除与一键清空。
- 右侧预览抽屉里的「加入草稿」同样会把文件内容送进暂存箱，跨会话取用。

### 工作区文件实时预览与就地编辑

从工作区文件入口或 `Cmd/Ctrl+K` 命令面板打开任意文件，进入实时预览抽屉：查看最新内容、就地编辑并保存，改完立即生效，无需切到终端。消息正文里引用的文件胶囊点击直达同一抽屉，可实时预览、就地编辑、下载到本地或「加入草稿」送进暂存箱；目录胶囊与 `Shift/Alt+点击` 保持复制路径不变。

### 多会话暂搁（Snooze）与待办批复流

- 暂时不处理的会话右键「暂搁」，可设 1 小时后或明早 09:00 提醒；暂搁会话折叠收纳，随时可取消暂搁。
- 待办批复流：待办会话逐条处理，`Cmd/Ctrl+Enter` 发送当前回复后自动切到下一条待办会话，一口气清完所有积压。
- 会话切换过多引擎时，侧栏会话项渲染层叠图标栈，最近用过的引擎一眼可辨。
- 项目分组支持折叠收纳；折叠项目时当前打开的会话会保留可见，不会跟着藏起来。
- 中断的会话从断点恢复，上下文与执行记录都在，不必从头再来。

### 子代理提问冒泡与谱系树

- 子代理执行中卡在交互提问（单选 / 多选确认）时，问题自动冒泡回传主会话并带提醒标记；点通知一键跳转到该子代理的提问卡片作答，执行随即继续。
- 右侧概览抽屉以谱系树展示主 → 子 → 孙代理的完整层级与实时状态，谁在跑、谁在等锁、谁在等你回答一目了然。
- 派单链路意外中断时，孤儿子代理五层清理防线自动回收残留进程、信号文件、写锁、队列与快照，不占资源不脏工作区。

### Agent OS：Meta Muse Spaces、长期记忆、动作审批与事件连接器

Agent OS 把项目目标变成可持续推进的空间，而不只是一次对话：

- **Meta Muse Spaces**：从目标创建动态项目空间，以状态、指标、清单、进展流、摘要与网页盯守卡片组织工作；会话绑定空间后，相关轮次携带精简空间上下文。
- **长期记忆**：按全局、工作区或空间作用域保存显式偏好与既定规则；疑似凭据写入时拒绝、使用时过滤，记忆不是密钥仓库。
- **Muse Sentinel**：发邮件、外部 Webhook 写入、外部 IM、高危 Shell 命令与浏览器表单提交等敏感动作先审批后执行；审批预览对敏感字段脱敏。
- **事件连接器**：Webhook、IMAP 邮件只读增量、公开网页盯守与接力钩子可触发目标会话；连接器密钥隔离保存、仅脱敏回显，公开网页地址执行 SSRF 校验。

安装验活使用无害测试数据；不要为了验证审批而真实发信或调用外部写接口。

### 跨会话接力：`/relay` 与 `/remind`

```text
/relay          打开接力面板：可选择已有目标会话，也可从运行中的上游或
                空白画布自动新建下游会话；支持单上游与多路 Fan-in 汇合，
                继承模型经 resolve_safe_model_choice 清洗
/remind         为单会话设置提醒：长任务默认超过 30 分钟按里程碑推送，
                也可直接设置「跑完推我」
```

等待期间不运行模型轮次、不消耗词元。自动交接包头上限 **1200 字**，上游过多时按摘要、文件、状态逐级降级；可按需选择 `summary` / `diff_only` / `minimal`。开启「自动采纳推荐项」可避免上游确认提问卡住接力。接力状态属于当前 Hub 数据存储，不是分布式队列。

### `/monitor`：只读副屏监工

在 iPad 或手机打开 `/monitor`，只读观察在跑任务。`GET /api/monitor/snapshot` 返回禁缓存的聚合快照；识别为监工页来源的写请求会被拒绝，避免把副屏误当控制台。

### Dot / Muse 主动管家

- **定时巡检与汇报**：常驻 Dots 到点唤醒目标会话，可主动汇报并推送进展。
- **轮末热缓存预压缩**：后台提前压缩热点上下文，长会话持续轻量。
- **宿主机监控条**：CPU / 内存 / 磁盘余量常驻；仅资源真正吃紧时才向 Agent 注入单行提示。

### 命令行：顾问位闸门与隐私审计

```bash
# 高门槛顾问关口：只接受三种枚举，纯文本、≤ 3KB、零工具，5 小时滚动窗口最多 3 次
./bin/crewdeck-subagent --harness agy --cwd ./repo --mode plan \
  --advisor-gate major_plan_fork "保留两套缓存后端，还是收敛为一套？" --json

# 仅预检，不消耗顾问名额
./bin/crewdeck-subagent --harness agy --cwd ./repo --mode plan \
  --advisor-gate visual_or_tone "选择更克制的视觉方向" --advisor-dry-run --json

# 留痕破格：实际参数是 --advisor-override，原因用 --advisor-reason
./bin/crewdeck-subagent --harness agy --cwd ./repo --mode plan \
  --advisor-gate rework_arbitration "两轮返工卡住，判断下一步" \
  --advisor-override --advisor-reason "故障负责人已批准" --json
```

发布或开源前，运行隐私审计确认仓库不携带私人账号、私密域名或内网 IP（退出码 0 即通过）：

```bash
python scripts/privacy_audit.py --root . \
  --forbid '你的旧账号' --forbid '你的私密域名' --forbid '内网网段正则'
```

## 环境变量

| 变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `HUB_HTTP_HOST` | `127.0.0.1` | 监听地址，公网部署保持回环交由反向代理 |
| `HUB_HTTP_PORT` | `18880` | 服务端口（默认 18880） |
| `HUB_RUNTIME_PROFILE` | 桌面端 `local`，其余 `vps` | 运行形态：`local` 本机桌面 / 个人电脑，`vps` 云服务器 / 常在线主机；显式配置优先 |
| `HUB_APP_ROOT` | 项目根目录 | 应用与 `data/` 存储根目录 |
| `HUB_RUN_AS_USER` | `tailai` | 服务器模式下运行引擎 CLI 与网页终端的系统用户；后台以 root 启动时降权到该用户，系统中不存在该用户时以当前用户运行；设为空字符串表示不切换 |
| `TAILAI_LOCAL_MEDIA_EXTRA_ROOTS` | 空 | 额外允许图片预览的本地根目录（默认已含工作区与 `/tmp`） |
| `HUB_ACCESS_MODE` | `private` | `private` 仅放行本机回环、Tailscale 内网与白名单网段；`password` 公网访问并强制账号密码登录 |
| `HUB_ALLOWED_CIDRS` | 空 | `private` 模式下附加放行的局域网段，逗号分隔，如 `192.168.0.0/16` |
| `HUB_AUTH_PASSWORD` | 空 | 首次初始化公网密码模式时使用；建议优先用初始密码向导，避免明文进入命令历史 |
| `HUB_AUTH_PASSWORD_HASH` | 空 | 首次初始化时写入密码散列；优先级高于明文变量 |
| `HUB_TIMEZONE` | `Asia/Shanghai` | 全局用量统计与排期时区（IANA 时区名） |
| `HUB_UPSTREAM_PROXY` | 空 | 快速追加单条上游代理（支持 `http://` 或 `socks5://`） |
| `HUB_EXITS_JSON` | 空 | 按出口 ID 索引的自定义多出口 JSON 配置 |
| `HUB_WORKSPACES_JSON` | 空 | 自定义工作区数组 JSON 配置 |

不要把真实密码、API Key 或令牌写进 README、仓库或提交记录。需要保护的环境变量由服务管理器或部署脚本注入。

## 安全与隐私设计

1. **默认不暴露公网**：只绑定 `127.0.0.1`，要远程访问就加反向代理和密码，或者走 Tailscale 身份，二者可同时开启。
2. **控制面只对回环开放**：`/internal/runtime-status`、`/internal/drain` 等内部控制接口仅接受本机直连，并用 `ss --cgroup` 校验套接字归属，代理转发一律拒绝。
3. **Fail-Closed 出口**：选定代理不可用时请求失败并明确报错，不会静默回落到直连，避免真实来源暴露。
4. **一次性配对**：IM 绑定使用短时效配对码，绑定成功即失效；解绑后旧会话立即失去控制权限。
5. **0600 控制面令牌**：`data/runtime/control.token` 以原子方式创建，权限固定为 `0600`；内部控制接口同时校验回环来源和 `X-TailAI-Control-Token`。
6. **会话写入有边界**：浏览器写请求校验同源 `Origin` / `Sec-Fetch-Site`，请求体有上限，退出登录强制 POST；原生 CLI 的工具执行仍受所选权限模式与子代理写锁约束。
7. **数据留在本机**：会话、附件、用量账本全部落在本地 SQLite 与数据目录，不上传任何第三方分析服务；各 CLI 自己的遥测行为仍由对应官方 CLI 控制。
8. **`auth_sessions` 即时下线**：登录会话写入数据库并带 `auth_version`；修改密码、退出登录或撤销会话会提升版本，旧 Cookie 立即失效。
9. **PC Bridge 单设备令牌锁定**：每台桌面设备绑定独立 `host_id` 与令牌，令牌只保存散列；同一设备重复连接或身份不一致会被拒绝，重绑前旧令牌不可继续使用。
10. **WS Origin 精确校验**：浏览器 WebSocket 要求协议、主机、端口与请求目标精确同源；无 `Origin` 的连接只允许非浏览器本机工具，避免跨站劫持事件流。
11. **初始密码阅后即焚**：公网密码模式首次启动时生成一次性初始密码，写入权限为 `0600` 的 `data/initial_admin_password.txt`；首次成功认证后立即销毁，不再保留明文副本。
12. **密钥不落仓库**：模型密钥沿用各 CLI 自己的凭据文件或加密存储，Hub 不把凭据复制进日志；日志与错误页会对令牌和敏感路径做脱敏。

## 目录结构

```text
CrewDeck/
├── start.bat                  # Windows 一键启动：自动配置环境并打开浏览器
├── start.command              # macOS 一键启动：自动配置环境并打开浏览器
├── start.sh                   # Linux / WSL 一键启动：自动配置环境并打开浏览器
├── app.py                     # 应用入口：启动、路由挂载、生命周期
├── bin/
│   ├── crewdeck-subagent      # 当前入口：跨引擎只读规划 / 读写派单 / 审查 / 续跑
│   ├── tailai-subagent        # 兼容别名
│   ├── crewdeck-cli-monitor   # 原生 CLI 步级与会话诊断
│   ├── tailai-cli-monitor     # 兼容别名
│   └── dsh-auth               # DeepSeek Harness 终端 Key 配置向导
├── clients/                   # 六端原生客户端、共享连接页、图标工具与 PC Bridge
├── modules/                   # 原生 CLI、写锁、接力、监工、Agent OS、配额、出口与配对
├── static/                    # 零框架前端、监工副屏与 PWA
├── scripts/
│   ├── build_app_js.mjs       # 从 static/src/ 构建静态前端包
│   ├── build_icons.py         # 位于 clients/scripts/，生成 M4 全端图标
│   ├── sync_connect_assets.mjs # 位于 clients/scripts/，同步共享连接资源
│   ├── privacy_audit.py       # 发布前隐私审计
├── deploy/systemd/            # 单实例 systemd 服务单元模板
├── tests/                     # 租约、鉴权、用量、子代理与客户端测试
├── docs/images/               # README 与架构文档配图
└── data/                      # 运行时生成：SQLite、会话、账本、控制令牌
```

## MIT 开源协议

本项目基于 [MIT License](../LICENSE) 开源，可自由用于个人与商业场景，保留版权与许可声明即可。

如果它帮你把终端里的几个 AI CLI 收进了一个工作台，欢迎点个 Star，也欢迎提 Issue 说说你的使用场景。
