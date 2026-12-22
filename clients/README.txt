CrewDeck 多端统一客户端 Monorepo（v1.4.4）
==========================================

**桌面安装包（Windows .exe / macOS .dmg / Linux .AppImage）内嵌独立 CrewDeck Hub 后端引擎，无需预装 Python 或配置 Tailscale。首次启动先显示本机 / 远程连接选择页：第 1 步必选「使用本机工作台」或「连接远程服务器」，并确保至少登录 1 个 CLI 引擎或配置 1 个自定义 API 渠道；第 2 步进入工作台后可跳过「推荐设置向导」，之后随时在设置页重新打开。后续启动沿用已选档案，也可从托盘「切换工作台（本机 / 远程）」；退出客户端时自动回收内置引擎及其子进程。**

本仓库包含共享桥接契约、统一连接页、Tauri v2 桌面壳、本机桥接伴随代理、Android / iOS / HarmonyOS 原生壳与 tag 发布流水线。六端共用 shared/ 资产；仓库已托管在 GitHub，发版与打 tag 命令见下文。

六端架构与目录
--------------

clients/
├── shared/
│   ├── bridge-contract/          六端 window.TailAINative v1 契约、垫片与说明
│   ├── connect-ui/               唯一连接页与本机启动过渡页（HTML/CSS/JavaScript）
│   └── pc-bridge-agent/
│       ├── tailai_pc_agent.py    标准库本机桥接伴随代理，内置会话同步与只读文件 RPC
│       ├── pc_agent_file_addon.py 兼容旧代理的透明按需只读取件插件
│       └── tests/                协议、文件 RPC、插件安装与卸载回归测试
├── desktop/
│   ├── package.json              Tauri CLI 与连接页同步命令（1.4.4）
│   ├── dist/                    连接页构建副本（由同步脚本生成）
│   └── src-tauri/
│       ├── src/                  配置、桥接、更新、托盘、内置引擎托管
│       ├── capabilities/         远端域名与插件最小权限
│       ├── hub-engine/           PyInstaller 独立后端产物（.gitkeep 占位）
│       ├── icons/                Windows/macOS/Linux 图标
│       ├── Cargo.toml            桌面应用壳版本（1.4.4）
│       └── tauri.conf.json       NSIS、DMG、AppImage、deb、更新与伴随代理资源
├── mobile-android/               Android WebView 原生壳（Kotlin，Gradle 8.9，versionName/versionCode）
├── mobile-ios/                   iOS WKWebView 原生壳（Swift，XcodeGen project.yml）
├── mobile-harmony/              HarmonyOS ArkWeb 原生壳（ArkTS，app.json5 versionName）
├── scripts/
│   ├── sync_connect_assets.mjs   连接页同步与字节级校验
│   ├── build_icons.py            M4 极简小精灵甲板全端图标生成与 Windows/Apple 容器封装
│   ├── build_hub_sidecar.py     PyInstaller 独立后端构建、发布资源门禁与接口冒烟测试
│   ├── generate_manifest.py      发布清单、更新索引与 SHA256 校验和
│   └── tests/                   版本同步、sidecar、连接页与发布清单回归测试
├── .github/workflows/
│   ├── ci-check.yml              推送 main 与 PR 静态检查、隐私审计与客户端测试
│   └── release.yml               v* tag 与手动触发的多端构建发布
├── README.txt
└── .gitignore

桌面壳构建 Windows x64、macOS arm64/x64、Linux x64/arm64 五种产物，连同 Android、iOS、HarmonyOS 构成六端。桌面首次启动先选择内置本机工作台或远程服务器；移动端默认连接本机 18880 服务，远程 VPS 地址由用户自行填写。连接页与启动过渡页自动同步到四处：

  desktop/dist/
  mobile-android/app/src/main/assets/connect/
  mobile-ios/Resources/connect/
  mobile-harmony/entry/src/main/resources/rawfile/connect/

共享桥接协议
------------

