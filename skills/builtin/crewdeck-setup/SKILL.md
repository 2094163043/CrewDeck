---
name: crewdeck-setup
description: 在新机器上完成 CrewDeck v1.1.0 的访谈摸底、分工确认、六端接入、官方 ACP Registry / Kimi Code CLI 与 Agent OS 安装验活
tags: [crewdeck, setup, orchestration, agent-os, native-clients, acp-registry, kimi, onboarding]
---

# CrewDeck v1.1.0 自动配置与验活

## 原则

- 严格按「访谈摸底 → 确认分工表 → 安装验活」执行；未获用户明确确认前不改配置。
- 仓库与 Release 统一使用 `https://github.com/2094163043/CrewDeck`。
- 不假设用户未声明的 CLI、模型、套餐或外部服务。
- 凭据、API Key、私人域名、内网 IP 与个人数据不得写入文件、日志或汇报。
- 配额预测只用于规划，账号选择与任务派单由用户显式控制；不提供跨渠道故障转移。
- 官方 ACP 目录同步、CLI 安装与 OAuth 登录均需用户确认后执行；工作台只生成手动安装指引，不代自动安装扩展 CLI。

## 阶段 1：一轮访谈

按 `docs/WORKFLOW_INTERVIEW.md` 一轮问完：

1. 已安装并登录的原生 CLI、自定义 API 渠道与最紧缺额度；是否需要官方 ACP Registry 扩展或 Kimi Code CLI 2.10.0，以及偏好的中国站 / 国际站。
2. 覆盖日常 80% 工作的任务、仓库规模与语言。
3. 主要痛点：上下文、费用、质量、长任务反馈或跨设备使用。
4. 高危审批红线与绝对禁区。
5. 重要项目、长任务提醒渠道，以及 Dot / Muse 定时巡检与主动汇报需求。

## 阶段 2：确认分工与边界

起草 **Role / Model / Owns / Forbidden / Cost & Account Boundary** 表：

- **Hub**：旗舰模型只读拆单、客观验收与终审。
- **Executor**：主力原生 CLI 在 `--allowed-paths` 内施工，使用 `--verify-cmd` 与同侧盲审。
- **Advisor**：仅 `visual_or_tone` / `major_plan_fork` / `rework_arbitration` 三种关口；纯文本 ≤ 3KB、5 小时滚动窗口 3 次；`--advisor-dry-run` 预检，`--advisor-override --advisor-reason` 留痕破格。
- **费用边界**：本机账本、可获取的配额看板与预测、同渠道显式选号 / 锁号；API 渠道可配每日 / 累计费用限额。
- **Agent OS**：按需启用 Meta Muse Spaces、长期记忆、Muse Sentinel 审批与 Webhook / IMAP / 网页盯守 / 接力钩子。
- 把用户红线固定为只读或人工审批。表格呈现后等待明确确认。

## 阶段 3：安装与验活

逐项执行并汇报 PASS/FAIL 与证据行；遇到阻断性失败立即停下。

### 1. 安装启动

