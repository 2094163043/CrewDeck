# CrewDeck Agent Start Protocol · v1.3.0 自动安装与配置协议

[← 返回 README](../README_zh_CN.md) · [English](../README.md) · [访谈清单](WORKFLOW_INTERVIEW.md) · [内置技能](../skills/builtin/crewdeck-setup/SKILL.md)

---

本协议供 AI Agent 在新机器上安装、配置并验活 CrewDeck v1.3.0。执行顺序固定为：**环境与硬件预检 → 访谈摸底 → 确认分工表 → 安装落地与验活**。未获用户明确确认前，不得假设订阅、私密地址或部署偏好，也不得修改配置。

This is the executable protocol for installing and configuring CrewDeck v1.3.0: **preflight → interview → confirm the crew table → install and verify**. Never invent a subscription, private endpoint, or deployment preference.

## 阶段 0 · 环境与硬件预检

先读取本机状态，再推荐安装路线。不要只凭操作系统版本判断机器是否适合。

```bash
uname -s && uname -m
nproc
free -h
df -h .
python3 --version
git --version
```

Windows PowerShell 可用 `Get-CimInstance Win32_Processor`、`Get-CimInstance Win32_OperatingSystem` 和 `Get-PSDrive` 查看对应信息；macOS 可用 `sysctl -n hw.ncpu hw.memsize` 与 `df -h .`。

| 档位 | CPU | 内存（运存 RAM） | 硬盘 | Swap | 默认配置 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| 轻量单人 / 最低可运行 | 1–2 核 | 最低 2 GB，推荐 3–4 GB | 30 GB SSD | 2 GB | 1 个 CLI 或 API 渠道；关闭本地标题模型与 Playwright |
| 推荐日常多引擎 | 4 核 | 8 GB | 60–80 GB SSD | 4–8 GB | 2–4 路并行；可选 1 个轻量本地标题模型 |
| 高并发 / 浏览器验收 + 本地模型 | 8–16 核 | 16–32 GB | 150–250 GB NVMe/SSD | 8–16 GB | 4–8 路子代理、Chromium、双本地标题模型、蓝绿发布 |

检查项：

- [ ] Python 3.11+、Git 已安装；源码路线确认端口 `18880` 未被占用。
- [ ] 磁盘余量至少满足所选档位，并额外预留备份空间。
- [ ] 小内存机器不同时启用双本地标题模型与 Playwright。
- [ ] 记录 CPU 架构；原生 CLI 或 ACP 扩展必须有对应架构版本。
- [ ] 确认出站 HTTPS 或代理可用；公网部署计划使用 HTTPS 反代与密码模式。

## 阶段 1 · 访谈摸底

1. 阅读 [WORKFLOW_INTERVIEW.md](WORKFLOW_INTERVIEW.md)，用**一轮对话**问完 5 个问题：部署偏好与硬件余量；已订阅 CLI 与最紧缺额度；覆盖日常 80% 工作的任务；主要痛点与高危审批红线；重要项目与长任务提醒偏好。
2. 记录用户原话，不推断未说明的 CLI、模型、套餐、域名或服务器。
3. 用户暂不可用时停在本阶段并汇报待确认项，不猜测答案。

## 阶段 2 · 确认分工与边界

按访谈结果起草下表，模型必须来自用户实际订阅：

| 角色 | 模型 | 职责 | 禁区 | 费用与账号边界 |
| :--- | :--- | :--- | :--- | :--- |
| Hub（中枢主审） | 用户旗舰模型 | 只读拆单、客观验收、终审 | 自己写文件 | 本机用量账本、配额看板与预测；显式选号 / 锁号与单账号并发上限 |
| Executor（执行小队） | 用户主力 CLI | `--allowed-paths` 内并行施工、`--verify-cmd`、同侧盲审 | 锁外路径、给自己打分 | 同渠道账号显式选择；API 渠道可配每日 / 累计费用限额；429 进入冷却 |
| Advisor（顾问位） | 用户顶级模型 | `visual_or_tone` / `major_plan_fork` / `rework_arbitration` | 工具与文件 | 纯文本 ≤ 3KB、5 小时滚动窗口 3 次；`--advisor-dry-run` 预检，`--advisor-override --advisor-reason` 留痕破格 |

同时确认：

