---
name: crewdeck-setup
description: 在新机器上完成 CrewDeck v1.4.0 的硬件门槛自检、local/vps 选型与下载安装、上手教学、访谈摸底、分工确认、六端接入、原生 CLI / 公共 ACP、账号并发与 Key 生命周期、本机取件、IM 多实例及验活
tags: [crewdeck, setup, orchestration, agent-os, native-clients, acp-registry, kimi, qoder, workbuddy, im, local, vps]
---

# CrewDeck v1.4.0 自动配置与验活

## 原则

- 严格按「Step 0 环境与门槛自检 → Step 1 运行形态二选一与下载安装 → Step 2 教用户怎么用 → Step 3 访谈摸底 → Step 4 确认分工表 → Step 5 安装验活」执行；未获用户明确确认前不改配置。
- 仓库与 Release 统一使用 `https://github.com/2094163043/CrewDeck`。
- 不假设用户未声明的 CLI、模型、套餐、外部服务、域名或部署偏好。
- 凭据、API Key、令牌、私人域名、内网 IP、个人数据与生产绝对路径不得写入文件、日志或汇报；路径示例统一用 `/opt/crewdeck` 或 `~/CrewDeck`。
- 配额预测只用于规划；账号选择、单账号并发上限与费用限额按用户确认的边界执行，不承诺跨渠道故障转移。
- 官方 ACP 目录同步、CLI 安装与 OAuth 登录均需用户确认后执行；工作台只生成手动安装指引，不代自动安装扩展 CLI。
- Docker 镜像默认不含宿主机 CLI、Node.js 或 Chromium；小内存机器默认不启用双本地标题模型与 Playwright。
- 公网部署必须使用 HTTPS 反代并开启密码模式；`/internal/*` 等内部控制接口严禁经 Tailscale Serve、Caddy 或其他代理暴露。

## Step 0：环境与硬件门槛自检

检查操作系统、CPU 架构与核心数、内存（运存 RAM）、硬盘余量、Swap、Python 3.11+（仅源码路线）、Git、端口 `18880` 与出站网络。

| 档位 | CPU | RAM | 硬盘 | Swap | 建议 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| 轻量单人 / 最低可运行 | 1–2 核 | 最低 2 GB，推荐 3–4 GB | 30 GB SSD | 2 GB | 1 个 CLI 或 API；关闭本地标题模型与 Playwright |
| 推荐日常多引擎 | 4 核 | 8 GB | 60–80 GB SSD | 4–8 GB | 2–4 路并行；可选 1 个轻量本地标题模型 |
| 高并发 / 浏览器验收 + 本地模型 | 8–16 核 | 16–32 GB | 150–250 GB NVMe/SSD | 8–16 GB | 4–8 路子代理、Chromium / Playwright、双本地标题模型 |

无需 GPU 或外置数据库，内置 SQLite。内存主要被 Hub、并发 Node/CLI/MCP、Chromium、本地标题模型与 VPS Playwright 观察窗占用；硬盘主要被仓库、`node_modules`、CLI、模型权重、SQLite/WAL 与附件缓存占用。桌面安装包内嵌后端引擎，不要求预装 Python。

## Step 1：运行形态二选一与下载安装

CrewDeck 用 `HUB_RUNTIME_PROFILE` 区分 `local`（本机电脑）与 `vps`（云服务器 / 常在线主机）。桌面安装包自动启用 `HUB_RUNTIME_PROFILE=local`；服务器部署显式设为 `vps`。

