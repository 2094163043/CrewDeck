import Foundation
import UIKit
import UserNotifications
import WebKit

/// 网页与原生之间的唯一通道；只接受内嵌 connect 页或当前已配置服务器来源。
@MainActor
final class NativeBridge: NSObject, WKScriptMessageHandlerWithReply {
    weak var webViewController: WebViewController?
    weak var serverStore: ServerStore?
    private let updateChecker = UpdateChecker()

    override init() {
        super.init()
        updateChecker.eventHandler = { [weak self] type, payload in
            self?.webViewController?.emitNativeEvent(type: type, payloadJSON: payload)
        }
    }

    static func currentVersion() -> String {
        Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "1.4.3"
    }

    static var scriptSource: String {
        """
        (function () {
          if (window.TailAINative && window.TailAINative.__tailaiInjected) return;
          var native = window.webkit && window.webkit.messageHandlers.TailAINativeInternal;
          function call(method, args) {
            return new Promise(function (resolve, reject) {
              try {
                if (!native) throw new Error('native_unavailable');
                Promise.resolve(native.postMessage({method: method, arguments: JSON.stringify(args || [])})).then(function (reply) {
                  try {
                    var result = JSON.parse(reply);
                    if (result && result.ok) resolve(result.value === undefined ? null : result.value);
                    else reject(new Error((result && result.error) || 'native_error'));
                  } catch (error) { reject(error); }
                }, reject);
              } catch (error) { reject(error); }
            });
          }
          var api = {
            version: \(jsonString(currentVersion())),
            protocolVersion: 1,
            platform: 'ios',
            arch: \(jsonString(currentArchitecture())),
            capabilities: {updater:true, pcBridge:false, serverSwitcher:true, notify:true, themeSync:true},
            setTheme: function (theme, bgHex) { return call('setTheme', [theme, bgHex]); },
            notify: function (payload) { return call('notify', [payload]); },
            openServerPicker: function () { return call('openServerPicker', []); },
            checkShellUpdate: function (serverUrl) { return call('checkShellUpdate', [serverUrl || '']); },
            installShellUpdate: function (payload) { return call('installShellUpdate', [payload]); },
            openExternal: function (url) { return call('openExternal', [url]); },
            pcBridgeStatus: function () { return call('pcBridgeStatus', []); },
            pcBridgeStart: function (cfg) { return call('pcBridgeStart', [cfg || {}]); },
            pcBridgeStop: function () { return call('pcBridgeStop', []); }
          };
          if (typeof window.__tailaiNativeEvent === 'function') {
            window.__tailaiNativeEvent('native-ready', {version:api.version, protocolVersion:1, platform:api.platform, capabilities:api.capabilities});
          }
          Object.defineProperty(api, '__tailaiInjected', {value:true});
          Object.defineProperty(window, 'TailAINative', {value:api, configurable:false, writable:false});
        })();
        """
    }

    func userContentController(
        _ userContentController: WKUserContentController,
        didReceive message: WKScriptMessage,
        replyHandler: @escaping (Any?, String?) -> Void
    ) {
        guard message.frameInfo.isMainFrame,
              message.name == "TailAINativeInternal",
              let body = message.body as? [String: Any],
              let method = body["method"] as? String,
              let rawArguments = body["arguments"] as? String,
              let argumentData = rawArguments.data(using: .utf8),
              let arguments = (try? JSONSerialization.jsonObject(with: argumentData)) as? [Any],
              isAllowed(message.frameInfo.request.url) else {
            replyHandler(error("origin_not_allowed"), nil)
            return
        }
        let result: String
        switch method {
        case "setTheme":
            result = setTheme(arguments)
        case "notify":
            result = notify(arguments)
        case "openServerPicker":
            NotificationCenter.default.post(name: .tailaiOpenServerPicker, object: nil)
            result = success(["opened": true])
        case "checkShellUpdate":
            result = checkShellUpdate(arguments)
        case "installShellUpdate":
            result = installShellUpdate(arguments)
        case "openExternal":
            result = openExternal(arguments)
        case "pcBridgeStatus", "pcBridgeStart", "pcBridgeStop":
            result = success(["running": false, "supported": false, "reason": "移动端不支持本机桥接"])
        default:
            result = error("unknown_method")
        }
        replyHandler(result, nil)
    }

