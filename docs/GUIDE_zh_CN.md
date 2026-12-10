# TailAI Hub 完整使用与架构文档

[← 返回中文主页](../README_zh_CN.md) · [English Documentation](GUIDE.md)

---

## 支持的原生 AI CLI 与接入方式

TailAI Hub 不重写模型协议，也不把官方 CLI 的能力裁剪成一组聊天接口。工作台发现本机 CLI 后，直接启动对应的官方原生进程；你在终端里登录的账号、订阅配额、工具链、MCP、Skills、插件和斜杠命令继续由该 CLI 自己管理。命令行子代理也走同一条原生驱动链路。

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
| `workbuddy` | WorkBuddy | `command -v workbuddy && workbuddy --version` | 复用 WorkBuddy 登录状态；支持多站点账号与临期积分优先消耗 |
| `muse` | Meta Muse | `command -v muse && muse --version` | 复用 Muse 原生登录与配置 |
| `openclaw` | OpenClaw | `command -v openclaw && openclaw --version` | 复用 OpenClaw 原生智能体配置与工具链 |
| 自定义渠道 | OpenAI / Responses / Anthropic API | 在工作台「设置 → 模型与账号」添加 | 不依赖原生 CLI；填写 Base URL、协议类型、模型与 API Key，适合自建网关或纯 API 账户 |

检测命令只用于确认可执行文件已进入 `PATH`。工作台还会识别版本、登录状态和账号目录；在终端或自动化环境里，可用下面的命令直接查看 Harness 当前能调度哪些原生引擎：

```bash
./bin/tailai-subagent --list
```

**凭证与多账号规则：**

- 已登录 CLI 直接复用终端凭据，不需要把 Key 再交给网页。
- 未登录时，点选模浮层里的「去授权」，在内置 PTY 原生终端中扫码、OAuth 或配置 Key；纯 SSH 环境可用 `./bin/dsh-auth`。
- 在「设置 → 模型与账号」中添加同引擎账号，为每个账号单独完成原生登录或绑定 API 渠道。
- 默认开启额度耗尽自动切号，只在同引擎、同站点的已登录账号之间切换，并保持当前模型与思考深度。
- 积分制渠道可开启「即将到期积分优先」；需要固定账单或隔离测试时，可手动锁定账号，锁定后不会被自动切号覆盖。

## 完整使用说明（5 分钟上手）

### 步骤 1：安装与启动

**推荐：直接安装桌面版**

从 GitHub Releases 下载 Windows `.exe`、macOS `.dmg` 或 Linux `.AppImage` / `.deb` 安装包。桌面安装包已内嵌独立后端引擎，无需预装 Python 或配置 Tailscale；首次启动可一键选择「本机工作台」或连接远程 VPS，之后启动自动进入已选工作台。

**源码运行：跨平台一键启动（自动配置虚拟环境并打开浏览器）**

- Windows：双击仓库根目录的 `start.bat`（或命令行运行 `start.bat`）。
- macOS：双击 `start.command`（或终端运行 `./start.command`）。
- Linux / WSL：终端运行 `./start.sh`。

启动脚本会自动创建或更新 `.venv`、安装依赖并打开 `http://127.0.0.1:18880`。

**高级用户：手动配置虚拟环境**

要求 Python 3.11+。原生 CLI 按需安装至少一个；暂时不装 CLI 也可以先启动工作台，再配置自定义 API 渠道。

```bash
git clone https://github.com/2094163043/tail-ai-hub.git
cd tail-ai-hub

python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt

# 如果修改了 static/src/ 前端源码，先重新构建静态包
# node scripts/build_app_js.mjs

python app.py
```

浏览器打开 <http://127.0.0.1:18880>。首次进入是空工作台：新建工作区、选引擎、输入任务即可。Windows PowerShell 下激活虚拟环境用 `.venv\Scripts\Activate.ps1`。

