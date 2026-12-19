CrewDeck HarmonyOS NEXT 原生薄壳
=================================

工程采用 Stage 模型、ArkTS 与 ArkWeb，兼容 HarmonyOS NEXT API 12，bundleName 为 dev.tailai.client。

页面资源
--------
entry/src/main/resources/rawfile/connect/ 下现有资源已与 shared/connect-ui 完全一致。
后续仍由 sync_connect_assets.mjs 同步 index.html、connect.css 与 connect.js；不要手工维护网页副本。
原生通过 window.__tailaiNavigate(url) 接收连接页跳转，并把该地址保存到原生服务器档案。

原生桥
------
页面对象为 window.TailAINative，平台标识按本次鸿蒙端约定为 harmony，版本为 1.4.0。
支持 setTheme、notify、openServerPicker、checkShellUpdate、installShellUpdate、openExternal。
PC 桥能力为 false，对应方法返回 {running:false, supported:false, reason:'移动端不支持本机桥接'}。
桥接只允许本包 rawfile 连接页及当前已配置服务器来源；外部网页交给系统浏览器。
通知点击通过 Want 的 scope、id 回呼 window.__tailaiOpenTask。
原生事件通过 window.__tailaiNativeEvent(type, payload) 回传。

服务器与主题
------------
ServerStore 使用 ArkData preferences，仅保存 id、name、url、当前服务器、theme 与 bgHex。
HTTP 仅允许本机回环与 Tailnet 100.64.0.0/10 调试地址，普通服务器必须使用 HTTPS。
工程不保存密码、API Key、令牌或订阅凭据。

签名与构建
----------
build-profile.json5 中所有签名材料均留空字符串，没有真实证书、密码或密钥。
签名材料应由 CI 在受保护的构建环境中生成或注入，禁止提交到仓库，也不得写入本说明。
本机未安装 HarmonyOS SDK 时，可先运行标准 JSON 与源码标识静态验收；正式 HAP 构建需在安装 API 12 SDK 的 DevEco Studio 或 CI 构建机执行 hvigor 构建。
