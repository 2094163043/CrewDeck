# CrewDeck Agent Start Protocol · 三阶段自动配置协议

[← 返回 README](../README.md) · [English](../README.md) · [访谈清单](WORKFLOW_INTERVIEW.md) · [内置技能](../skills/builtin/crewdeck-setup/SKILL.md)

---

本协议供 AI Agent 在新机器上配置 CrewDeck。三个阶段严格按序执行：**访谈摸底 → 确认分工表 → 安装落地与验活**。未获用户明确确认前，不得假设订阅或修改配置。

This is the executable protocol for setting up CrewDeck on a new machine: **interview → confirm crew table → install and verify**. Never invent a subscription or change configuration before the crew table is explicitly confirmed.

## 阶段 1 · 访谈摸底

1. 阅读 [WORKFLOW_INTERVIEW.md](WORKFLOW_INTERVIEW.md)，用**一轮对话**问完 5 个问题：已订阅 CLI 与最紧缺额度；覆盖日常 80% 工作的任务；主要痛点；高危审批红线；重要项目与长任务提醒偏好。
2. 记录用户原话，不推断未说明的 CLI、模型或套餐。
3. 用户暂不可用时停在本阶段并汇报待确认项，不猜测答案。

## 阶段 2 · 确认分工与边界

按访谈结果起草下表，模型必须来自用户实际订阅：

| 角色 | 模型 | 职责 | 禁区 | 费用与账号边界 |
| :--- | :--- | :--- | :--- | :--- |
| Hub（中枢主审） | 用户旗舰模型 | 只读拆单、客观验收、终审 | 自己写文件 | 本机用量账本、可获取的配额看板与预测；显式选号 / 锁号，不承诺自动派单或自动切号 |
| Executor（执行小队） | 用户主力 CLI | `--allowed-paths` 内并行施工、`--verify-cmd`、同侧盲审 | 锁外路径、给自己打分 | 同渠道账号显式选择；API 渠道可配每日 / 累计费用限额 |
| Advisor（顾问位） | 用户顶级模型 | `visual_or_tone` / `major_plan_fork` / `rework_arbitration` | 工具与文件 | 纯文本 ≤ 3KB、5 小时滚动窗口 3 次；`--advisor-dry-run` 预检，`--advisor-override --advisor-reason` 留痕破格 |

同时确认：

- 用户红线类别固定为只读规划或人工审批，执行小队不得擅自承接。
- 需要主动巡检 / 汇报时，记录 Dot 或 Muse 的任务频率、目标会话与推送渠道。
- 需要长期记忆时，只记录显式偏好与既定规则，不记录凭据。
- 需要外部事件时，记录 Webhook / IMAP / 网页盯守的目标与最小权限；不在文档中填写密钥或私有地址。

完整呈现表格并等待用户明确确认；用户要求调整时，修订后重新确认。

## 阶段 3 · 安装落地与验活

逐项执行，以 PASS/FAIL 汇报并附实际输出行。遇到阻断性失败立即停下，不反复试错。

### ① 安装与启动

