import SwiftUI
import UIKit
import UserNotifications

extension Notification.Name {
    static let tailaiOpenTask = Notification.Name("TailAI.OpenTask")
    static let tailaiOpenServerPicker = Notification.Name("TailAI.OpenServerPicker")
}

/// 本地通知点击后统一发事件，由当前 WebView 消费；页面未就绪时由 WebSession 暂存。
final class TailAIAppDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
    ) -> Bool {
        UNUserNotificationCenter.current().delegate = self
        return true
    }

    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        if #available(iOS 14.0, *) {
            completionHandler([.banner, .list, .sound])
        } else {
            completionHandler([.alert, .sound])
        }
    }

    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        let info = response.notification.request.content.userInfo
        guard let scope = info["scope"] as? String,
              let id = info["id"] as? String,
              !scope.isEmpty,
              !id.isEmpty else {
            completionHandler()
            return
        }
        NotificationCenter.default.post(
            name: .tailaiOpenTask,
            object: nil,
            userInfo: ["scope": scope, "id": id]
        )
        completionHandler()
    }
}

@main
@MainActor
struct TailAIApp: App {
    @UIApplicationDelegateAdaptor(TailAIAppDelegate.self) private var appDelegate
    @StateObject private var session = WebSession()

    var body: some Scene {
        WindowGroup {
            RootView(session: session)
                .preferredColorScheme(session.store.theme == "light" ? .light : .dark)
        }
    }
}

@MainActor
private struct RootView: View {
    @ObservedObject var session: WebSession
    @State private var showServerPicker = false

    var body: some View {
        ZStack {
            Color(hex: session.store.bgHex)
                .ignoresSafeArea()
            WebViewRepresentable(session: session)
        }
        .onReceive(NotificationCenter.default.publisher(for: .tailaiOpenServerPicker)) { _ in
            showServerPicker = true
        }
        .onReceive(NotificationCenter.default.publisher(for: .tailaiOpenTask)) { note in
            guard let scope = note.userInfo?["scope"] as? String,
                  let id = note.userInfo?["id"] as? String else { return }
            session.receiveTask(scope: scope, id: id)
        }
        .sheet(isPresented: $showServerPicker) {
            ServerPickerView(session: session)
        }
    }
}

@MainActor
private struct ServerPickerView: View {
    @ObservedObject var session: WebSession
    @Environment(\.dismiss) private var dismiss
    @State private var name = ""
    @State private var url = ""
    @State private var validationMessage = ""

    var body: some View {
        NavigationView {
            List {
                Section("已保存服务器") {
                    ForEach(session.store.profiles) { profile in
                        Button {
                            session.store.select(profile)
                            session.webViewController?.loadServer(profile.url)
                            dismiss()
                        } label: {
                            HStack {
                                VStack(alignment: .leading, spacing: 4) {
                                    Text(profile.name).foregroundColor(.primary)
                                    Text(profile.url)
                                        .font(.footnote)
                                        .foregroundColor(.secondary)
                                        .lineLimit(1)
                                }
                                Spacer()
                                if profile.id == session.store.selectedID {
                                    Image(systemName: "checkmark")
                                        .foregroundColor(.accentColor)
                                }
                            }
                        }
                    }
                    .onDelete { offsets in
                        let profiles = session.store.profiles
                        for index in offsets where profiles.count > 1 {
                            session.store.remove(profiles[index])
                        }
                    }
                }
                Section("添加服务器") {
                    TextField("名称（可选）", text: $name)
                        .textInputAutocapitalization(.never)
                    TextField("https://服务器地址", text: $url)
                        .keyboardType(.URL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    if !validationMessage.isEmpty {
                        Text(validationMessage)
                            .font(.footnote)
                            .foregroundColor(.red)
                    }
                    Button("保存并连接") {
                        guard let profile = session.store.add(name: name, url: url) else {
                            validationMessage = "请输入 HTTPS 地址，或本机/Tailnet 的 HTTP 调试地址"
                            return
                        }
                        session.webViewController?.loadServer(profile.url)
                        dismiss()
                    }
                }
            }
            .navigationTitle("选择服务器")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("关闭") { dismiss() }
                }
            }
        }
    }
}

extension Color {
    init(hex: String) {
        let cleaned = hex.trimmingCharacters(in: CharacterSet(charactersIn: "#"))
        let value = UInt32(cleaned, radix: 16) ?? 0x101214
        let red = Double((value >> 16) & 0xFF) / 255.0
        let green = Double((value >> 8) & 0xFF) / 255.0
        let blue = Double(value & 0xFF) / 255.0
        self.init(.sRGB, red: red, green: green, blue: blue)
    }
}
