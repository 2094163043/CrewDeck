# CrewDeck Native v1 共享契约（兼容 TailAINative）

六端（Windows、macOS、Linux、Android、iOS、HarmonyOS）统一在页面注入 `window.TailAINative`。调用方法均返回 Promise；本机桥接在移动端统一返回 supported:false，其他未支持能力以稳定错误码 `unsupported` 拒绝，不得静默伪装成功。

## 元信息

- `version`：字符串应用壳版本号，如 `1.4.0`。桌面读取 Cargo 包版本，Android 读取 VERSION_NAME，iOS 读取 CFBundleShortVersionString，HarmonyOS 读取 APP_VERSION。
- `protocolVersion`：数字协议版本，当前固定为 `1`；判断协议兼容性使用此字段，不再使用 version。
- `platform`：严格限定为 `windows`、`macos`、`linux`、`android`、`ios`、`harmony`。
- `arch`：`x64`、`arm64`、`x86`、`unknown`。
- `capabilities`：`{ updater, pcBridge, serverSwitcher, notify, themeSync }`；三个移动端的 pcBridge 恒为 false。

## 方法

| 方法 | 参数 | 说明 |
| --- | --- | --- |
| `setTheme` | `(theme, bgHex)` | `light` / `dark` / `system`，同步页面与原生壳主题 |
| `notify` | `({title, body, scope, id})` | 系统通知，`scope+id` 用于合并与去重 |
| `openServerPicker` | `()` | 打开原生服务器切换器 |
| `checkShellUpdate` | `()` | 检查当前服务器的客户端签名更新 |
| `installShellUpdate` | `(payload)` | 安装更新服务端返回的已签名产物 |
| `openExternal` | `(url)` | 仅允许 `https:`、回环 `http:` 与 Tailscale `100.64.0.0/10` 的 `http:` 地址 |
| `pcBridgeStatus` | `()` | 返回本机桥接运行状态；移动端返回 `{running:false, supported:false, reason:'移动端不支持本机桥接'}` |
| `pcBridgeStart` | `(cfg)` | 安全托管启动伴随代理；移动端返回上述不支持对象 |
| `pcBridgeStop` | `()` | 停止伴随代理并等待子进程退出；移动端返回上述不支持对象 |

九种方法在所有端均已定义。移动端三个 pcBridge* 方法返回 resolved Promise，不因缺少方法或能力而报错。

## 反向回调

- `window.__tailaiOpenTask(scope, id)`：原生通知被点击后打开对应任务。
- `window.__tailaiNativeEvent(type, payload)`：接收 `theme`、`server`、`pc-bridge`、`updater` 等事件。

桥接垫片不得暴露任意命令执行、文件系统或网络代理能力。敏感配置仅由原生命令白名单接收。
