import SwiftUI
import WebKit
import UIKit

@MainActor
final class WebSession: ObservableObject {
    let store = ServerStore()
    weak var webViewController: WebViewController?
    @Published private(set) var hasPendingTask = false
    private var pendingTask: (scope: String, id: String)?

    func receiveTask(scope: String, id: String) {
        guard !scope.isEmpty, !id.isEmpty else { return }
        if webViewController?.pageReady == true {
            webViewController?.deliverTask(scope: scope, id: id)
        } else {
            pendingTask = (scope, id)
            hasPendingTask = true
        }
    }

    func consumePendingTask() -> (scope: String, id: String)? {
        defer {
            pendingTask = nil
            hasPendingTask = false
        }
        return pendingTask
    }
}

@MainActor
struct WebViewRepresentable: UIViewRepresentable {
    @ObservedObject var session: WebSession

    func makeUIViewController(context: Context) -> WebViewController {
        let controller = WebViewController(session: session)
        session.webViewController = controller
        return controller
    }

    func updateUIViewController(_ uiViewController: WebViewController, context: Context) {
        if session.webViewController !== uiViewController {
            session.webViewController = uiViewController
        }
    }
}

@MainActor
final class WebViewController: UIViewController, WKNavigationDelegate, WKUIDelegate, WKURLSchemeHandler {
    private let session: WebSession
    private(set) var webView: WKWebView!
    private(set) var pageReady = false
    private var bridge: NativeBridge!
    private var pendingTask: (scope: String, id: String)?

    init(session: WebSession) {
        self.session = session
        super.init(nibName: nil, bundle: nil)
    }