- [ ] 从 [GitHub Releases](https://github.com/2094163043/CrewDeck/releases/latest) 安装桌面端 / Android 等对应包，或克隆源码运行。
- [ ] 桌面端首次启动选择本机工作台或远程服务器；源码启动打开 `http://127.0.0.1:18880`。

```bash
git clone https://github.com/2094163043/CrewDeck.git
cd CrewDeck
./start.sh                 # Linux / WSL；Windows: start.bat；macOS: start.command
```

桌面包内嵌后端，免装 Python 与 Tailscale；源码运行要求 Python 3.11+。iOS / HarmonyOS 为可选 Release 构建，以实际附件为准。

### ② CLI 驱动与费用边界

```bash
./bin/tailai-subagent --list
```

- [ ] 已确认订阅的驱动均在列且已登录；缺漏时引导用户在内置 PTY 中完成官方登录后重跑。
- [ ] 在「设置 → 模型与账号」核对同渠道账号；需要固定账单或测试时显式锁号。
- [ ] 自定义 API 渠道在「用量与配额」中核对每日 / 累计费用限额；不得把看板预测描述成自动派单或自动切号。

### ③ 主审子做与顾问位

- [ ] 关键项目准备 `--allowed-paths` 写锁集与 `--verify-cmd` 测试命令（如 `pytest -q` / `npm test`）。
- [ ] 用只读、无副作用的任务验证主审子做与同侧盲审。
- [ ] 顾问位三种枚举各做一次 `--advisor-dry-run` 预检，确认不消耗名额：

```bash
./bin/tailai-subagent --harness agy --cwd ./repo --mode plan \
  --advisor-gate visual_or_tone "选择更克制的视觉方向" --advisor-dry-run --json
./bin/tailai-subagent --harness agy --cwd ./repo --mode plan \
  --advisor-gate major_plan_fork "比较两套方案的成本与风险" --advisor-dry-run --json
./bin/tailai-subagent --harness agy --cwd ./repo --mode plan \
  --advisor-gate rework_arbitration "判断返工方向" --advisor-dry-run --json
```

- [ ] 向用户说明破格参数是 `--advisor-override`，原因必须通过 `--advisor-reason` 记录。

### ④ `/relay` 与 `/monitor` 验活

- [ ] 在上游运行或空白画布输入 `/relay`，选择单上游或多路汇合，验证可自动新建空白下游会话。
- [ ] 核对下游继承模型经过 `resolve_safe_model_choice` 清洗；AGY 占位或失效模型应回退到有效默认值。
- [ ] 核对自动交接包头不超过 1200 字；按需选择 `summary` / `diff_only` / `minimal`。
- [ ] 打开 `/monitor`，确认 `GET /api/monitor/snapshot` 返回只读快照，且监工页发起的写请求被拒绝；不得把副屏当控制台使用。

### ⑤ Agent OS 与主动管家

- [ ] 从 benign 目标创建 Meta Muse Space，核对状态卡、清单卡与进展流可展示，并可绑定一个测试会话。
- [ ] 新增一条不含敏感信息的长期偏好，确认跨会话可见；用明显的合成测试串验证敏感写入被拒绝，不使用真实密钥。
- [ ] 创建 Muse Sentinel 审批单时只使用本地无害动作，核对待处理 / 批准 / 拒绝流程；不要在验活中真实发信或调用外部写接口。
- [ ] 若用户配置了事件连接器，先做 Webhook / IMAP / 网页盯守的测试或小范围只读验证；IMAP 只读增量，不删除邮件。
- [ ] 创建一个低频率 Dot / Muse 巡检任务，验证定时汇报与主动推送；长任务提醒阈值按用户偏好设置，常用起点为 30 分钟。

### ⑥ 安全与审计

- [ ] 红线类别保持只读 / 人工审批；未确认的外部动作一律不执行。
- [ ] 分享或发布前运行隐私审计，退出码 0 才算通过：

```bash
python scripts/privacy_audit.py --root . \
  --forbid 'YOUR_OLD_ACCOUNT' --forbid 'YOUR_PRIVATE\.DOMAIN' --forbid 'PRIVATE_IP_REGEX'
```

### ⑦ 最终验活清单

向用户汇报一张表：每项 PASS/FAIL、证据行，以及仍需用户手动完成的事项（CLI 登录、手机 IM 配对、可选 iOS / HarmonyOS 构建、服务器 HTTPS 配置等）。

## 硬性红线

- 不把凭据、API Key、私密域名、内网 IP 或个人数据写入文件、日志或汇报。
- 不修改配置工作区之外的文件；不执行未获明确批准的高危动作。
- 配额预测只用于规划，账号选择与任务派单由用户显式控制；不提供跨渠道故障转移。
- `bin/tailai-subagent`、`dev.tailai.client`、Tauri 更新公钥、`window.TailAINative`、`tailai.servers.v1` 保持兼容，不得擅自改名。