### 步骤 2：接入与管理你的 AI CLI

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
cd tail-ai-hub
./bin/dsh-auth                 # 交互式输入或更新 DEEPSEEK_API_KEY
./bin/dsh-auth --status        # 查看是否已配置，不明文显示完整 Key
```

凭据写入 `~/.dsh/.credentials.yaml`，文件权限为 `0600`。

**添加同引擎多账号：**

1. 打开「设置 → 模型与账号」，选择引擎。
2. 点「添加账号」，填写备注，例如「工作账号」或「测试账号」。
3. 在新增账号的原生目录中完成登录，或选择 API Key / 网关接入并填写对应渠道。
4. 需要固定账号时点「锁定」；恢复自动调度时点「自动（推荐）」。

### 步骤 3：工作台日常用法

**选择工作目录。** 点击工作区选择器后，可以逐层进入子目录、新建子目录；桌面客户端也可以唤起操作系统原生目录选择框。Hub 只把最终选定的目录作为 CLI 工作目录，不会把整个文件系统默认开放给模型。

**底栏单浮层切换运行参数。** 模型、思考深度和执行模式放在同一个浮层里：

| 模式 | 行为 | 适用场景 |
| :--- | :--- | :--- |
| `读写执行` | 主 CLI 直接修改文件、运行命令 | 明确的修复、重构与自动化任务 |
| `只读规划` | 强制只读巡检出方案，确认后一键批准执行 | 先看改动范围、风险评估与实施步骤 |
| `主审子做` | 主模型只读拆解与核验，执行委派给子代理 | 多文件、跨引擎、需要独立验收的复杂改动 |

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

### 步骤 4：命令行工具用法

以下命令都在仓库根目录执行，可直接用于终端、SSH 或自动化脚本。

#### `./bin/tailai-subagent`：跨引擎派单

```bash
# 查看本机可用 CLI、账号与默认模型
./bin/tailai-subagent --list

# 只读规划：让 Codex 先审查方案，不修改文件
./bin/tailai-subagent --harness codex --cwd ./repo --mode plan \
  "审查 src/cache 的并发与过期策略，列出实施风险"

# 读写派单：让 Claude 按方案改代码、补测试并运行验证
./bin/tailai-subagent --harness claude --cwd ./repo --mode auto \
  "实现已确认的缓存修复，补单测并跑通" \
  --allowed-paths src/cache,tests/test_cache.py --json

# 审查指定 run 的净 Diff；run_id 来自上一条 JSON 输出的 run_id 字段
./bin/tailai-subagent --inspect <run_id>

# 在原会话上打回续跑，保留已有上下文
./bin/tailai-subagent --resume <run_id> --mode auto \
  "审查指出缺少过期边界测试，请补齐并重新验证"

# 把任务从标准输入交给子代理，便于脚本组合
printf '%s\n' "总结当前目录的模块边界" | \
  ./bin/tailai-subagent --harness codex --cwd ./repo --mode plan --json
```

常用参数：

- `--harness`：原生引擎，如 `claude`、`codex`、`agy`、`dsh`、`pi`。
- `--cwd`：子代理工作目录。
- `--mode auto|plan`：读写执行或只读规划；工作台内部还可使用 `delegate` 主审模式。
- `--allowed-paths`：逗号分隔的相对路径或文件，限定写入范围并参与并发锁。
- `--model` / `--effort`：指定模型与思考深度。
- `--json`：输出包含 `run_id`、变更摘要、Diff 摘要和自述的结构化结果。
- `--inspect <run_id>`：查看该次运行的净 Diff；可加 `--file <path>` 只看单个文件。
- `--resume <run_id>`：回到原运行会话继续整改。

#### `./bin/tailai-cli-monitor`：步级运行监控

```bash
# 列出最近会话，附上下文窗口、缓存命中与异常数
./bin/tailai-cli-monitor --list --limit 15

# 按工作台 thread_id 查看逐步 Token、TTFT、TPS 与工具调用
./bin/tailai-cli-monitor --thread <thread_id>

# 按原生引擎会话 ID 查看诊断
./bin/tailai-cli-monitor --engine codex --session <native_session_id>

# 只输出 JSON，方便监控脚本采集
./bin/tailai-cli-monitor --thread <thread_id> --json