- 用户红线类别固定为只读规划或人工审批，执行小队不得擅自承接。
- 是否需要 1/2/4/6/8 路并行、单账号并发上限，以及显式锁号规则。
- WorkBuddy 使用中国站还是国际站；是否需要 Qoder、官方 ACP Registry 扩展或 Kimi Code CLI。
- 是否需要本机按需单文件取件；只允许已同步工作区或显式白名单路径。
- IM 使用微信 / 飞书 / Telegram 的哪些实例，是否允许主线程与子代理提问直达。
- 需要主动巡检 / 汇报时，记录 Dot 或 Muse 的任务频率、目标会话与推送渠道。
- 需要长期记忆时，只记录显式偏好与既定规则，不记录凭据。

完整呈现表格并等待用户明确确认；用户要求调整时，修订后重新确认。

## 阶段 3 · 安装路径决策

按用户偏好与硬件余量选择一条路线：

| 场景 | 推荐路线 | 关键说明 |
| :--- | :--- | :--- |
| 个人电脑、希望最少配置 | Windows `.exe` / macOS `.dmg` / Linux `.AppImage` / `.deb` | 桌面包内嵌后端与 PC 本机取件插件 |
| 需要复用宿主机已安装 CLI | 源码一键脚本 `start.sh` / `start.bat` / `start.command` | 直接发现宿主机 CLI、Node、MCP 与 Chromium |
| 仅自定义 API 渠道或容器化工作区 | Docker Compose | 镜像默认不含宿主机 CLI、Node.js、Chromium |
| Linux 7×24、要求无感升级 | systemd 蓝绿双槽 | 固定路由 `127.0.0.1:18880`；首次迁移需空闲维护窗口 |

示例路径使用 `/opt/crewdeck` 或 `~/CrewDeck`，不要写入真实生产绝对路径。

## 阶段 4 · 安装落地与验活

逐项执行，以 PASS/FAIL 汇报并附实际输出行。遇到阻断性失败立即停下，不反复试错。

### ① 安装与启动