    private func setTheme(_ arguments: [Any]) -> String {
        guard arguments.count >= 2,
              let themeValue = arguments[0] as? String,
              let background = arguments[1] as? String,
              ServerStore.isHex(background) else {
            return error("invalid_payload")
        }
        let theme = themeValue == "light" ? "light" : "dark"
        serverStore?.saveTheme(theme: theme, bgHex: background)
        webViewController?.applyTheme()
        return success(["theme": theme, "bgHex": background])
    }

    private func notify(_ arguments: [Any]) -> String {
        guard let payload = arguments.first as? [String: Any] else {
            return error("invalid_payload")
        }
        let title = string(payload["title"]).trimmingCharacters(in: .whitespacesAndNewlines)
        let body = string(payload["body"]).trimmingCharacters(in: .whitespacesAndNewlines)
        // 通知正文为空时沿用标题，避免原生校验拒绝仅含标题的提醒。
        let notificationBody = body.isEmpty ? title : body
        let scope = string(payload["scope"]).trimmingCharacters(in: .whitespacesAndNewlines)
        let id = string(payload["id"]).trimmingCharacters(in: .whitespacesAndNewlines)
        guard !title.isEmpty, !notificationBody.isEmpty, !scope.isEmpty, !id.isEmpty else {
            return error("invalid_payload")
        }
        let safeTitle = String(title.prefix(80))
        let safeBody = String(notificationBody.prefix(500))
        let safeScope = String(scope.prefix(64))
        let safeID = String(id.prefix(128))
        let center = UNUserNotificationCenter.current()
        center.getNotificationSettings { [weak self] settings in
            DispatchQueue.main.async {
                switch settings.authorizationStatus {
                case .authorized, .provisional, .ephemeral:
                    self?.publishNotification(title: safeTitle, body: safeBody, scope: safeScope, id: safeID)
                case .notDetermined:
                    center.requestAuthorization(options: [.alert, .badge, .sound]) { [weak self] granted, _ in
                        DispatchQueue.main.async {
                            let status = granted ? "granted" : "denied"
                            self?.webViewController?.emitNativeEvent(
                                type: "notification-permission",
                                payloadJSON: NativeBridge.jsonObject(["granted": granted])
                            )
                            if granted {
                                self?.publishNotification(title: safeTitle, body: safeBody, scope: safeScope, id: safeID)
                            } else {
                                self?.webViewController?.emitNativeEvent(
                                    type: "notification-error",
                                    payloadJSON: NativeBridge.jsonObject(["status": status])
                                )
                            }
                        }
                    }
                case .denied:
                    self?.webViewController?.emitNativeEvent(
                        type: "notification-permission",
                        payloadJSON: NativeBridge.jsonObject(["granted": false])
                    )
                @unknown default:
                    self?.webViewController?.emitNativeEvent(
                        type: "notification-error",
                        payloadJSON: NativeBridge.jsonObject(["status": "unsupported"])
                    )
                }
            }
        }
        return success(["status": "requested"])
    }

