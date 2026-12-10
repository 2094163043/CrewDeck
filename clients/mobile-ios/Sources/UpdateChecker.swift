import Foundation
import UIKit

/// 查询 iOS 壳版本更新；iOS 不能直接覆盖安装，只打开商店、TestFlight 或受控下载链接。
@MainActor
final class UpdateChecker {
    var eventHandler: ((String, String) -> Void)?
    private let session = URLSession(configuration: .ephemeral)

    func check(serverURL: String, currentVersion: String) {
        emit(["status": "checking"])
        guard let normalized = ServerStore.normalizeURL(serverURL),
              var components = URLComponents(string: normalized) else {
            emit(["status": "error", "message": "invalid_server"])
            return
        }
        components.path = "/api/client/releases"
        components.queryItems = [
            URLQueryItem(name: "platform", value: "ios"),
            URLQueryItem(name: "current_version", value: currentVersion)
        ]
        guard let endpoint = components.url else {
            emit(["status": "error", "message": "invalid_endpoint"])
            return
        }
        var request = URLRequest(url: endpoint)
        request.timeoutInterval = 20
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        session.dataTask(with: request) { [weak self] data, response, error in
            DispatchQueue.main.async {
                guard let self = self else { return }
                if let error = error {
                    self.emit(["status": "error", "message": error.localizedDescription])
                    return
                }
                guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
                    let status = (response as? HTTPURLResponse)?.statusCode ?? 0
                    self.emit(["status": "error", "message": "http_\(status)"])
                    return
                }
                guard let data = data, data.count <= 1_048_576,
                      let root = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
                    self.emit(["status": "error", "message": "invalid_metadata"])
                    return
                }
                // Hub 实际接口优先返回 platforms.ios 与 update，再兼容旧的平铺结构。
                let nodes = self.releaseNodes(root)
                let version = self.firstString(nodes, keys: ["version", "latest_version", "version_name"])
                guard !version.isEmpty else {
                    self.emit(["status": "invalid-metadata"])
                    return
                }
                guard self.isNewer(version, than: currentVersion) else {
                    self.emit([
                        "status": "up-to-date",
                        "available": false,
                        "has_update": false,
                        "version": version
                    ])
                    return
                }
                let storeURL = self.firstString(nodes, keys: ["store_url", "testflight_url"])
                let downloadURL = self.firstString(nodes, keys: ["download_url", "url"])
                let safeStoreURL = self.safeHTTPSURL(storeURL)?.absoluteString ?? ""
                let safeDownloadURL = self.safeHTTPSURL(downloadURL)?.absoluteString ?? ""
                guard !safeStoreURL.isEmpty || !safeDownloadURL.isEmpty else {
                    self.emit(["status": "invalid-update-link"])
                    return
                }
                self.emit([
                    "status": "ready",
                    "available": true,
                    "has_update": true,
                    "version": version,
                    "latest_version": version,
                    "notes": self.firstString(nodes, keys: ["notes"]),
                    "store_url": safeStoreURL,
                    "url": safeDownloadURL
                ])
            }
        }.resume()
    }

    func install(payload: [String: Any]) {
        let candidates = [
            string(payload["store_url"]),
            string(payload["testflight_url"]),
            string(payload["download_url"]),
            string(payload["url"])
        ]
        guard let url = candidates.compactMap({ safeHTTPSURL($0) }).first else {
            emit(["status": "invalid-update-link"])
            return
        }
        UIApplication.shared.open(url, options: [:]) { [weak self] opened in
            DispatchQueue.main.async {
                self?.emit([
                    "status": opened ? "installer-opened" : "cannot-open-link",
                    "url": url.absoluteString
                ])
            }
        }
    }

    private func releaseNodes(_ root: [String: Any]) -> [[String: Any]] {
        var nodes: [[String: Any]] = []
        if let platforms = root["platforms"] as? [String: Any],
           let platform = platforms["ios"] as? [String: Any] {
            nodes.append(platform)
        }
        if let update = root["update"] as? [String: Any] { nodes.append(update) }
        if let release = root["release"] as? [String: Any] {
            nodes.append(release)
        }
        if let data = root["data"] as? [String: Any] {
            nodes.append(data)
        }
        nodes.append(root)
        return nodes
    }

    private func firstString(_ nodes: [[String: Any]], keys: [String]) -> String {
        for node in nodes {
            for key in keys {
                let value = string(node[key]).trimmingCharacters(in: .whitespacesAndNewlines)
                if !value.isEmpty { return value }
            }
        }
        return ""
    }

    private func safeHTTPSURL(_ raw: String) -> URL? {
        let value = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let url = URL(string: value),
              url.scheme?.lowercased() == "https",
              !(url.host ?? "").isEmpty else {
            return nil
        }
        return url
    }

    private func emit(_ payload: [String: Any]) {
        DispatchQueue.main.async { [weak self] in
            self?.eventHandler?("shell-update", NativeBridge.jsonObject(payload))
        }
    }

    private func string(_ value: Any?) -> String {
        (value as? String) ?? ""
    }

    private func isNewer(_ next: String, than current: String) -> Bool {
        let nextParts = next.split(whereSeparator: { !$0.isNumber }).compactMap { Int($0) }
        let currentParts = current.split(whereSeparator: { !$0.isNumber }).compactMap { Int($0) }
        for index in 0..<max(nextParts.count, currentParts.count) {
            let nextPart = index < nextParts.count ? nextParts[index] : 0
            let currentPart = index < currentParts.count ? currentParts[index] : 0
            if nextPart != currentPart { return nextPart > currentPart }
        }
        return false
    }
}