bridge-shim.js 与三端原生注入脚本统一暴露 version、protocolVersion、platform、arch、capabilities，以及九种方法：setTheme、notify、openServerPicker、checkShellUpdate、installShellUpdate、openExternal、pcBridgeStatus、pcBridgeStart、pcBridgeStop。

version 是字符串应用壳版本号（如 1.4.4）；protocolVersion 是数字协议版本，固定为 1。platform 严格限定为 windows、macos、linux、android、ios、harmony。桌面读取 Cargo 包版本，Android 读取 VERSION_NAME，iOS 读取 CFBundleShortVersionString，HarmonyOS 读取 APP_VERSION。判断协议兼容性必须使用 protocolVersion，不能使用 version。

Android / iOS / HarmonyOS 的 capabilities.pcBridge 恒为 false；三个 pcBridge* 方法均返回 resolved Promise，对象为 {running:false, supported:false, reason:'移动端不支持本机桥接'}，调用端不会出现 undefined 方法错误。

原生通知点击和原生事件分别通过 window.__tailaiOpenTask(scope, id)、window.__tailaiNativeEvent(type, payload) 回传页面。

桌面初始化脚本自动注入 __TAILAI_SHELL_PLATFORM 与 __TAILAI_SHELL_ARCH；updater.rs 按 SemVer（语义化版本）比较版本，并在下载、安装阶段推送 downloading / installing 进度。托盘「检查更新」会唤醒主窗口，发现新版本时发送系统通知。

本机桥接与按需文件读取
----------------------

tailai_pc_agent.py 提供 heartbeat、list_workspaces、会话同步与只读文件 RPC；不提供 shell、任意命令执行或任意目录遍历。文件 RPC 仅允许已同步工作区与显式白名单根目录，拒绝磁盘根、敏感目录、符号链接、Windows 重解析点、路径逃逸、环境变量文件与私钥/证书容器，并限制单文件 20 MiB、单块 512 KiB。

pc_agent_file_addon.py 是同一能力的透明增量插件，供既有 Windows tailai_pc_agent.py 无损升级：安装时保留 tailai_pc_agent_core.py 备份并生成包装入口，卸载时按字节恢复。新版主代理已内置同等能力，桌面安装包仍同时携带两份脚本，兼容旧代理与按需修复场景。

令牌通过 x-tailai-pc-token 请求头发送，桌面壳通过子进程环境变量传递，不写入配置、日志或仓库。

v1.4.4 核心能力
---------------

- 原生多 CLI 统一编排与「主审子做」：支持跨引擎只读规划、并行派单、`--allowed-paths` 文件级写锁、步级执行轨迹、客观验收与 Git Diff 行内审阅。
- 账号并发与密钥管理：新增账号并发控制、账号密钥管理、ACP 运行态与 PC 文件路由，桌面 sidecar 同步打包。
- 本机文件按需读取：连接页可列出工作区单层目录、分块读取普通文本文件，并展示 AGY 双 brain 目录的会话产物摘要。
- 桌面端内嵌独立后端：首次启动展示本机 / 远程工作台选择页，记住所选档案；可从托盘快速切换，退出或切换时自动回收内置引擎。
- 六端统一连接页与品牌图标：桌面、Android、iOS、HarmonyOS 与 PWA 共用连接体验；用户可见显示名统一为 CrewDeck，兼容标识保持不变。
- Fail-Closed 多出口与蓝绿发布：按引擎或会话分配直连、HTTP、SOCKS5 出口，受保护代理故障时显式阻断；服务端支持双槽蓝绿、活跃任务排空与仅回环控制面。
- 本地用量台账与 IM 远程控制：本地 SQLite 记录词元、缓存、TTFT / TPS、上下文与等效费用；支持微信、飞书、Telegram 远程发起、查看与终止任务。

双轨热更新机制
--------------

第一轨是连接页更新：修改 shared/connect-ui/ 后运行同步脚本，四处副本与源文件字节级一致，随下一次应用壳构建发布。连接页不单独请求可执行脚本，也不执行远端任意 JavaScript。

第二轨是应用壳更新：每个服务器档案提供以下端点，{target} 为 macos-aarch64、macos-x86_64、linux-x86_64 或 linux-aarch64：

  {server_url}/api/client/tauri-updater/{target}/{current_version}