# 切到同引擎下一个可用备用账号
./bin/tailai-cli-monitor --switch-next workbuddy
```

#### `./bin/dsh-auth`：终端配置 DeepSeek CLI

```bash
./bin/dsh-auth            # 输入 / 更新 / 清除 DeepSeek API Key
./bin/dsh-auth --status   # 只查看配置状态与凭据文件位置
```

#### `./scripts/bluegreen_deploy.sh`：VPS 双槽蓝绿发布

```bash
# 首次从单实例迁到双槽：确认会话与队列为空，在维护窗口执行
./scripts/bluegreen_deploy.sh --bootstrap

# 日常发布：启动空闲槽、切流并开始排空旧槽
./scripts/bluegreen_deploy.sh

# 日常发布并等待旧槽排空退出
./scripts/bluegreen_deploy.sh --wait

# 查看当前主槽、旧槽状态与暂停队列
./scripts/bluegreen_deploy.sh --status

# 打印回滚操作指引；脚本不会自动覆盖当前源码或删除数据
./scripts/bluegreen_deploy.sh --rollback
```

蓝绿脚本会按 systemd 状态执行操作，需要相应主机的服务管理权限。发布前先备份源码与数据，并确认新版本已通过语法检查和健康检查。

## 两种打开方式 · 一套工作台

同一份代码，两种部署方式：在自己的电脑上当日常工具，或者放到常在线的主机上当远程中枢。数据格式、界面、客户端一致，随时可以搬家。

| | **打开方式 A：个人电脑本机** | **打开方式 B：VPS / 实验室主机** |
| :--- | :--- | :--- |
| **一句话定位** | 原生 AI CLI 的统一图形工作台 | 7×24 跨端远程 AI 中枢 |
| **前置条件** | 无需 VPS、域名、Tailscale | 一台常在线主机（1 核 2 G 起步）+ 可选域名 |
| **启动方式** | `python app.py`，打开 `127.0.0.1:18880` | systemd 常驻，反代到固定入口 `18880` |
| **访问入口** | 本机浏览器 | Tailscale 内网免登 / 公网密码，双模鉴权 |
| **升级体验** | 重启进程 | 蓝绿双槽排空，无感发布 |
| **跨端能力** | 本机浏览器 | 手机 PWA + 六端原生客户端 + IM 双向遥控 |
| **网络出口** | 本机直连或自定义代理 | Fail-Closed 多出口路由，按引擎 / 会话分流 |
| **适合谁** | 想把 Claude Code、Codex、AGY 等 CLI 收进一个图形界面的人 | 想让长任务在关机后继续跑、随时用手机接手的人 |

> 从 A 迁到 B 不需要重装：把 `data/` 目录和 `deploy/systemd/` 中的相关单元带过去，入口端口保持 `18880` 不变即可。客户端地址统一填 `http://127.0.0.1:18880` 或你的服务器入口，例如 `https://hub.example.com`。

### VPS 3 步自建跨端网页版

#### 第 1 步：在 Linux 主机拉起服务（监听 `127.0.0.1:18880`）

- **方式 A（推荐，直接调用宿主机 `claude` / `codex` / `agy` 等原生 CLI）**：

```bash
git clone https://github.com/2094163043/tail-ai-hub.git
cd tail-ai-hub
./start.sh
```

长期常驻可配合 `deploy/systemd/` 单元与 `./scripts/bluegreen_deploy.sh --bootstrap` 开启双槽蓝绿无感发布。

- **方式 B（Docker 一键启动，适合隔离环境与 API 渠道）**：