    required init?(coder: NSCoder) {
        fatalError("请使用 WebViewController(session:) 初始化")
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        let configuration = WKWebViewConfiguration()
        // 默认 WKWebsiteDataStore 会持久化 Cookie、localStorage 与 IndexedDB。
        configuration.websiteDataStore = WKWebsiteDataStore.default()
        configuration.allowsInlineMediaPlayback = true
        configuration.mediaTypesRequiringUserActionForPlayback = []

        bridge = NativeBridge()
        bridge.webViewController = self
        bridge.serverStore = session.store
        configuration.userContentController.add(bridge, name: "TailAINativeInternal")
        configuration.userContentController.addUserScript(
            WKUserScript(
                source: NativeBridge.scriptSource,
                injectionTime: .atDocumentStart,
                forMainFrameOnly: true
            )
        )
        configuration.setURLSchemeHandler(self, forScheme: "tailai")

        webView = WKWebView(frame: .zero, configuration: configuration)
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.allowsLinkPreview = false
        webView.isInspectable = false
        webView.scrollView.contentInsetAdjustmentBehavior = .automatic
        webView.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(webView)
        NSLayoutConstraint.activate([
            webView.leadingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.leadingAnchor),
            webView.trailingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.trailingAnchor),
            webView.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor),
            webView.bottomAnchor.constraint(equalTo: view.safeAreaLayoutGuide.bottomAnchor)
        ])
        applyTheme()
        webView.load(URLRequest(url: ServerStore.connectURL))
    }

    func applyTheme() {
        let color = UIColor(hex: session.store.bgHex)
        view.backgroundColor = color
        webView?.backgroundColor = color
        webView?.scrollView.backgroundColor = color
        overrideUserInterfaceStyle = session.store.theme == "light" ? .light : .dark
        setNeedsStatusBarAppearanceUpdate()
    }

    func loadServer(_ rawURL: String) {
        guard let normalized = ServerStore.normalizeURL(rawURL),
              let server = URL(string: normalized) else { return }
        let destination = server.appendingPathComponent("console")
        webView.load(URLRequest(url: destination))
    }

    func deliverTask(scope: String, id: String) {
        guard pageReady else {
            pendingTask = (scope, id)
            return
        }
        webView.evaluateJavascript(
            NativeBridge.openTaskScript(scope: scope, id: id),
            completionHandler: nil
        )
    }

    func emitNativeEvent(type: String, payloadJSON: String) {
        webView?.evaluateJavascript(
            "window.__tailaiNativeEvent && window.__tailaiNativeEvent(\(jsonString(type)),\(payloadJSON))",
            completionHandler: nil
        )
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = navigationAction.request.url else {
            decisionHandler(.cancel)
            return
        }
        if url.scheme?.lowercased() == "tailai" {
            decisionHandler(url.host?.lowercased() == "connect" ? .allow : .cancel)
            return
        }
        if let origin = ServerStore.originString(for: url), origin == session.store.selectedProfile.url {
            decisionHandler(.allow)
            return
        }
        if url.scheme?.lowercased() in ["http", "https"] {
            openExternally(url)
        }
        decisionHandler(.cancel)
    }

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = navigationAction.request.url, url.scheme?.lowercased() in ["http", "https"] {
            openExternally(url)
        }
        return nil
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        pageReady = true
        if let task = pendingTask {
            pendingTask = nil
            deliverTask(scope: task.scope, id: task.id)
        } else if let task = session.consumePendingTask() {
            deliverTask(scope: task.scope, id: task.id)
        }
        emitNativeEvent(type: "native-ready", payloadJSON: "{\"platform\":\"ios\"}")
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        if (error as NSError).code != NSURLErrorCancelled {
            emitNativeEvent(type: "web-error", payloadJSON: jsonObject(["message": error.localizedDescription]))
        }
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        pageReady = false
        if (error as NSError).code != NSURLErrorCancelled {
            emitNativeEvent(type: "web-error", payloadJSON: jsonObject(["message": error.localizedDescription]))
        }
    }

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (() -> Void)) {
        let alert = UIAlertController(title: "CrewDeck", message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "好", style: .default) { _ in completionHandler() })
        present(alert, animated: true)
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        let alert = UIAlertController(title: "CrewDeck", message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "取消", style: .cancel) { _ in completionHandler(false) })
        alert.addAction(UIAlertAction(title: "确定", style: .default) { _ in completionHandler(true) })
        present(alert, animated: true)
    }

    // MARK: - WKURLSchemeHandler：仅映射 Bundle 内 connect 静态资源。

    func webView(_ webView: WKWebView, start urlSchemeTask: WKURLSchemeTask) {
        guard let url = urlSchemeTask.request.url,
              url.host?.lowercased() == "connect",
              let resource = localResource(for: url),
              let data = try? Data(contentsOf: resource) else {
            urlSchemeTask.didFailWithError(URLError(.fileDoesNotExist))
            return
        }
        let response = URLResponse(
            url: url,
            mimeType: mimeType(for: url.pathExtension),
            expectedContentLength: data.count,
            textEncodingName: "utf-8"
        )
        urlSchemeTask.didReceive(response)
        urlSchemeTask.didReceive(data)
        urlSchemeTask.didFinish()
    }

    func webView(_ webView: WKWebView, stop urlSchemeTask: WKURLSchemeTask) {
        // URLSchemeTask 停止后由 WebKit 自行丢弃，不保留对页面的大块数据引用。
    }

    private func localResource(for url: URL) -> URL? {
        let relative = url.path.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        guard !relative.isEmpty,
              !relative.split(separator: "/").contains(".."),
              !relative.contains("\\"),
              let root = Bundle.main.resourceURL?
                .appendingPathComponent("connect", isDirectory: true)
                .standardizedFileURL else { return nil }
        let target = root.appendingPathComponent(relative).standardizedFileURL
        guard target.path.hasPrefix(root.path + "/") else { return nil }
        return target
    }

    private func mimeType(for pathExtension: String) -> String {
        switch pathExtension.lowercased() {
        case "html": return "text/html"
        case "js": return "text/javascript"
        case "css": return "text/css"
        case "json": return "application/json"
        case "svg": return "image/svg+xml"
        case "png": return "image/png"
        case "jpg", "jpeg": return "image/jpeg"
        case "webp": return "image/webp"
        case "woff2": return "font/woff2"
        default: return "application/octet-stream"
        }
    }

    private func openExternally(_ url: URL) {
        guard url.scheme?.lowercased() in ["http", "https"] else { return }
        UIApplication.shared.open(url, options: [:], completionHandler: nil)
    }

    private func jsonString(_ value: String) -> String {
        String(data: (try? JSONSerialization.data(withJSONObject: value)) ?? Data(), encoding: .utf8) ?? "\"\""
    }

    private func jsonObject(_ object: [String: String]) -> String {
        guard let data = try? JSONSerialization.data(withJSONObject: object),
              let text = String(data: data, encoding: .utf8) else { return "{}" }
        return text
    }
}

private extension UIColor {
    convenience init(hex: String) {
        let cleaned = hex.trimmingCharacters(in: CharacterSet(charactersIn: "#"))
        let value = UInt32(cleaned, radix: 16) ?? 0x101214
        self.init(
            red: CGFloat((value >> 16) & 0xFF) / 255.0,
            green: CGFloat((value >> 8) & 0xFF) / 255.0,
            blue: CGFloat(value & 0xFF) / 255.0,
            alpha: 1.0
        )
    }
}