| 场景 | 形态 | 路线 | 说明 |
| :--- | :--- | :--- | :--- |
| 个人桌面、最少配置 | `local` | Windows `.exe` / macOS `.dmg` / Linux `.AppImage`、`.deb` | 内嵌后端与 PC 本机取件插件，自动 `HUB_RUNTIME_PROFILE=local`；手机接力可选 Android `.apk` |
| 复用宿主机 CLI / MCP / Chromium | `local` | 源码 `start.sh` / `start.bat` / `start.command` | 直接发现宿主工具链；Linux 桌面可显式设置 `HUB_RUNTIME_PROFILE=local` |
| 仅 API 或容器化工作区 | `vps` | Docker Compose | 不含宿主机 CLI、Node.js、Chromium；监听 `127.0.0.1:18880` |
| Linux 7×24、复用宿主机 CLI | `vps` | 单实例 systemd | 监听 `127.0.0.1:18880`，反代 / Tailscale 暴露；启用鉴权与多账号防限流 |

**Path A（local 本机）**：从 [GitHub Releases](https://github.com/2094163043/CrewDeck/releases/latest) 下载 v1.4.0 桌面安装包（Windows `.exe` / macOS `.dmg` / Linux `.AppImage` 或 `.deb`；Android `.apk` 可选；iOS / HarmonyOS 以实际附件为准），首次启动选择「使用本机工作台」。源码路线：

```bash
git clone https://github.com/2094163043/CrewDeck.git
cd ~/CrewDeck
./start.sh                 # Linux / WSL；Windows: start.bat；macOS: start.command
export HUB_RUNTIME_PROFILE=local
curl -fsS http://127.0.0.1:18880/api/health
./bin/crewdeck-subagent --list
```

**Path B（vps 服务器）**：Docker Compose（`docker compose up -d`，读取一次性 `data/initial_admin_password.txt`）或单实例 systemd（`deploy/systemd/` 模板，设置 `HUB_RUNTIME_PROFILE=vps`、`HUB_HTTP_HOST=127.0.0.1`、`HUB_HTTP_PORT=18880`）。公网开启 `HUB_ACCESS_MODE=password`；私有访问保持 `private` 并限制网段。升级时备份 `data/` 与源码，替换版本后 `sudo systemctl restart crewdeck-hub`，不使用多实例切换发布。

## Step 2：安装后教用户怎么用

1. **3 步开干引导**：本机首次启动选择工作区 → 扫描确认本机 CLI → 选择默认权限档（推荐 `托管自动 managed_auto`）；可跳过并在设置中重开。
2. **绑定引擎与账号池**：内置 PTY 完成 CLI 官方登录，或在「设置 → 模型与账号」添加同引擎多账号、显式锁号与单账号并发上限；自定义 API 渠道配置费用限额；开启「账号每日首次使用自动拉取新模型」。
3. **托管自动（managed_auto）**：常规读写放行，删改越界与高危命令弹审批卡；红线任务仍用只读规划或人工审批。
4. **Cmd+K 快捷面板**：`/split`、`/diff`、Worktree、`AGENTS.md`、插件中心与文件实时预览；支持行内批注加入引用或立即返工；可切换 Default / Linear / Paper 主题与强调色。
5. **局域网 / Tailscale 扫码接力**：设置页生成一次性高熵二维码，手机同网或同 Tailnet 扫码复用 PWA 与 Cookie；令牌只存哈希、短时有效且一次消费。
6. **VPS Playwright 观察窗**：右侧 Dock「观察窗」查看实时浏览器快照，只读副屏，按机器余量启用。
7. **IM 多实例**：微信 / 飞书 / Telegram 每实例独立配对、默认引擎、工作区与白名单；主线程与子代理提问直达来源聊天，直接回答后任务继续。

## Step 3：一轮访谈

按 `docs/WORKFLOW_INTERVIEW.md` 一轮问完：

1. 个人本机还是 Linux 7×24；硬件余量、可接受并行度；已安装并登录的原生 CLI、自定义 API 渠道与最紧缺额度。
2. 覆盖日常 80% 工作的任务、仓库规模、语言与 Node/MCP 依赖。
3. 主要痛点：上下文、费用、质量、长任务反馈、跨设备、429 限流、本机文件取件或 IM 提问回复。
4. 高危审批红线、绝对禁区，以及是否允许按单账号并发上限自动排队。
5. 重要项目、长任务提醒渠道、IM 多实例、主线程 / 子代理提问直达，以及 Dot / Muse 定时巡检需求。

## Step 4：确认分工与边界

起草 **Role / Model / Owns / Forbidden / Cost & Account Boundary** 表：

- **Hub**：旗舰模型只读拆单、客观验收与终审。
- **Executor**：主力原生 CLI 在 `--allowed-paths` 内施工，使用 `--verify-cmd` 与同侧盲审；支持 1/2/4/6/8 路并行。
- **Advisor**：仅 `visual_or_tone` / `major_plan_fork` / `rework_arbitration` 三种关口；纯文本 ≤ 3KB、5 小时滚动窗口 3 次；`--advisor-dry-run` 预检，`--advisor-override --advisor-reason` 留痕破格。
- **费用与账号边界**：本机账本、可获取的配额看板与预测、显式选号 / 锁号、单账号并发上限；API 渠道可配每日 / 累计费用限额；429 进入可见冷却。
- **Agent OS**：按需启用 Meta Muse Spaces、长期记忆、Muse Sentinel 审批与 Webhook / IMAP / 网页盯守 / 接力钩子。
- 把用户红线固定为只读或人工审批。表格呈现后等待明确确认。

## Step 5：安装与验活

逐项执行并汇报 PASS/FAIL 与证据行；遇到阻断性失败立即停下。

### 1. 安装启动与健康检查

- 桌面安装包来自 [GitHub Releases](https://github.com/2094163043/CrewDeck/releases/latest)，内嵌后端并自动 `HUB_RUNTIME_PROFILE=local`；首次选择本机或远程工作台。
- 源码安装：

```bash
git clone https://github.com/2094163043/CrewDeck.git
cd ~/CrewDeck
./start.sh                 # Linux / WSL；Windows: start.bat；macOS: start.command
curl -fsS http://127.0.0.1:18880/api/health
./bin/crewdeck-subagent --list
```

- 核对 `HUB_RUNTIME_PROFILE` 与所选形态一致；服务器为 `vps`。
- iOS / HarmonyOS 为可选构建，以 Release 实际附件为准。

### 2. 六端与品牌兼容

- 核对 Windows / macOS / Linux 桌面端、Android、iOS、HarmonyOS 与 Web/PWA 的统一连接页。
- 图标统一来自 M4 母版；维护图标用 `python3 clients/scripts/build_icons.py`。
- 修改共享连接资源后运行 `node clients/scripts/sync_connect_assets.mjs`，提交前以 `--check` 验活。
- 当前入口是 `bin/crewdeck-subagent`；不得修改兼容标识：`bin/tailai-subagent`、`dev.tailai.client`、Tauri 更新公钥、`window.TailAINative`、`tailai.servers.v1`。

### 3. 原生驱动、公共 ACP 与双站引擎

```bash
./bin/crewdeck-subagent --list
```

- 已确认订阅的驱动均在列且已登录；缺漏时由用户在内置 PTY 完成官方登录。
- 在「设置 → 模型与账号」核对账号、显式锁号与单账号并发上限。
- WorkBuddy 分别核对中国站 / 国际站；Qoder 安装后重新扫描。
- 打开「设置 → 扩展与自动化 → CLI / ACP 自动发现」，核对内置 **ACP Registry 1.0.0** 快照：官方目录 **47 项**，融合去重后 **36 项 `ext:*` ACP 扩展**。
- 经用户确认后同步官方目录；失败必须保留上次缓存或内置快照。
- 按宿主架构与 ARM64 徽标筛选，只提供或执行用户确认的手动安装命令；安装后按官方流程登录 / 授权，再重新扫描并启用。
- 启用项应以 `ext:<id>` 出现在选模列表；先用无副作用的 plan 任务验证只读审批，再在一次性工作区用 auto 任务验证限定范围读写与多轮续聊。
- 回退时停用对应扩展并改选内置驱动；不得删除 CLI、凭据或历史会话。核对桌面明暗、iPad 与手机视口无目录行、按钮、安装提示或同步时间裁切。

### 4. 账号 API Key 生命周期、429 冷却与每日拉取新模型

- 对支持的引擎核对账号级 Key 的统一状态：是否已配置、脱敏值、授权模式、是否支持 OAuth、能否清除。
- 设置与清除必须走显式接口；新接口不得使用旧版清除哨兵。任何回包都不得包含明文 Key。
- 自定义 API 渠道核对每日 / 累计费用限额；达到限额或无法安全计费时请求应被阻止。
- 用测试账号或合成错误验证 429 冷却：状态可见、到期可恢复、选号时跳过冷却账号；不要向真实服务施加压力。
- 核对「账号每日首次使用自动拉取新模型」默认开启，并有账号级拉取记录。
- 不得把配额展示描述成自动派单、自动切号或跨渠道故障转移。

### 5. Kimi Code CLI 2.10.0 常驻 ACP

- 安装与版本检查：

```bash
npm install -g @moonshot-ai/kimi-code@2.10.0
kimi --version                    # 预期为 2.10.0
```

- 授权二选一：运行 `kimi login` 选择 **kimi.com 中国站**或 **kimi.ai 国际站** OAuth；或在工作台「配置 Kimi 授权」保存原生 API Key。使用环境变量时仅注入占位配置，严禁回显或落盘真实 Key。
- 核对新版 `.kimi-code` 优先、旧版 `.kimi` 兼容；确认编程模型上下文为 **256K（262,144 Token）**。
- OAuth 或 API Key 配置完成后刷新配额页，核对可获取的 **5h / 7d** 窗口；只记录快照与错误。
- 常驻 ACP 验活：plan 请求不得写文件或执行写入命令；auto 请求只在一次性工作区完成明确允许的小改动；追加一轮对话验证续聊。连接池应按账号、模型、代理与 CLI 主目录隔离。
- 原生斜杠命令与仅压缩请求允许回退一次性 Kimi CLI；普通对话、plan/auto、思考、用量与续聊应走常驻 ACP。

### 6. 主审子做、并行与顾问位

- 为关键项目准备 `--allowed-paths` 写锁集与 `--verify-cmd`。
- 用无副作用的只读任务验证拆单、写锁排队、客观验收与同侧盲审。
- 按硬件余量验证至少两档并行度（1/2/4/6/8），确认单账号并发上限与显式锁号生效。
- 三种顾问关口分别预检：

```bash
./bin/crewdeck-subagent --harness agy --cwd ./repo --mode plan \
  --advisor-gate visual_or_tone "选择视觉方向" --advisor-dry-run --json
./bin/crewdeck-subagent --harness agy --cwd ./repo --mode plan \
  --advisor-gate major_plan_fork "比较方案分叉" --advisor-dry-run --json
./bin/crewdeck-subagent --harness agy --cwd ./repo --mode plan \
  --advisor-gate rework_arbitration "判断返工方向" --advisor-dry-run --json
```

### 7. 本机按需单文件取件

- 确认桌面端 PC 伴随代理已连接，并内置 v1.4.0 文件取件能力。
- 从已同步工作区选择一个无敏感信息的单文件，验证按需读取、分块传输与预览。
- 确认未授权目录、符号链接 / 重解析点、路径逃逸、环境变量文件与私钥容器会被拒绝。
- 确认默认不同步整个磁盘；单文件大小与块长受协议上限约束。

### 8. IM 多实例与交互提问直达

- 在微信 / 飞书 / Telegram 创建至少两个测试实例，核对独立配对、默认引擎、工作区与白名单。
- 用一次性配对码绑定测试聊天，确认旧配对码不能复用。
- 发起带单选或多选提问的任务，确认主线程与子代理问题直达对应 IM 实例；直接回答后任务继续。
- 确认配对码、令牌与敏感问题内容不会进入日志。

### 9. `/relay` 与 `/monitor` 验活

- 输入 `/relay`，验证单上游 / 多路汇合，以及从空白画布自动新建下游会话。
- 核对下游模型经 `resolve_safe_model_choice` 清洗，AGY 占位或失效模型能回退到有效默认值。
- 核对交接包头不超过 1200 字；按需使用 `summary` / `diff_only` / `minimal`。
- 打开 `/monitor`，核对 `GET /api/monitor/snapshot` 返回禁缓存只读快照；监工页写请求应被拒绝。

### 10. Agent OS 与 Dots 额度保护

- **Spaces**：从无敏感目标创建空间，核对状态卡、清单卡与进展流，并绑定一个测试会话。
- **长期记忆**：新增一条显式偏好并验证跨会话可见；用合成测试串验证敏感内容写入被拒绝，绝不使用真实密钥。
- **Muse Sentinel**：用本地无害动作验证待处理 / 批准 / 拒绝；验活不得真实发信或调用外部写接口。
- **事件连接器**：用户配置后才测试 Webhook、IMAP 只读增量或公开网页盯守；不删除邮件，不在汇报中回显密钥。
- **Dot / Muse**：创建低频率巡检，验证定时唤醒、主动汇报与推送；核对默认 90% 额度保护阈值可配置，触发熔断时跳过本轮且不改变调度节奏。

### 11. v1.4.0 体验、配额与观察窗验活

- **主题与强调色**：切换 Default / Linear / Paper 三套视觉预设与强调色，核对桌面明暗、iPad 横竖屏与手机四端无溢出、遮挡。
- **托管自动（managed_auto）**：在一次性工作区验证常规读写放行，越界删改与高危命令弹出审批卡；确认拒绝后不执行。
- **首启与快捷面板**：核对本机「3 步开干引导」、`Cmd/Ctrl+K` 命令面板、文件预览批注与多标签侧边隐藏终端后台保活。
- **扫码接力**：生成局域网 / Tailscale 二维码，手机扫码验证一次性令牌与 Cookie 接力，确认旧令牌失效。
- **VPS Playwright 观察窗**：在 VPS 打开右侧 Dock「观察窗」，确认只读实时快照更新；小内存机器默认不启用。
- **视频附件**：上传测试视频，确认单条消息附件合计上限 **200 MiB**，超限返回 413。
- **AGY 配额**：核对 AGY 配额页能展示 Google Workspace Team Standard / Premium 或 Teams Quota 窗口（以账号实际套餐为准）。

### 12. 安全与隐私审计

```bash
python scripts/privacy_audit.py --root docs
python scripts/privacy_audit.py --root skills
python scripts/privacy_audit.py --root .
```

退出码 0 且零命中才算通过。发布前同时核对 Release 产物、`SHA256SUMS.txt` 与上一版本备份；服务器升级保留上一版本源码与 `data/` 备份，按需回滚后重启单实例服务。

## 最终汇报

提供验活表：硬件门槛自检、local/vps 选型、下载安装路径、上手教学、六端连接、健康检查、CLI 驱动、公共 ACP、Qoder / WorkBuddy 双站、账号 Key 生命周期、429 冷却、每日拉取新模型、单账号并发、主审子做、顾问位、本机取件、IM 多实例与提问直达、`/relay`、`/monitor`、Spaces、长期记忆、动作审批、事件连接器、主动管家与 90% 额度保护、主题与托管自动、扫码接力、观察窗、隐藏终端、200 MiB 视频附件、AGY Workspace 配额与隐私审计的 PASS/FAIL 与证据。注明仍需用户手动完成的安装、登录、手机配对、外部服务配置或可选平台构建。