```bash
git clone https://github.com/2094163043/tail-ai-hub.git
cd tail-ai-hub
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

## 系统架构

<img src="images/architecture.svg" alt="TailAI Hub 三栏系统架构：多端接入层、控制面、原生 CLI 执行与安全出口层" width="100%" />

| 层级 | 职责 | 关键点 |
| :--- | :--- | :--- |
| **多端接入层** | 浏览器、手机 PWA、六端原生客户端、IM 机器人、命令行 Harness | 共用会话、配对与权限边界 |
| **TailAI Hub 控制面** | 会话与线程、任务队列、写锁、租约与恢复、用量账本、配对与权限 | 本机单实例，或 VPS 上的蓝绿双槽；固定入口由路由持有 |
| **原生 CLI 执行与安全出口层** | 启动本机官方 CLI 进程，或连接自定义 API 渠道 | CLI 自己管理 OAuth、工具链、MCP、Skills 与插件；上游出口策略 Fail-Closed |

数据流可以概括成四步：任一端发起请求 → 固定入口 `18880` 的路由按 `thread_id` 选择槽位 → Hub 启动对应原生 CLI 子进程，工具调用与流式输出经 `/ws/events` 回传 → 上游请求按出口规则发出，Token 与费用写入本机账本。

```text
                      ┌──────────────────────┐
 Caddy / tailscale ──▶│  router  :18880      │  固定入口，切槽在这里发生
                      └───────┬───────┬──────┘
                     blue     │       │     green
                  :18881 ─────┘       └───── :18882
                  :18891 出口代理           :18892 出口代理
```

蓝绿两槽都只监听回环，Caddy 与 `tailscale serve` 永远只指向 `18880`。发布时新槽先起，路由切流，旧槽排空后以状态码 0 退出并保持停止；在跑的任务不会被 restart 打断。

## 七大核心场景

下面七个场景都来自真实使用路径，每节配界面实拍和可以直接复制的命令或配置。

### 1. 多引擎 CLI 工作台：一个窗口，上下文不断线

左侧按工作区把会话分组，点开就回到上次的现场；中间是统一的对话区，思考生成时展开，正文出现后自动折叠，展开后可查看完整 Markdown 与步骤时序。工具调用按执行顺序排列，子代理分段折叠，代码块带高亮；底栏显示真实上下文占用、当前账号与出口。

原生插件中心集中管理 AGY、Codex、Pi 的插件安装、启停、校验与多账号同步，不另起一套插件运行时。终端里的官方 CLI 与工作台读取同一份原生配置。

图中的会话正在排查 `src/cache/order_cache.py` 的缓存击穿：Claude 给出定位与修复建议，两个子代理卡片并排展示执行进度，底栏是 `44.7k / 272k` 与 `本机直连`。此时把引擎切到 AGY，历史消息、文件引用与待办会一并带过去，新引擎接着往下做，不用重述背景。

对话里引用的本机图片会渲染成缩略图卡片，点击打开灯箱查看原图：服务端按 `480 / 960 / 1600` 三档转成 WebP，读取前校验路径白名单、扩展名与文件头魔数；`/tmp` 下的临时图片在回复落库前自动快照，重启后仍能打开。

![亮色主工作台：工作区分组、代码排查、双子代理卡片与跨引擎接力](images/01-workbench-light.png)

```bash
# 本机启动后，固定入口就是唯一地址
open http://127.0.0.1:18880        # macOS
xdg-open http://127.0.0.1:18880    # Linux / WSL2

# 查看当前 Harness 可调度的原生引擎
./bin/tailai-subagent --list
```

### 2. 「主审子做」：跨引擎并行派单，步级轨迹可审计

长任务最怕黑盒。TailAI Hub 把一次复杂改动拆成「一个引擎主审、多个引擎执行」：主审负责定方案和验收，子代理各自在独立工作区里动手，每一步工具调用、每一次文件写入都留在轨迹里。

图里是暗色模式下的子代理详情抽屉：Codex 以主审身份拆解任务，右侧列出逐个工具步骤，底部给出 `修改 2 个文件 (+46 / -12)` 和红绿统一的 Diff，谁改了什么一眼可查。执行过程按子代理分段折叠，需要时展开查看完整步骤、思考时序与写锁等待状态。

![暗色模式与子代理执行详情抽屉：步级轨迹和统一 Diff](images/02-subagent-drilldown-dark.png)

```bash
# 主审：只读规划，先出方案和风险清单
./bin/tailai-subagent --harness codex --cwd ./repo --mode plan \
  "审查 src/cache 的缓存击穿修复方案，列出并发与过期策略的风险点"