桌面壳检查并安装 Tauri 已签名更新包，响应为 Tauri latest.json 结构，包含 version、notes、pub_date、platforms；当前目标须含 signature 与 url。Android / iOS / HarmonyOS 由各自服务端更新接口下发对应已签名 APK / IPA / HAP，安装前校验版本与签名。发布流水线生成 releases-manifest.json、latest.json、SHA256SUMS.txt 供镜像端统一下发。

统一连接页在原生壳内服务器探活成功后自动检查应用壳更新，展示更新提示横幅与进度，并提供底部版本号和手动「检查更新」按钮。Android 检查阶段仅读取元数据，点击安装后按需流式下载并校验 SHA-256（安全散列算法），兼容安全重定向；iOS 与 HarmonyOS 均对齐 Hub 的 platforms/update 响应结构与 shell-update 事件。

连接页与安装包均须按版本同步发布；不能只更新 shared/ 源文件而遗漏四处副本，也不能用未签名产物覆盖线上更新索引。

多端构建发布流水线（v* tag）
----------------------------

.github/workflows/release.yml 是统一发布入口，监听 v* tag 推送与手动 workflow_dispatch，默认标签为 v1.4.4。桌面任务并行构建五种产物：Windows x64 使用 windows-latest 构建 NSIS；macOS arm64 使用 macos-15，macOS x64 使用 macos-15-intel，均构建 DMG 与 .app；Linux x64（ubuntu-22.04）与 arm64（ubuntu-22.04-arm）构建 deb 与 AppImage。Linux 构建固定 NO_STRIP=true 与 APPIMAGE_EXTRACT_AND_RUN=1。

桌面任务先构建并冒烟测试内嵌后端，再校验冻结产物包含 account_concurrency、account_keys、acp_runtime、pc_file_routes 与 static/src/15_pc_local_files.js。Tauri 资源清单同时携带 tailai_pc_agent.py 与 pc_agent_file_addon.py；Release 在 macOS .app、Linux .deb 与 Windows NSIS 安装包内实际检查两份脚本，避免源目录存在但安装包遗漏。

Android 任务在 ubuntu-24.04 上以 JDK 17 与 Gradle 8.9 构建签名 APK：签名证书由 ANDROID_KEYSTORE_BASE64 解码到临时目录，密码、别名与密钥密码取自对应 Secrets，产物经 apksigner verify 校验后上传。

Android 版本号由 tag 推导：versionName 取去掉 v 前缀的完整 SemVer，versionCode 按 major * 1000000 + minor * 10000 + patch * 100 + stage 计算；stable 的 stage 为 99，alpha / beta / rc 按 generate_manifest.py 的区间与序号规则分配（v1.4.4 为 1040499）。

iOS 与鸿蒙任务默认跳过，仅当手动触发勾选 build_ios / build_harmony，或仓库变量 TAILAI_ENABLE_IOS / TAILAI_ENABLE_HARMONY 为 true 时执行。

汇总任务要求桌面五种产物与 Android APK 全部成功，iOS / 鸿蒙成功或跳过，随后清洗文件名、校验更新产物与 .sig 配对，调用 scripts/generate_manifest.py 生成 releases-manifest.json、latest.json 与 SHA256SUMS.txt，并校验清单至少包含 windows、macos、linux、android 四个平台；任一必要条件不满足则不发布 Release。

品牌图标生成
------------

scripts/build_icons.py 按 CrewDeck M4 定稿纯矢量母版生成全端图标：三只小精灵并肩立于冷银弧形指挥甲板之上。桌面与 Android / HarmonyOS 使用透明圆角版，Windows 最小帧使用小尺寸增强版，iOS App Store 图标、鸿蒙 startIcon 与 Web 苹果触屏图标使用满幅不透明版；Web/PWA 另在仓库根目录 static/ 生成 icon.svg、icon-192.png、icon-512.png 与 apple-touch-icon.png 四份资源。图标以 2048 像素超采样渲染并封装 ICO / ICNS，更新母版后重跑脚本即可全端同步。

