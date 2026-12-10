# WebView 的 JavaScript 接口由系统注解处理器识别，禁止重命名。
-keepclassmembers class dev.tailai.client.NativeBridge {
    @android.webkit.JavascriptInterface <methods>;
}