# 子做：限定写入范围，按审查意见落地实现
./bin/tailai-subagent --harness claude --cwd ./repo --mode auto \
  "按上一步的审查意见实现修复，补单测并跑通" \
  --allowed-paths src/cache,tests/test_cache.py --json
```

### 3. 用量账本：上下文、缓存命中率与成本全部透明

每次请求的输入输出 Token、缓存命中量、按模型单价折算的等效费用都会落进本机账本，按天聚合，按模型拆分。顶部是 7 天总览：`183.20M` tokens、缓存命中率 `88.4%`、等效 API 价值 `$186.45`；下方是柱线趋势与模型服务消耗分布。

配合 5 小时限额、周限额与重置倒计时，能提前判断今天还能不能跑完一个大任务；对话底栏显示当前会话真实占用，比如 `44.7k / 272k`，不是一个笼统的百分比。逐步耗时、TTFT（首 Token 时间）与 TPS（每秒生成 Token 数）可在运行监控中查看。

账本读取按 `usage_revision` 水位缓存，后台用 WAL PASSIVE 检查点摊平写入开销，接口默认走 orjson 快速编码：跨进程写入的终态用量会立即刷新，流式中间态不会反复触发重算。

![用量与配额页：7 天趋势、缓存命中率与模型消耗分布](images/03-usage-analytics.png)

```bash
# 账本就在本机数据目录里，随 data/ 一起备份即可
sqlite3 "$(ls data/*.db | head -n1)" ".backup 'backup/usage-$(date +%F).db'"

