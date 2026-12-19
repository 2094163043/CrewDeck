# CrewDeck Agent Start Protocol · v1.4.0 下载、安装与上手协议

[← 返回 README](../README_zh_CN.md) · [English](../README.md) · [访谈清单](WORKFLOW_INTERVIEW.md) · [内置技能](../skills/builtin/crewdeck-setup/SKILL.md)

---

本协议供 AI Agent 在新机器上完成 CrewDeck v1.4.0 的检测、选型、下载安装与日常教学。执行顺序固定为：**Step 0 环境与门槛自检 → Step 1 运行形态二选一与下载安装 → Step 2 安装后教用户怎么用 → Step 3 访谈摸底 → Step 4 确认分工表 → Step 5 安装验活与安全审计**。未获用户明确确认前，不得假设订阅、私密地址或部署偏好，也不得修改配置。

This is the executable protocol for installing, configuring, and onboarding CrewDeck v1.4.0: **Step 0 preflight → Step 1 local vs vps download/install → Step 2 teach daily usage → Step 3 interview → Step 4 confirm the crew table → Step 5 install and verify**. Never invent a subscription, private endpoint, or deployment preference.

## Step 0 · 环境与门槛自检

先读取本机状态，再推荐运行形态与安装路线。不要只凭操作系统版本判断机器是否适合。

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
| 高并发 / 浏览器验收 + 本地模型 | 8–16 核 | 16–32 GB | 150–250 GB NVMe/SSD | 8–16 GB | 4–8 路子代理、Chromium / Playwright、双本地标题模型 |

检查项：

- [ ] 操作系统、CPU 架构与核心数、内存（运存 RAM）、硬盘余量、Swap 已记录。
- [ ] 桌面安装包（Windows `.exe` / macOS `.dmg` / Linux `.AppImage`、`.deb`）内嵌后端引擎，不要求预装 Python；源码或 Docker 路线要求 Python 3.11+（仅源码需要）与 Git。
- [ ] 源码路线确认端口 `18880` 未被占用；桌面端默认同样监听 `127.0.0.1:18880` 并由本机壳托管。
- [ ] 磁盘余量至少满足所选档位，并额外预留备份空间。
- [ ] 小内存机器不同时启用双本地标题模型与 Playwright。
- [ ] 记录 CPU 架构；原生 CLI 或 ACP 扩展必须有对应架构版本。
- [ ] 确认出站 HTTPS 或代理可用；公网部署计划使用 HTTPS 反代与密码模式。

## Step 1 · 运行形态二选一与下载安装路径

CrewDeck 通过 `HUB_RUNTIME_PROFILE` 区分两种运行形态：`local`（本机电脑，默认面向个人桌面）与 `vps`（云服务器 / 常在线主机）。桌面安装包会自动启用 `HUB_RUNTIME_PROFILE=local`；服务器部署请显式设为 `vps`。

| 场景 | 运行形态 | 推荐路线 | 关键说明 |
| :--- | :--- | :--- | :--- |
| 个人电脑、希望最少配置 | `local` | Windows `.exe` / macOS `.dmg` / Linux `.AppImage`、`.deb` | 桌面包内嵌后端引擎与本机取件插件，自动启用 `HUB_RUNTIME_PROFILE=local`，无需预装 Python 或 Tailscale |
| 个人电脑、需要复用宿主机 CLI | `local` | 源码一键脚本 `start.sh` / `start.bat` / `start.command` | 直接发现宿主机 CLI、Node、MCP 与 Chromium；Linux 桌面可显式设置 `HUB_RUNTIME_PROFILE=local` |
| 云服务器 7×24、仅 API 或容器化工作区 | `vps` | Docker Compose | 镜像默认不含宿主机 CLI、Node.js、Chromium；监听 `127.0.0.1:18880` |
| 云服务器 7×24、复用宿主机 CLI | `vps` | 单实例 systemd | 监听 `127.0.0.1:18880`，由 Caddy 或 Tailscale 反代；启用密码 / 私有鉴权与多账号防限流 |

示例路径使用 `/opt/crewdeck` 或 `~/CrewDeck`，不要写入真实生产绝对路径。

### Path A · 本机电脑（local 模式）