- [ ] 从 [GitHub Releases](https://github.com/2094163043/CrewDeck/releases/latest) 安装对应 v1.3.0 包，或克隆源码运行。
- [ ] 桌面端首次启动选择本机工作台或远程服务器；源码启动打开 `http://127.0.0.1:18880`。

```bash
git clone https://github.com/2094163043/CrewDeck.git
cd ~/CrewDeck
./start.sh                 # Linux / WSL；Windows: start.bat；macOS: start.command

curl -fsS http://127.0.0.1:18880/api/health
./bin/crewdeck-subagent --list
```

桌面包内嵌后端，免装 Python 与 Tailscale；源码运行要求 Python 3.11+。iOS / HarmonyOS 为可选 Release 构建，以实际附件为准。

### ② CLI 驱动、账号并发与费用边界

- [ ] 已确认订阅的驱动均在列且已登录；缺漏时引导用户在内置 PTY 中完成官方登录后重跑。
- [ ] 在「设置 → 模型与账号」核对同渠道账号、单账号并发上限与显式锁号。
- [ ] WorkBuddy 中国站 / 国际站分别核对；Qoder 或 ACP 扩展安装后重新扫描。
- [ ] 自定义 API 渠道在「用量与配额」中核对每日 / 累计费用限额；不得把看板预测描述成自动派单、自动切号或账单事实。
- [ ] 用无害方式触发一次限流场景（如测试账号或合成错误），确认 429 冷却状态可见且不会反复冲击同账号；不要对真实服务施加压力。

### ③ 主审子做、并行与顾问位

- [ ] 关键项目准备 `--allowed-paths` 写锁集与 `--verify-cmd` 测试命令（如 `pytest -q` / `npm test`）。
- [ ] 用只读、无副作用的任务验证主审子做与同侧盲审。
- [ ] 按机器余量验证 1/2/4/6/8 路并行中的至少两档，确认重叠路径按锁排队、单账号并发上限生效。
- [ ] 顾问位三种枚举各做一次 `--advisor-dry-run` 预检，确认不消耗名额：

```bash
./bin/crewdeck-subagent --harness agy --cwd ./repo --mode plan \
  --advisor-gate visual_or_tone "选择更克制的视觉方向" --advisor-dry-run --json
./bin/crewdeck-subagent --harness agy --cwd ./repo --mode plan \
  --advisor-gate major_plan_fork "比较两套方案的成本与风险" --advisor-dry-run --json
./bin/crewdeck-subagent --harness agy --cwd ./repo --mode plan \
  --advisor-gate rework_arbitration "判断返工方向" --advisor-dry-run --json
```

- [ ] 向用户说明破格参数是 `--advisor-override`，原因必须通过 `--advisor-reason` 记录。

### ④ 本机按需单文件取件

- [ ] 桌面端确认 PC 伴随代理已连接，并安装或内置 v1.3.0 文件取件能力。
- [ ] 从已同步工作区选择一个无敏感信息的单文件，验证按需读取、分块传输与预览。
- [ ] 确认未授权目录、符号链接 / 重解析点、路径逃逸、环境变量文件与私钥容器会被拒绝。
- [ ] 确认不会默认同步整个磁盘；单文件大小与传输块长受协议上限约束。

### ⑤ IM 多实例与交互提问直达

- [ ] 在微信 / 飞书 / Telegram 中创建至少两个测试实例，核对独立配对、默认引擎、工作区与白名单。
- [ ] 用一次性配对码绑定测试聊天，确认旧配对码不能复用。
- [ ] 发起一个带单选或多选提问的任务，确认问题直达对应 IM 实例；直接回答后任务继续。
- [ ] 确认主线程与子代理提问都能冒泡，且不会把配对码、令牌或敏感问题内容写入日志。

### ⑥ `/relay` 与 `/monitor` 验活

- [ ] 在上游运行或空白画布输入 `/relay`，选择单上游或多路汇合，验证可自动新建空白下游会话。
- [ ] 核对下游继承模型经过 `resolve_safe_model_choice` 清洗；AGY 占位或失效模型应回退到有效默认值。
- [ ] 核对自动交接包头不超过 1200 字；按需选择 `summary` / `diff_only` / `minimal`。
- [ ] 打开 `/monitor`，确认 `GET /api/monitor/snapshot` 返回只读快照，且监工页发起的写请求被拒绝。

### ⑦ Agent OS 与主动管家

- [ ] 从无敏感目标创建 Meta Muse Space，核对状态卡、清单卡与进展流可展示，并可绑定一个测试会话。
- [ ] 新增一条不含敏感信息的长期偏好，确认跨会话可见；用明显的合成测试串验证敏感写入被拒绝。
- [ ] 创建 Muse Sentinel 审批单时只使用本地无害动作；不要在验活中真实发信或调用外部写接口。
- [ ] 若用户配置了事件连接器，先做小范围只读验证；IMAP 不删除邮件。
- [ ] 创建一个低频率 Dot / Muse 巡检任务，验证定时汇报与主动推送。

### ⑧ 蓝绿部署（仅 Linux systemd 路线）

- [ ] 首次迁移前确认会话与队列为空，并从独立 SSH 终端在维护窗口执行 `--bootstrap`。
- [ ] 日常发布使用 `./scripts/bluegreen_deploy.sh`，需要等待排空时加 `--wait`；禁止用 `systemctl restart` 发布。
- [ ] 用 `--status` 核对主槽、旧槽排空进度与队列，并确认固定入口健康。
- [ ] 确认 `/internal/*` 与 `/__router__/*` 未经 Tailscale Serve、Caddy 或其他代理暴露。

### ⑨ 安全与审计

- [ ] 红线类别保持只读 / 人工审批；未确认的外部动作一律不执行。
- [ ] 分享或发布前运行隐私审计，退出码 0 才算通过：

```bash
python scripts/privacy_audit.py --root docs
python scripts/privacy_audit.py --root skills
python scripts/privacy_audit.py --root .
```

### ⑩ 最终验活清单

向用户汇报一张表：每项 PASS/FAIL、证据行，以及仍需用户手动完成的事项（CLI 登录、手机 IM 配对、可选 iOS / HarmonyOS 构建、服务器 HTTPS 配置等）。

## 硬性红线

- 不把凭据、API Key、令牌、私密域名、内网 IP、私人数据或生产绝对路径写入文件、日志或汇报。
- 不修改配置工作区之外的文件；不执行未获明确批准的高危动作。
- 配额预测只用于规划；账号选择、并发上限与费用限额按用户确认的边界执行，不提供跨渠道故障转移承诺。
- `crewdeck-subagent` 是当前入口，`bin/tailai-subagent`、`dev.tailai.client`、Tauri 更新公钥、`window.TailAINative`、`tailai.servers.v1` 保持兼容，不得擅自改名。
