# CrewDeck Workflow Interview · 一轮摸底清单

[← 返回 README](../README.md) · [Agent 启动协议](AGENT_START.md) · [完整文档](GUIDE_zh_CN.md)

---

本清单用于配置前的单轮访谈。AI Agent 必须一轮问完以下 5 题，得到回答后再起草分工与边界表；不得跳题，也不得假设用户未声明的订阅。

The agent asks all five questions in one round, then drafts the crew table. No subscription is assumed.

## 5 个摸底问题

1. **订阅与额度**：本机已安装并登录哪些原生 CLI（`claude`、`codex`、`agy`、`dsh`、`droid`、`pi`、`kimi`、`glm`、`workbuddy`、`muse`、`openclaw`）？是否有自定义 OpenAI / Anthropic API 渠道？哪个订阅最稀缺，哪个余量最多？
2. **日常任务**：覆盖 80% 工作的任务是什么（修 bug、功能迭代、重构、文档 / 数据、UI 调整、全仓审查）？典型仓库规模与语言？
3. **主要痛点**：切会话丢上下文、额度不足、产出不可信、长任务无反馈、跨设备不方便，还是其他问题？
4. **审批红线**：哪些动作必须先获明确批准（生产发布、数据库变更、删数据、改 CI、对外发信、产生费用）？哪些动作绝对禁止？
5. **项目与主动提醒**：当前最重要的 1~3 个项目在哪里？长任务提醒走 Telegram / 微信 / 飞书还是其他已配置渠道？是否需要 Dot / Muse 定时巡检、主动汇报和「跑完推我」？

## 能力映射

| 访谈信号 | 映射能力 | 分工与边界 |
| :--- | :--- | :--- |
| 最稀缺的旗舰订阅 | Hub 中枢主审 | 只读拆单与客观验收；看板与预测辅助规划，不承诺按配额自动派单 |
| 余量最充裕的主力订阅 | Executor 执行小队 | 在 `--allowed-paths` 写锁内施工，`--verify-cmd` 验收，同侧盲审；同渠道账号显式选择 / 锁定 |
| 视觉定调、重大方案分叉、返工卡壳 | Advisor 顾问位 | 分别使用 `visual_or_tone`、`major_plan_fork`、`rework_arbitration`；纯文本 ≤ 3KB，5 小时 3 次，可预检或留痕破格 |
| 长任务与跨会话切换 | 新版 `/relay` | 可新建空白下游会话，支持多路汇合、安全模型兜底与 1200 字交接包头 |
| 需要随时查看进度 | `/monitor` | 只读副屏监工，快照禁缓存，写请求被拒绝 |
| 项目目标与结构化进展 | Meta Muse Spaces | 状态 / 指标 / 清单 / 进展流 / 摘要 / 网页盯守卡片，绑定会话与空间上下文 |
| 明确偏好与既定规则 | 长期记忆 | 全局 / 工作区 / 空间作用域；敏感凭据写入拒绝、使用时过滤 |
| 外部副作用 | Muse Sentinel | 邮件、Webhook、外部 IM、高危命令、表单提交先审批后执行 |
| 外部事件驱动 | 事件连接器 | Webhook、只读增量 IMAP、公开网页盯守、接力钩子；密钥隔离与脱敏 |
| 定时巡检与主动汇报 | Dot / Muse 主动管家 | 常驻计划任务、到点唤醒、主动推送与轮末热缓存预压缩 |
| 自定义 API 渠道 | 费用限额 | 每日 / 累计费用上限，达到配置限额后停止请求；不跨渠道自动切换 |
| 高危红线 | 审批策略 | 固定只读规划或人工审批，不擅自交给执行小队 |
| 多设备使用 | 六端 + Web/PWA | Windows / macOS / Linux / Android / iOS / HarmonyOS 与 PWA 共用连接页 |

## 产出约定

访谈产出是一份待确认的分工表，列为 **Role / Model / Owns / Forbidden / Cost & Account Boundary**，并可附上 Spaces、长期记忆、审批、事件连接器与主动管家的最小配置建议。

把表格交给用户明确确认后，才进入 [AGENT_START.md](AGENT_START.md) 的安装验活阶段。文档与配置中不得出现真实凭据、私人域名或内网地址。