    private func publishNotification(title: String, body: String, scope: String, id: String) {
        let content = UNMutableNotificationContent()
        content.title = title
        content.body = body
        content.sound = .default
        content.categoryIdentifier = "tailai.task"
        // 点击后的 scope/id 由 TailAIAppDelegate 转成 __tailaiOpenTask 回呼。
        content.userInfo = ["scope": scope, "id": id]
        let request = UNNotificationRequest(
            identifier: "tailai.\(scope).\(id)",
            content: content,
            trigger: UNTimeIntervalNotificationTrigger(timeInterval: 0.1, repeats: false)
        )
        UNUserNotificationCenter.current().add(request) { [weak self] error in
            DispatchQueue.main.async {
                if let error = error {
                    self?.webViewController?.emitNativeEvent(
                        type: "notification-error",
                        payloadJSON: NativeBridge.jsonObject(["message": error.localizedDescription])
                    )
                } else {
                    self?.webViewController?.emitNativeEvent(
                        type: "notification-delivered",
                        payloadJSON: NativeBridge.jsonObject(["scope": scope, "id": id])
                    )
                }
            }
        }
    }

    private func checkShellUpdate(_ arguments: [Any]) -> String {
        guard let store = serverStore else { return error("native_unavailable") }
        let serverOverride = arguments.first as? String
        let serverURL = ServerStore.normalizeURL(serverOverride ?? "") ?? store.selectedProfile.url
        updateChecker.check(serverURL: serverURL, currentVersion: NativeBridge.currentVersion())
        return success(["status": "checking"])
    }

    private func installShellUpdate(_ arguments: [Any]) -> String {
        guard let value = arguments.first else { return error("invalid_payload") }
        let payload: [String: Any]
        if let dictionary = value as? [String: Any] {
            payload = dictionary
        } else if let text = value as? String,
                  let data = text.data(using: .utf8),
                  let dictionary = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] {
            payload = dictionary
        } else {
            return error("invalid_payload")
        }
        updateChecker.install(payload: payload)
        return success(["status": "requested"])
    }

    private func openExternal(_ arguments: [Any]) -> String {
        guard let rawURL = arguments.first as? String,
              let url = URL(string: rawURL),
              let scheme = url.scheme?.lowercased(),
              ["http", "https"].contains(scheme) else {
            return error("unsupported_url")
        }
        UIApplication.shared.open(url, options: [:], completionHandler: nil)
        return success(["opened": true])
    }

    private func isAllowed(_ url: URL?) -> Bool {
        guard let url = url else { return false }
        if url.scheme?.lowercased() == "tailai" {
            return url.host?.lowercased() == "connect"
        }
        guard let store = serverStore else { return false }
        return ServerStore.originString(for: url) == store.selectedProfile.url
    }

    /// 原生通知点击与 Intent 深链统一通过该脚本调用网页任务入口。
    static func openTaskScript(scope: String, id: String) -> String {
        let arguments = "[\(jsonString(scope)),\(jsonString(id))]"
        return "window.__tailaiOpenTask && window.__tailaiOpenTask.apply(null,\(arguments))"
    }

    private func success(_ value: [String: Any]) -> String {
        encode(["ok": true, "value": value])
    }

    private func error(_ reason: String) -> String {
        encode(["ok": false, "error": reason])
    }

    private func encode(_ object: [String: Any]) -> String {
        guard let data = try? JSONSerialization.data(withJSONObject: object),
              let text = String(data: data, encoding: .utf8) else {
            return "{\"ok\":false,\"error\":\"native_error\"}"
        }
        return text
    }

    private func string(_ value: Any?) -> String {
        value as? String ?? ""
    }

    static func jsonObject(_ object: [String: Any]) -> String {
        guard let data = try? JSONSerialization.data(withJSONObject: object),
              let text = String(data: data, encoding: .utf8) else { return "{}" }
        return text
    }

    private static func jsonString(_ value: String) -> String {
        guard let data = try? JSONSerialization.data(withJSONObject: value, options: [.fragmentsAllowed]),
              let text = String(data: data, encoding: .utf8) else { return "\"\"" }
        return text
    }

    private static func currentArchitecture() -> String {
        var system = utsname()
        uname(&system)
        let machine = withUnsafeBytes(of: system.machine) { rawBuffer in
            String(decoding: rawBuffer.prefix(while: { $0 != 0 }), as: UTF8.self)
        }
        return machine.isEmpty ? "unknown" : machine
    }
}