六端版本与 M4 图标同步清单
--------------------------

发版前须同时核对下列版本与资产，任一项缺失都不应打 tag：

- Desktop：desktop/package.json、desktop/src-tauri/tauri.conf.json、desktop/src-tauri/Cargo.toml 均为 1.4.4；identifier 保持 dev.tailai.client，updater.pubkey 保持不变；资源清单同时包含 tailai_pc_agent.py 与 pc_agent_file_addon.py。
- Desktop 图标：desktop/src-tauri/icons/ 下 32x32.png、128x128.png、128x128@2x.png、icon.png、icon.ico、icon.icns 均来自同一套 M4 母版。
- Android：mobile-android/app/build.gradle.kts 默认 versionName 为 1.4.4、versionCode 为 1040499；mipmap-mdpi/hdpi/xhdpi/xxhdpi 的 ic_launcher.png 均为 M4 图标。
- iOS：mobile-ios/project.yml 的 MARKETING_VERSION 为 1.4.4、CURRENT_PROJECT_VERSION 为 11、PRODUCT_NAME 为 CrewDeck；Assets.xcassets/AppIcon.appiconset/Icon-1024.png 为 M4 满幅图标。
- HarmonyOS：AppScope/app.json5 的 versionName 为 1.4.4、versionCode 为 1040499；oh-package.json5、entry/oh-package.json5 与 entry/src/main/ets/bridge/NativeBridge.ets 的 APP_VERSION 均为 1.4.4；app_icon.png、icon.png、startIcon.png 均为 M4 图标。
- 连接页：修改 shared/connect-ui/ 后运行 sync_connect_assets.mjs，再用 --check 验证 desktop/dist/、Android、iOS、HarmonyOS 四处副本字节级一致；用户可见品牌统一为 CrewDeck。
- 兼容红线：window.TailAINative、tailai.servers.v1、dev.tailai.client、内部 Rust crate 名、sidecar 二进制名、Tailscale/自定义 URL scheme 与 pi_model_catalog.py 公共入口不得因改名而改变。

本机验证
--------

