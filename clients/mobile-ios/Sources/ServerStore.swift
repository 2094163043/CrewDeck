import Foundation
import Combine

struct ServerProfile: Identifiable, Codable, Hashable {
    let id: UUID
    var name: String
    let url: String
}

/// 多服务器档案与外观保存在 UserDefaults，不保存密码、API Key 或令牌。
@MainActor
final class ServerStore: ObservableObject {
    @Published private(set) var profiles: [ServerProfile]
    @Published private(set) var selectedID: UUID
    @Published private(set) var theme: String
    @Published private(set) var bgHex: String

    private let defaults: UserDefaults
    private let profilesKey = "tailai.servers"
    private let selectedKey = "tailai.selectedServer"
    private let themeKey = "tailai.theme"
    private let backgroundKey = "tailai.background"

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        if let data = defaults.data(forKey: profilesKey),
           let saved = try? JSONDecoder().decode([ServerProfile].self, from: data) {
            profiles = saved.filter { Self.normalizeURL($0.url) != nil }
        } else {
            profiles = []
        }
        if profiles.isEmpty {
            profiles = [ServerProfile(id: UUID(), name: "CrewDeck", url: Self.defaultURL)]
        }
        if let selected = defaults.string(forKey: selectedKey),
           let id = UUID(uuidString: selected),
           profiles.contains(where: { $0.id == id }) {
            selectedID = id
        } else {
            selectedID = profiles[0].id
        }
        theme = defaults.string(forKey: themeKey) == "light" ? "light" : "dark"
        let savedBackground = defaults.string(forKey: backgroundKey) ?? "#101214"
        bgHex = Self.isHex(savedBackground) ? savedBackground : "#101214"
    }

    static let defaultURL = "https://hub.example.com"
    static let connectURL = URL(string: "tailai://connect/index.html")!

    var selectedProfile: ServerProfile {
        profiles.first(where: { $0.id == selectedID }) ?? profiles[0]
    }

    func select(_ profile: ServerProfile) {
        guard profiles.contains(where: { $0.id == profile.id }) else { return }
        selectedID = profile.id
        defaults.set(profile.id.uuidString, forKey: selectedKey)
    }

    @discardableResult
    func add(name: String, url: String) -> ServerProfile? {
        guard let normalized = Self.normalizeURL(url) else { return nil }
        let profile = ServerProfile(
            id: UUID(),
            name: name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "CrewDeck" : name.trimmingCharacters(in: .whitespacesAndNewlines),
            url: normalized
        )
        profiles.removeAll(where: { $0.url == normalized })
        profiles.append(profile)
        saveProfiles()
        select(profile)
        return profile
    }

    func remove(_ profile: ServerProfile) {
        profiles.removeAll(where: { $0.id == profile.id })
        if profiles.isEmpty {
            profiles = [ServerProfile(id: UUID(), name: "CrewDeck", url: Self.defaultURL)]
        }
        if profile.id == selectedID {
            selectedID = profiles[0].id
        }
        saveProfiles()
        defaults.set(selectedID.uuidString, forKey: selectedKey)
    }

    func saveTheme(theme: String, bgHex: String) {
        self.theme = theme == "light" ? "light" : "dark"
        self.bgHex = Self.isHex(bgHex) ? bgHex : "#101214"
        defaults.set(self.theme, forKey: themeKey)
        defaults.set(self.bgHex, forKey: backgroundKey)
    }

    private func saveProfiles() {
        if let data = try? JSONEncoder().encode(profiles) {
            defaults.set(data, forKey: profilesKey)
        }
        defaults.set(selectedID.uuidString, forKey: selectedKey)
    }

    static func isHex(_ value: String) -> Bool {
        value.range(of: "^#[0-9A-Fa-f]{6}$", options: .regularExpression) != nil
    }

    /// 普通域名只允许 HTTPS；HTTP 仅允许本机、回环地址与 100.64.0.0/10 Tailnet。
    static func normalizeURL(_ raw: String) -> String? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let candidate = trimmed.contains("://") ? trimmed : "https://\(trimmed)"
        guard let components = URLComponents(string: candidate),
              let scheme = components.scheme?.lowercased(),
              scheme == "https" || scheme == "http",
              let host = components.host?.trimmingCharacters(in: CharacterSet(charactersIn: "[]"))?.lowercased(),
              !host.isEmpty,
              components.user == nil,
              components.password == nil else { return nil }
        if scheme == "http" && !isCleartextHost(host) { return nil }
        components.path = ""
        components.query = nil
        components.fragment = nil
        components.user = nil
        components.password = nil
        return components.string
    }

    static func originString(for url: URL) -> String? {
        normalizeURL(url.absoluteString)
    }

    private static func isCleartextHost(_ host: String) -> Bool {
        if host == "localhost" || host == "::1" { return true }
        let parts = host.split(separator: ".", omittingEmptySubsequences: false)
        guard parts.count == 4 else { return false }
        let numbers = parts.compactMap { Int($0) }
        guard numbers.count == 4, numbers.allSatisfy({ $0 >= 0 && $0 <= 255 }) else { return false }
        return numbers[0] == 127 || (numbers[0] == 100 && numbers[1] >= 64 && numbers[1] <= 127)
    }
}