- 桌面安装包来自 [GitHub Releases](https://github.com/2094163043/CrewDeck/releases/latest)，内嵌后端；首次选择本机或远程工作台。
- 源码安装：

```bash
git clone https://github.com/2094163043/CrewDeck.git
cd CrewDeck
./start.sh                 # Linux / WSL；Windows: start.bat；macOS: start.command
```

- 确认 `http://127.0.0.1:18880` 可打开。iOS / HarmonyOS 为可选构建，以 Release 实际附件为准。

### 2. 六端与品牌兼容

- 核对 Windows / macOS / Linux 桌面端、Android、iOS、HarmonyOS 与 Web/PWA 的统一连接页。
- 图标统一来自 M4 母版；维护图标用 `python3 clients/scripts/build_icons.py`。
- 修改共享连接资源后运行 `node clients/scripts/sync_connect_assets.mjs`，提交前以 `--check` 验活。
- 不得修改兼容标识：`dev.tailai.client`、Tauri 更新公钥、`window.TailAINative`、`tailai.servers.v1`、`bin/tailai-subagent`。

### 3. 原生驱动与费用边界

```bash
./bin/tailai-subagent --list
```

- 已确认订阅的驱动均在列且已登录；缺漏时由用户在内置 PTY 完成官方登录。
- 在「设置 → 模型与账号」核对账号，需要固定账单或测试时显式锁号。
- API 渠道在「用量与配额」核对每日 / 累计费用限额，不把预测描述成自动派单。

### 4. 官方 ACP Registry 与扩展 CLI

- 打开「设置 → 扩展与自动化 → CLI / ACP 自动发现」，核对内置 **ACP Registry 1.0.0** 快照：官方目录 **47 项**，融合去重后 **36 项 `ext:*` ACP 扩展**。
- 经用户确认后点「同步官方 ACP 目录」（`POST /api/cli-discovery/sync-registry`）；同步失败必须保留上次缓存或内置快照，不清空现有目录。
- 按宿主架构与 ARM64 徽标筛选，只把「终端手动安装」命令复制给用户或在其确认后执行；安装后按该 CLI 官方流程登录 / 授权，再「重新扫描」并启用。
- 启用项应以 `ext:<id>` 出现在选模列表；先用无副作用的 plan 任务验证只读审批，再在一次性工作区用 auto 任务验证限定范围读写与多轮续聊。
- 回退时停用对应扩展并改选内置驱动；不得删除 CLI、凭据或历史会话。核对桌面明暗、iPad 与手机视口无目录行、按钮、安装提示或同步时间裁切。

### 5. Kimi Code CLI 2.10.0 常驻 ACP

- 安装与版本检查：

```bash
npm install -g @moonshot-ai/kimi-code@2.10.0
kimi --version                    # 预期为 2.10.0
```

- 授权二选一：运行 `kimi login` 选择 **kimi.com 中国站**或 **kimi.ai 国际站** OAuth；或在工作台「配置 Kimi 授权」保存原生 API Key。使用环境变量时仅注入 `KIMI_MODEL_API_KEY`、`KIMI_MODEL_BASE_URL`、`KIMI_MODEL_NAME` 等占位配置，严禁回显或落盘真实 Key。
- 核对新版 `.kimi-code` 优先、旧版 `.kimi` 兼容；确认编程模型上下文为 **256K（262,144 Token）**。
- OAuth 或 API Key 配置完成后刷新配额页，核对可获取的 **5h / 7d** 窗口；只记录快照与错误，不把配额展示描述为自动派单或自动切号。
- 常驻 ACP 验活：plan 请求不得写文件或执行写入命令；auto 请求只在一次性工作区完成明确允许的小改动；追加一轮对话验证续聊。连接池应按账号、模型、代理与 CLI 主目录隔离。
- 原生斜杠命令与仅压缩请求允许回退一次性 Kimi CLI；普通对话、plan/auto、思考、用量与续聊应走常驻 ACP。

### 6. 主审子做与顾问位

- 为关键项目准备 `--allowed-paths` 写锁集与 `--verify-cmd`。
- 用无副作用的只读任务验证拆单、写锁排队、客观验收与同侧盲审。
- 三种顾问关口分别预检：

```bash
./bin/tailai-subagent --harness agy --cwd ./repo --mode plan \
  --advisor-gate visual_or_tone "选择视觉方向" --advisor-dry-run --json
./bin/tailai-subagent --harness agy --cwd ./repo --mode plan \
  --advisor-gate major_plan_fork "比较方案分叉" --advisor-dry-run --json
./bin/tailai-subagent --harness agy --cwd ./repo --mode plan \
  --advisor-gate rework_arbitration "判断返工方向" --advisor-dry-run --json
```

### 7. `/relay` 与 `/monitor` 验活

- 输入 `/relay`，验证单上游 / 多路汇合，以及从空白画布自动新建下游会话。
- 核对下游模型经 `resolve_safe_model_choice` 清洗，AGY 占位或失效模型能回退到有效默认值。
- 核对交接包头不超过 1200 字；按需使用 `summary` / `diff_only` / `minimal`。
- 打开 `/monitor`，核对 `GET /api/monitor/snapshot` 返回禁缓存只读快照；监工页写请求应被拒绝。

### 8. Agent OS 验活

- **Spaces**：从无敏感目标创建空间，核对状态卡、清单卡与进展流，并绑定一个测试会话。
- **长期记忆**：新增一条显式偏好并验证跨会话可见；用合成测试串验证敏感内容写入被拒绝，绝不使用真实密钥。
- **Muse Sentinel**：用本地无害动作验证待处理 / 批准 / 拒绝；验活不得真实发信或调用外部写接口。
- **事件连接器**：用户配置后才测试 Webhook、IMAP 只读增量或公开网页盯守；不删除邮件，不在汇报中回显密钥。
- **Dot / Muse**：创建低频率巡检，验证定时唤醒、主动汇报与推送；长任务提醒从用户偏好或 30 分钟阈值开始。

### 9. 安全与隐私审计

```bash
python scripts/privacy_audit.py --root . \
  --forbid 'YOUR_OLD_ACCOUNT' --forbid 'YOUR_PRIVATE\.DOMAIN' --forbid 'PRIVATE_IP_REGEX'
```

退出码 0 且零命中才算通过。发布前同时核对 Release 产物、`SHA256SUMS.txt` 与上一版本备份；蓝绿部署用 `./scripts/bluegreen_deploy.sh --status` / `--rollback` 查状态与回滚指引。

## 最终汇报

提供验活表：安装、六端连接、CLI 驱动、官方 ACP Registry 同步与扩展回退、Kimi Code CLI 2.10.0 常驻 ACP、费用边界、主审子做、顾问位、`/relay`、`/monitor`、Spaces、长期记忆、动作审批、事件连接器、主动管家、隐私审计的 PASS/FAIL 与证据。注明仍需用户手动完成的安装、登录、手机配对、外部服务配置或可选平台构建。