在仓库根目录运行：

  node --check clients/shared/bridge-contract/bridge-shim.js
  node --check clients/shared/connect-ui/connect.js
  node --check clients/scripts/sync_connect_assets.mjs
  node clients/scripts/sync_connect_assets.mjs
  node clients/scripts/sync_connect_assets.mjs --check
  python3 -m compileall -q clients/scripts clients/shared/pc-bridge-agent
  python3 -m pytest -q clients/scripts/tests clients/shared/pc-bridge-agent/tests
  node --test clients/scripts/tests/*.test.js
  python3 -c "import json,pathlib; [json.loads(p.read_text()) for p in pathlib.Path('clients/desktop').rglob('*.json')]"
  python3 -c "import plistlib,pathlib; [plistlib.loads(p.read_bytes()) for p in pathlib.Path('clients/mobile-ios').rglob('*.plist')]"

桌面开发：

  cd clients/desktop
  npm install
  npm run dev

桌面打包需要 Rust stable、Node.js 24，以及各平台 Tauri 系统依赖。Linux 需要 webkit2gtk-4.1、libappindicator、librsvg 和 patchelf。发布包内自动携带 tailai_pc_agent.py 与 pc_agent_file_addon.py；运行机器须有 python3 或 python。原生编译分别需要 Android SDK/JDK 17、Xcode/XcodeGen、DevEco Studio 与 HarmonyOS SDK；当前环境未安装这些工具时，应先完成静态校验，再由对应平台构建机执行原生编译。

发布 tag v1.4.4
---------------

先在 GitHub 配置下述 Secrets / Variables。以下命令均在主仓根目录执行；仓库远端为 https://github.com/2094163043/CrewDeck.git：

  git add .
  git commit -m "release(v1.4.4): 发布多端统一客户端"
  git push origin main
  git tag -a v1.4.4 -m "CrewDeck v1.4.4"
  git push origin v1.4.4

推送 v* tag 触发 release.yml 多端构建发布：Windows x64、macOS arm64/x64、Linux x64/arm64 与 Android 签名 APK 一并构建并汇总发布，iOS 与鸿蒙默认跳过。修改应用壳版本时须同步 Cargo.toml、tauri.conf.json、desktop/package.json、Android build.gradle.kts 的 versionName/versionCode 默认值、iOS project.yml APP_VERSION/CURRENT_PROJECT_VERSION、HarmonyOS app.json5 versionName/versionCode，并使用新的 vX.Y.Z tag。iOS 默认只构建 Archive 与 IPA，仓库变量 TAILAI_UPLOAD_TESTFLIGHT=true 且 Apple 凭据有效时上传 TestFlight。

GitHub Actions Secrets 清单
---------------------------

桌面更新签名：
- TAURI_SIGNING_PRIVATE_KEY
- TAURI_SIGNING_PRIVATE_KEY_PASSWORD（私钥有密码时必填）
- TAURI_SIGNING_PUBLIC_KEY（与 tauri.conf.json 的 updater.pubkey 一致）

Android 签名：
- ANDROID_KEYSTORE_BASE64
- ANDROID_KEYSTORE_PASSWORD
- ANDROID_KEY_ALIAS
- ANDROID_KEY_PASSWORD

iOS / TestFlight：
- APPLE_API_KEY_BASE64
- APPLE_API_KEY_ID
- APPLE_API_ISSUER_ID
- APPLE_TEAM_ID

HarmonyOS 签名：
- HARMONY_SIGNING_CONFIG（工作流写入临时 build-signing.json5，不提交仓库）

可选自建服务端镜像同步：
- 仓库变量 TAILAI_RELEASE_WEBHOOK_URL（不具敏感性，不放 Secret）
- Secret TAILAI_RELEASE_WEBHOOK_SECRET（与镜像端接收的 HMAC 密钥一致）

可选仓库变量：
- TAILAI_UPLOAD_TESTFLIGHT=true（上传 TestFlight）
- DEVECO_SDK_HOME（HarmonyOS SDK 目录；启用鸿蒙构建时还需确保 hvigorw 位于 PATH）

所有私钥、密码、令牌只放 GitHub Secrets 或本机安全环境变量；严禁提交 .env、keystore、p12、AuthKey、build-signing.json5 或私钥文件。

CrewDeck Hub 服务端设置页配置一键同步镜像
------------------------------------------

1. 在 GitHub 仓库 Settings → Secrets and variables → Actions 配置 TAILAI_RELEASE_WEBHOOK_SECRET；在 Variables 配置 TAILAI_RELEASE_WEBHOOK_URL，例如 https://hub.example.com/api/client/release-webhook（以镜像端实际接口为准）。
2. 登录 CrewDeck Hub 管理台，进入设置页的客户端 / 镜像同步配置（字段名以当前页面为准），启用 GitHub Release 镜像同步，填写 GitHub 仓库 owner/repo、默认分支 main、接收端点 URL 与同一 HMAC 密钥。仓库地址用于拉取 release 元数据，不填写 Access Token；需要私有仓库时使用服务端安全凭据，不写进本文或仓库。
3. 保存后先执行一次配置校验 / 手动同步，确认能读取仓库 release 元数据且签名校验通过，再打 tag。不要在未配置密钥时开启自动同步。
4. 推送 v1.4.4 tag 并等待多端构建成功（iOS 与鸿蒙默认跳过）。工作流向 TAILAI_RELEASE_WEBHOOK_URL 发送 release.published，携带 X-TailAI-Event 与 X-TailAI-Signature: sha256=<hex>；镜像端校验签名后拉取对应 Release 产物、latest.json、releases-manifest.json 与 SHA256SUMS.txt，更新镜像并返回成功。
5. 在 CrewDeck 设置页查看同步状态，并抽查镜像中的产物哈希、更新索引与 CrewDeck 设置页当前版本。失败时保留上一版镜像，修正 Secrets、变量或签名后手动重试，不直接删除线上旧产物。