# 从终端查看最近会话的窗口与缓存情况
./bin/tailai-cli-monitor --list --limit 15
```

### 4. 多出口路由：按引擎 / 会话选线路，Fail-Closed 防裸连

不同引擎、不同项目对网络的要求不一样。出口页把选择做成显式开关：开启代理保护后，一旦选定出口不可用，请求直接失败并提示，不会悄悄回落到直连——这就是 Fail-Closed。图中「代理保护已启用」的提示、智能路由、本机直连 `12ms`、自定义 SOCKS5 出口 `38ms`，都在同一个弹窗里完成切换。

![AI 出口路由弹窗：代理保护、智能路由与自定义 SOCKS5 出口](images/04-settings-exits.png)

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

三个通道可以同时开，各自独立配对。配对码一次性有效，输入 `/pair` 即完成绑定；之后在聊天窗口里发指令，和在工作台里输入等价：新建会话、切换线程、停止任务都能做，长任务的完成提醒也会回到同一个对话。

图中三个通道均已启用（`3/3`），配对码 `739184` 正在等待 `/pair 739184` 完成绑定，下方可以预设默认引擎、默认工作区和权限模式，避免每次从手机发起都要重新选。

![IM 通道设置：个人微信、飞书、Telegram 与一次性配对码](images/05-im-channels.png)

```text
/pair 739184                绑定当前聊天（一次性配对码，过期作废）
/new 修复订单缓存击穿         新建会话并直接下达任务
/threads                    列出最近会话
/use 7f3a                   切到指定会话继续
/stop                       停止当前任务
```

### 6. 手机 PWA 与六端客户端：同一份会话，换个屏幕继续

手机端不是缩水版：多轮对话、子代理分段卡片、代码高亮、流式输出都在，底部输入区固定且输入框字号不小于 `16px`，iOS 聚焦时不会把页面放大。Windows、macOS 与 Linux 桌面客户端附带 PC Bridge，可以直接桥接本机工作区，远程发起、本机执行。

<table>
  <tr>
    <td width="260" align="center" valign="top">
      <img src="images/06-mobile-pwa.png" width="240" alt="手机 PWA 实拍：多轮对话、子代理卡片与代码高亮" />
    </td>
    <td width="540" align="center" valign="top">
      <img src="images/07-client-connect.png" width="520" alt="六端统一客户端连接页：多服务器档案与连接排查" />
    </td>
  </tr>
</table>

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

## 环境变量

| 变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `HUB_HTTP_HOST` | `127.0.0.1` | 监听地址，公网部署保持回环交由反向代理 |
| `HUB_HTTP_PORT` | `18880` | 服务端口（单实例直启或蓝绿单槽配置） |
| `HUB_APP_ROOT` | 项目根目录 | 应用与 `data/` 存储根目录 |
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
2. **控制面只对回环开放**：`/internal/runtime-status`、`/internal/drain`、`/__router__/*` 仅接受本机直连，并用 `ss --cgroup` 校验套接字归属，代理转发一律拒绝。
3. **Fail-Closed 出口**：选定代理不可用时请求失败并明确报错，不会静默回落到直连，避免真实来源暴露。
4. **一次性配对**：IM 绑定使用短时效配对码，绑定成功即失效；解绑后旧会话立即失去控制权限。
5. **0600 控制面令牌**：`data/runtime/control.token` 以原子方式创建，权限固定为 `0600`；内部切流、排空与状态接口同时校验回环来源和 `X-TailAI-Control-Token`。
6. **会话写入有边界**：浏览器写请求校验同源 `Origin` / `Sec-Fetch-Site`，请求体有上限，退出登录强制 POST；原生 CLI 的工具执行仍受所选权限模式与子代理写锁约束。
7. **数据留在本机**：会话、附件、用量账本全部落在本地 SQLite 与数据目录，不上传任何第三方分析服务；各 CLI 自己的遥测行为仍由对应官方 CLI 控制。
8. **`auth_sessions` 跨槽即时下线**：登录会话写入共享数据库并带 `auth_version`；修改密码、退出登录或撤销会话会提升版本，蓝绿两槽都拒绝旧 Cookie，避免切槽后旧登录继续有效。
9. **PC Bridge 单设备令牌锁定**：每台桌面设备绑定独立 `host_id` 与令牌，令牌只保存散列；同一设备重复连接或身份不一致会被拒绝，重绑前旧令牌不可继续使用。
10. **WS Origin 精确校验**：浏览器 WebSocket 要求协议、主机、端口与请求目标精确同源；无 `Origin` 的连接只允许非浏览器本机工具，避免跨站劫持事件流。
11. **初始密码阅后即焚**：公网密码模式首次启动时生成一次性初始密码，写入权限为 `0600` 的 `data/initial_admin_password.txt`；首次成功认证后立即销毁，不再保留明文副本。
12. **密钥不落仓库**：模型密钥沿用各 CLI 自己的凭据文件或加密存储，Hub 不把凭据复制进日志；日志与错误页会对令牌和敏感路径做脱敏。

## 目录结构

```text
tail-ai-hub/
├── start.bat                  # Windows 一键启动：自动配置环境并打开浏览器
├── start.command              # macOS 一键启动：自动配置环境并打开浏览器
├── start.sh                   # Linux / WSL 一键启动：自动配置环境并打开浏览器
├── app.py                     # 应用入口：启动、路由挂载、生命周期
├── router.py                  # 固定入口路由：切槽、粘性转发、排空重试
├── bin/
│   ├── tailai-subagent        # 跨引擎只读规划 / 读写派单 / 审查 / 续跑
│   ├── tailai-cli-monitor     # 原生 CLI 步级与会话诊断
│   └── dsh-auth               # DeepSeek Harness 终端 Key 配置向导
├── clients/                   # 六端原生客户端、共享连接页与 PC Bridge
├── modules/                   # 原生 CLI 驱动、会话、队列、写锁、用量、出口、配对等模块
├── static/                    # 零框架前端：工作台、用量页、设置页、PWA
├── scripts/
│   ├── build_app_js.mjs       # 从 static/src/ 构建静态前端包
│   └── bluegreen_deploy.sh    # 引导、发布、状态与回滚指引
├── deploy/systemd/            # router 与双槽模板单元
├── tests/                     # 租约、鉴权、切流、用量、子代理与客户端测试
├── images/               # README 与架构文档配图
└── data/                      # 运行时生成：SQLite、会话、账本、控制令牌
```

## MIT 开源协议

本项目基于 [MIT License](../LICENSE) 开源，可自由用于个人与商业场景，保留版权与许可声明即可。

如果它帮你把终端里的几个 AI CLI 收进了一个工作台，欢迎点个 Star，也欢迎提 Issue 说说你的使用场景。