1. 打开 [GitHub Releases](https://github.com/2094163043/CrewDeck/releases/latest)，下载对应 v1.4.0 安装包：
   - Windows：`.exe`（未商业签名，SmartScreen 可选「更多信息 → 仍要运行」）；
   - macOS：`.dmg`（未公证，可执行 `xattr -dr com.apple.quarantine /Applications/CrewDeck.app`）；
   - Linux：`.AppImage` 或 `.deb`；
   - 手机接力可选 Android `.apk`（iOS / HarmonyOS 为可选 Release 构建，以实际附件为准）。
2. 首次启动选择「使用本机工作台」，桌面端自动启用 `HUB_RUNTIME_PROFILE=local` 并内嵌后端引擎；后续启动自动进入已选工作台。
3. 或从源码启动，复用宿主机已安装 CLI：

```bash
git clone https://github.com/2094163043/CrewDeck.git
cd ~/CrewDeck
./start.sh                 # Linux / WSL；Windows: start.bat；macOS: start.command
export HUB_RUNTIME_PROFILE=local   # Linux 桌面源码运行时显式指定本机形态

curl -fsS http://127.0.0.1:18880/api/health
./bin/crewdeck-subagent --list
```

### Path B · 云服务器（vps 模式）

- **Docker Compose（隔离环境或纯 API 渠道）**：

```bash
git clone https://github.com/2094163043/CrewDeck.git
cd /opt/crewdeck
docker compose up -d
cat data/initial_admin_password.txt   # 一次性初始密码，首次登录后自动销毁
```

- **单实例 systemd（复用宿主机原生 CLI）**：

```bash
git clone https://github.com/2094163043/CrewDeck.git
cd /opt/crewdeck
./start.sh                 # 首次初始化虚拟环境与依赖

# 将 deploy/systemd/ 下的单实例模板复制到 /etc/systemd/system/ 并按需修改路径与用户
# 服务单元显式设置 HUB_RUNTIME_PROFILE=vps、HUB_HTTP_HOST=127.0.0.1、HUB_HTTP_PORT=18880
sudo systemctl daemon-reload
sudo systemctl enable --now crewdeck-hub
curl -fsS http://127.0.0.1:18880/api/health
```

服务器部署要点：

- [ ] 服务只监听 `127.0.0.1:18880`，由 HTTPS 反向代理（如 Caddy）或 Tailscale Serve 对外提供入口。
- [ ] 公网访问设置 `HUB_ACCESS_MODE=password` 并完成初始密码登录；私有访问保持 `private` 并限制允许网段。
- [ ] 启用多账号池与单账号并发上限，验证 429 冷却能跳过受限账号，避免反复冲击同一账号。
- [ ] 升级流程：备份 `data/` 与源码 → 替换新版本源码 → `sudo systemctl restart crewdeck-hub` → 复查 `/api/health`。

## Step 2 · 安装后教用户怎么用

安装完成不等于会使用。Agent 必须按下面顺序用最少步骤教会用户，并在每个环节确认状态。

### ① 3 步开干引导

- 本机模式首次启动会出现「3 步开干引导」：选择工作区目录 → 扫描并确认本机 CLI 状态 → 设置默认权限档（推荐 `托管自动 managed_auto`）。
- 引导可跳过，之后可在设置中重新打开；桌面连接页选择「使用本机工作台」或「连接远程 VPS」后会记住连接档案。
- 至少准备 1 个已登录的 CLI 引擎，或 1 个自定义 API 渠道，否则无法发起对话。

### ② 绑定 CLI / API 引擎与账号池

- 在选模浮层点「去授权」，通过内置 PTY 完成官方扫码、OAuth 或 API Key 配置；纯 SSH 可用 `./bin/dsh-auth`。
- 在「设置 → 模型与账号」添加同引擎多账号、显式选号 / 锁号、设置单账号并发上限。
- 自定义 API 渠道在「用量与配额」配置每日 / 累计费用限额；开启「账号每日首次使用自动拉取新模型」（默认开启）以同步新模型列表。
- 429 / 频率限制进入短暂可见冷却，选号自动跳过冷却账号；这是同渠道调度，不承诺跨渠道故障转移。

### ③ 切换「托管自动（managed_auto）」审批模式

- 底栏权限档支持 `读写执行`、`只读规划`、`主审子做` 与 `托管自动（managed_auto）`。
- `managed_auto` 放行常规读写，但删改越界、高危命令与敏感动作会弹审批卡；审批前可查看脱敏预览。
- 对需要严格只读的红线任务，仍使用 `只读规划` 或人工审批，不要擅自交给执行小队。

### ④ Cmd+K 快捷面板与批注

- `Cmd+K` / `Ctrl+K` 打开全局命令面板：`/split` 多对话并排、`/diff` Git 改动审查、Worktree 隔离、`AGENTS.md` 规则维护、插件中心与文件实时预览。
- 在 Git Diff 或子代理详情中点击 / 拖选代码行写批注，可「加入引用」带进下一轮，或「立即返工」发回子代理。
- 视觉主题支持 Default / Linear / Paper 三套预设与自定义强调色；多标签终端可隐藏到右侧边后台保活。

### ⑤ 局域网 / Tailscale 手机扫码接力

- 在「设置 → 手机扫码接力（局域网 / Tailscale）」生成一次性高熵配对二维码。
- 手机与主机处于同一局域网或同一 Tailnet 时扫码，复用现有 PWA 与鉴权 Cookie 直接接力当前工作台。
- 配对令牌只保存 SHA-256 哈希、短时有效且一次消费；不在日志或文档中记录令牌。

### ⑥ VPS Playwright 实时观察窗

- 在 VPS 工作台右侧 Dock 打开「观察窗」页签，查看 Playwright 驱动的实时浏览器快照与活动指示。
- 观察窗需要宿主机具备 Chromium / Playwright 运行条件，按机器余量决定是否启用；小内存机器默认关闭。
- 观察窗是只读副屏，不替代人工审批；写操作仍需走任务或审批流。

### ⑦ IM（微信 / 飞书 / Telegram）多实例连接

- 在设置中分别创建微信 / 飞书 / Telegram 实例，每实例独立配对、默认引擎、工作区与白名单。
- 聊天中输入 `/pair <配对码>` 完成一次性绑定；主线程与子代理的交互提问会直达来源聊天，直接回答后任务继续。
- 长任务可配合 `/remind` 与 Dot / Muse 主动管家推送进展；IM 频道内不要泄露配对码或令牌。

## Step 3 · 访谈摸底

1. 阅读 [WORKFLOW_INTERVIEW.md](WORKFLOW_INTERVIEW.md)，用**一轮对话**问完 5 个问题：部署偏好与硬件余量；已订阅 CLI 与最紧缺额度；覆盖日常 80% 工作的任务；主要痛点与高危审批红线；重要项目与长任务提醒偏好。
2. 记录用户原话，不推断未说明的 CLI、模型、套餐、域名或服务器。
3. 用户暂不可用时停在本阶段并汇报待确认项，不猜测答案。

## Step 4 · 确认分工与边界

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

## Step 5 · 安装落地与验活

逐项执行，以 PASS/FAIL 汇报并附实际输出行。遇到阻断性失败立即停下，不反复试错。

### ① 安装与启动

- [ ] 已按 Step 1 完成 local 或 vps 路线安装，v1.4.0 版本号与产物一致。
- [ ] 桌面端首次启动选择本机工作台或远程服务器；源码 / 服务端打开 `http://127.0.0.1:18880`。
- [ ] 确认 `HUB_RUNTIME_PROFILE` 与运行形态一致：桌面端自动 `local`，服务器显式 `vps`。
- [ ] `curl -fsS http://127.0.0.1:18880/api/health` 返回健康；`./bin/crewdeck-subagent --list` 可列出引擎。

### ② CLI 驱动、账号并发与费用边界

- [ ] 已确认订阅的驱动均在列且已登录；缺漏时引导用户在内置 PTY 中完成官方登录后重跑。
- [ ] 在「设置 → 模型与账号」核对同渠道账号、单账号并发上限与显式锁号。
- [ ] WorkBuddy 中国站 / 国际站分别核对；Qoder 或 ACP 扩展安装后重新扫描。
- [ ] 自定义 API 渠道在「用量与配额」中核对每日 / 累计费用限额；不得把看板预测描述成自动派单、自动切号或账单事实。
- [ ] 核对「账号每日首次使用自动拉取新模型」开关状态与拉取记录。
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

- [ ] 桌面端确认 PC 伴随代理已连接，并内置 v1.4.0 文件取件能力。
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
- [ ] 创建一个低频率 Dot / Muse 巡检任务，验证定时汇报与主动推送；确认默认 90% 额度保护会在触发时跳过派发。

### ⑧ v1.4.0 体验与运行形态验活

- [ ] 核对 `HUB_RUNTIME_PROFILE=local` 时本机首启「3 步开干引导」、本机文件选择与预览批注可用；`vps` 时服务器选项、出口与观察窗按权限展示。
- [ ] 切换 Default / Linear / Paper 三套视觉主题与强调色，确认明暗模式与移动端无溢出、遮挡。
- [ ] 在 `托管自动（managed_auto）` 模式下发起一个无害任务，确认常规读写放行、越界或高危命令弹出审批卡。
- [ ] 生成局域网 / Tailscale 扫码接力二维码，用手机扫码验证一次性令牌与 Cookie 接力；确认旧令牌失效。
- [ ] 在 VPS 打开 Playwright 观察窗，确认只读快照随任务更新；小内存机器确认默认不启用。
- [ ] 打开多标签终端并隐藏到右侧边，确认后台进程持续运行且可从侧边恢复。
- [ ] 上传一个视频附件，确认单条消息附件合计上限为 200 MiB，超限被拒绝。
- [ ] 核对 AGY 配额页能展示 Google Workspace Team Standard / Premium 或 Teams Quota 窗口（以账号实际套餐为准）。
- [ ] 核对 Dot 任务默认 90% 额度保护阈值可配置，触发时跳过本轮而不影响调度节奏。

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
