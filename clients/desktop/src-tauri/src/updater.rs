use crate::config::AppConfig;
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{AppHandle, State};
use tauri_plugin_updater::UpdaterExt;
use url::Url;

fn active_url(_app: &AppHandle, state: &State<'_, Mutex<AppConfig>>) -> Result<String, String> {
    let config = state.lock().map_err(|_| "配置锁不可用".to_string())?;
    let server = config.active_server().ok_or("请先连接一个服务器")?;
    Ok(AppConfig::validate_url(&server.url)?.to_string().trim_end_matches('/').to_string())
}

fn target_key() -> &'static str {
    match std::env::consts::OS {
        "windows" => "windows",
        "macos" => "darwin",
        _ => "linux",
    }
}

fn arch_key() -> &'static str {
    match std::env::consts::ARCH {
        "aarch64" => "aarch64",
        "x86_64" => "x86_64",
        "x86" => "i686",
        _ => "x86_64",
    }
}

fn updater_key() -> String {
    format!("{}-{}", target_key(), arch_key())
}

fn update_channel(channel: Option<&str>) -> Result<&'static str, String> {
    match channel.map(str::trim).filter(|value| !value.is_empty()).unwrap_or("stable") {
        "stable" => Ok("stable"),
        "beta" => Ok("beta"),
        _ => Err("更新通道仅支持 stable 或 beta".into()),
    }
}

/// 兼容现有单参数桥接：channel 可放在服务器 URL 查询参数中，也可由更新器显式传入。
fn split_server_channel(server: &str) -> Result<(String, &'static str), String> {
    let mut url = Url::parse(server).map_err(|error| error.to_string())?;
    let pairs: Vec<_> = url.query_pairs()
        .filter(|(key, _)| key != "channel")
        .map(|(key, value)| format!("{}={}", key, value))
        .collect();
    let raw_channel = url.query_pairs()
        .find(|(key, _)| key == "channel")
        .map(|(_, value)| value.into_owned());
    let channel = update_channel(raw_channel.as_deref())?;
    let joined = pairs.join("&");
    url.set_query(if joined.is_empty() { None } else { Some(joined.as_str()) });
    Ok((url.to_string().trim_end_matches('/').to_string(), channel))
}

/// 桥接地址必须先摘除内部 channel 参数，再执行禁止查询参数的服务器校验。
fn resolve_update_target(server: &str) -> Result<(String, &'static str), String> {
    let (server, channel) = split_server_channel(server)?;
    let server = AppConfig::validate_url(&server)?.to_string().trim_end_matches('/').to_string();
    Ok((server, channel))
}

/// 端点：{server_url}/api/client/tauri-updater/{target}/{arch}/{current_version}?channel=...
pub fn endpoint(server: &str, current: &str) -> String {
    let (server, channel) = split_server_channel(server).unwrap_or((server.trim_end_matches('/').to_string(), "stable"));
    endpoint_for_channel(&server, current, channel)
}

fn endpoint_for_channel(server: &str, current: &str, channel: &str) -> String {
    let base = server.trim_end_matches('/');
    let separator = if base.contains('?') { "&" } else { "?" };
    format!("{}/api/client/tauri-updater/{}/{}/{}{}channel={}", base, target_key(), arch_key(), current, separator, channel)
}

/// 仅比较 SemVer 的版本号、预发布标识与构建标识；非法输入一律视为非新版本。
#[derive(Debug, Eq, PartialEq)]
struct SemVersion {
    core: [u64; 3],
    prerelease: Vec<String>,
}

impl SemVersion {
    fn parse(value: &str) -> Result<Self, String> {
        let invalid = || format!("无效 SemVer 版本号：{}", value);
        // 先移除构建元数据；它不参与版本优先级比较，但字符仍需合法。
        let without_build = value.split_once('+').map(|(version, _)| version).unwrap_or(value);
        if value.matches('+').count() > 1 || without_build.is_empty() { return Err(invalid()); }
        if let Some((_, build)) = value.split_once('+') {
            if !valid_identifiers(build, false) { return Err(invalid()); }
        }
        let (core, prerelease) = without_build.split_once('-').map(|(core, pre)| (core, Some(pre))).unwrap_or((without_build, None));
        let parts: Vec<_> = core.split('.').collect();
        if parts.len() != 3 { return Err(invalid()); }
        let mut numbers = [0u64; 3];
        for (index, part) in parts.iter().enumerate() {
            if part.is_empty() || !part.bytes().all(|byte| byte.is_ascii_digit()) || (part.len() > 1 && part.starts_with('0')) { return Err(invalid()); }
            numbers[index] = part.parse::<u64>().map_err(|_| invalid())?;
        }
        let identifiers = match prerelease {
            Some(pre) => {
                if !valid_identifiers(pre, true) { return Err(invalid()); }
                pre.split('.').map(str::to_string).collect()
            }
            None => Vec::new(),
        };
        Ok(Self { core: numbers, prerelease: identifiers })
    }
}

fn valid_identifiers(value: &str, prerelease: bool) -> bool {
    !value.is_empty() && value.split('.').all(|part| {
        if part.is_empty() || !part.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'-') { return false; }
        let numeric = part.bytes().all(|byte| byte.is_ascii_digit());
        // 数字预发布标识不允许前导零，构建元数据允许。
        !(prerelease && numeric && part.len() > 1 && part.starts_with('0'))
    })
}

/// 安全比较两个 SemVer；任意一侧非法或服务端版本更旧时均返回 false。
pub fn is_newer_version(next: &str, current: &str) -> bool {
    let (Ok(next), Ok(current)) = (SemVersion::parse(next), SemVersion::parse(current)) else { return false; };
    if next.core != current.core { return next.core > current.core; }
    match (next.prerelease.is_empty(), current.prerelease.is_empty()) {
        (true, false) => return true,
        (false, true) => return false,
        _ => {}
    }
    for (next_part, current_part) in next.prerelease.iter().zip(&current.prerelease) {
        if next_part == current_part { continue; }
        let next_numeric = next_part.bytes().all(|byte| byte.is_ascii_digit());
        let current_numeric = current_part.bytes().all(|byte| byte.is_ascii_digit());
        return match (next_numeric, current_numeric) {
            // 数字标识优先级低于非数字标识；两个数字标识必须按数值比较。
            (true, false) => false,
            (false, true) => true,
            (true, true) => match (next_part.parse::<u64>(), current_part.parse::<u64>()) {
                (Ok(next), Ok(current)) => next > current,
                // 超出 u64 的数字标识不参与升级判定，避免溢出或误报。
                _ => false,
            },
            _ => next_part > current_part,
        };
    }
    next.prerelease.len() > current.prerelease.len()
}

#[cfg(test)]
mod tests {
    use super::is_newer_version;

    #[test]
    fn compares_numeric_versions_without_string_ordering() {
        assert!(is_newer_version("1.10.0", "1.9.9"));
        assert!(!is_newer_version("1.9.9", "1.10.0"));
        assert!(!is_newer_version("1.0.1", "1.0.1"));
    }

    #[test]
    fn compares_prerelease_identifiers_in_semver_order() {
        assert!(is_newer_version("1.0.0", "1.0.0-rc.1"));
        assert!(is_newer_version("1.0.0-rc.10", "1.0.0-rc.2"));
        assert!(is_newer_version("1.0.0-rc.1", "1.0.0-beta.9"));
        assert!(!is_newer_version("1.0.0-alpha", "1.0.0-alpha.1"));
        assert!(is_newer_version("1.0.0-rc.alpha", "1.0.0-rc.1"));
        assert!(!is_newer_version("1.0.0-1", "1.0.0-alpha"));
    }

    #[test]
    fn ignores_build_metadata() {
        assert!(!is_newer_version("1.0.0+build.2", "1.0.0+build.1"));
        assert!(is_newer_version("1.0.1+build", "1.0.0"));
    }

    #[test]
    fn rejects_invalid_versions_without_panicking() {
        for invalid in ["", "v1.0.0", "1.0", "1.0.0.0", "01.0.0", "1.0.0-", "1.0.0-01", "1.0.0+", "1.0.0+a+b", "1.0.0-α", "184467440737095516160.0.0"] {
            assert!(!is_newer_version(invalid, "1.0.0"), "不应接受新版本：{}", invalid);
            assert!(!is_newer_version("1.0.1", invalid), "不应接受当前版本：{}", invalid);
        }
    }
}

async fn check_shell_update_channel(app: AppHandle, state: State<'_, Mutex<AppConfig>>, server_url: Option<String>, channel: Option<&str>) -> Result<serde_json::Value, String> {
    let (server, url_channel) = match server_url.as_deref().map(str::trim).filter(|value| !value.is_empty()) {
        Some(requested_server) => resolve_update_target(requested_server)?,
        None => (active_url(&app, &state)?, "stable"),
    };
    let channel = match channel {
        Some(value) => update_channel(Some(value))?,
        None => url_channel,
    };
    let url = endpoint_for_channel(&server, env!("CARGO_PKG_VERSION"), channel);
    let client = reqwest::Client::builder().timeout(Duration::from_secs(15)).build().map_err(|error| error.to_string())?;
    let response = client.get(&url).send().await.map_err(|error| error.to_string())?;
    if response.status() == reqwest::StatusCode::NO_CONTENT {
        let current = env!("CARGO_PKG_VERSION");
        return Ok(serde_json::json!({
            "status": "up-to-date", "available": false, "has_update": false,
            "version": current, "latest_version": current, "notes": "", "notes_lines": [],
            "url": "", "signature": "", "channel": channel, "auto_notify": channel == "stable",
            "force_update": false, "min_supported_version": "0.0.0", "server": server
        }));
    }
    let response = response.error_for_status().map_err(|error| error.to_string())?;
    let metadata: serde_json::Value = response.json().await.map_err(|error| error.to_string())?;
    let version = metadata.get("version").and_then(|item| item.as_str()).ok_or("更新响应缺少 version")?;
    let artifact = if metadata.get("url").is_some() && metadata.get("signature").is_some() {
        metadata.clone()
    } else {
        metadata.get("platforms").and_then(|item| item.as_object()).and_then(|items| items.get(&updater_key()))
            .cloned().ok_or("当前平台没有可用更新")?
    };
    let notes = artifact.get("notes").or_else(|| metadata.get("notes")).and_then(|item| item.as_str()).unwrap_or("");
    let notes_lines = artifact.get("notes_lines").or_else(|| metadata.get("notes_lines")).cloned()
        .unwrap_or_else(|| serde_json::json!(notes.lines().collect::<Vec<_>>()));
    let release_channel = artifact.get("channel").or_else(|| metadata.get("channel")).and_then(|item| item.as_str()).unwrap_or(channel);
    let auto_notify = artifact.get("auto_notify").or_else(|| metadata.get("auto_notify")).and_then(|item| item.as_bool())
        .unwrap_or(release_channel == "stable") && release_channel != "beta";
    let force_update = artifact.get("force_update").or_else(|| metadata.get("force_update")).and_then(|item| item.as_bool()).unwrap_or(false);
    let min_supported_version = artifact.get("min_supported_version").or_else(|| metadata.get("min_supported_version"))
        .and_then(|item| item.as_str()).unwrap_or("0.0.0");
    let download_url = artifact.get("url").and_then(|item| item.as_str()).unwrap_or("");
    let signature = artifact.get("signature").and_then(|item| item.as_str()).unwrap_or("");
    if download_url.is_empty() || signature.is_empty() { return Err("更新产物缺少签名或下载地址".into()); }
    // 元数据无效时明确报错，不能把异常版本当成可安装更新。
    SemVersion::parse(version).map_err(|error| error)?;
    SemVersion::parse(env!("CARGO_PKG_VERSION")).map_err(|error| error)?;
    let available = is_newer_version(version, env!("CARGO_PKG_VERSION"));
    Ok(serde_json::json!({
        "status": if available { "ready" } else { "up-to-date" },
        "available": available, "has_update": available,
        "version": version, "latest_version": version, "notes": notes, "notes_lines": notes_lines,
        "channel": release_channel, "auto_notify": auto_notify, "force_update": force_update,
        "min_supported_version": min_supported_version,
        "url": download_url, "signature": signature, "server": server
    }))
}

/// 命令注册统一在 bridge.rs 中完成；保留原签名以兼容现有桥接与权限配置。
pub async fn check_shell_update(app: AppHandle, state: State<'_, Mutex<AppConfig>>, server_url: Option<String>) -> Result<serde_json::Value, String> {
    check_shell_update_channel(app, state, server_url, None).await
}

#[cfg(test)]
mod channel_tests {
    use super::{endpoint_for_channel, resolve_update_target, split_server_channel, update_channel};

    #[test]
    fn appends_channel_to_update_endpoint() {
        assert!(endpoint_for_channel("https://hub.example.com", "1.0.0", "beta").ends_with("/1.0.0?channel=beta"));
        assert_eq!(update_channel(None), Ok("stable"));
        assert!(update_channel(Some("nightly")).is_err());
    }

    #[test]
    fn bridge_url_channel_is_removed_from_server_origin() {
        let (server, channel) = split_server_channel("https://hub.example.com?channel=beta").unwrap();
        assert_eq!(server, "https://hub.example.com");
        assert_eq!(channel, "beta");
    }

    #[test]
    fn bridge_beta_target_is_extracted_before_strict_url_validation() {
        let (server, channel) = resolve_update_target("https://hub.example.com?channel=beta").unwrap();
        assert_eq!(server, "https://hub.example.com");
        assert_eq!(channel, "beta");
        assert!(resolve_update_target("https://hub.example.com?channel=beta&unexpected=1").is_err());
        assert!(resolve_update_target("https://hub.example.com?channel=nightly").is_err());
    }
}

/// 命令注册统一在 bridge.rs 中完成，此处不再重复标注 #[tauri::command]。
pub async fn install_shell_update(app: AppHandle, state: State<'_, Mutex<AppConfig>>, payload: Option<serde_json::Value>) -> Result<(), String> {
    let requested_server = payload.as_ref()
        .and_then(|item| item.get("server"))
        .and_then(|value| value.as_str())
        .map(str::to_string);
    let requested_channel = payload.as_ref().and_then(|item| item.get("channel")).and_then(|value| value.as_str()).map(str::to_string);
    let expected_version = payload.and_then(|item| item.get("version").and_then(|value| value.as_str()).map(str::to_string));
    let (server, url_channel) = match requested_server.as_deref().map(str::trim).filter(|value| !value.is_empty()) {
        Some(requested_server) => resolve_update_target(requested_server)?,
        None => (active_url(&app, &state)?, "stable"),
    };
    let channel = match requested_channel { Some(value) => update_channel(Some(&value))?, None => url_channel };
    let url = endpoint_for_channel(&server, env!("CARGO_PKG_VERSION"), channel);
    let endpoint_url = Url::parse(&url).map_err(|error| error.to_string())?;
    // endpoints(...) 自身返回 Result，须先解包再 build()。
    let updater = app
        .updater_builder()
        .endpoints(vec![endpoint_url])
        .map_err(|error| error.to_string())?
        .build()
        .map_err(|error| error.to_string())?;
    let update = updater.check().await.map_err(|error| error.to_string())?.ok_or("没有可安装更新")?;
    if let Some(version) = expected_version { if update.version != version { return Err("待安装版本已变化，请重新检查".into()); } }
    let progress_app = app.clone();
    let finish_app = app.clone();
    let mut last_emit = Instant::now() - Duration::from_secs(1);
    let mut downloaded: u64 = 0;
    update.download_and_install(move |chunk_length, content_length| {
        // 首个参数是本次增量，第二个参数才是可选总大小。
        downloaded = downloaded.saturating_add(chunk_length as u64);
        let total = content_length.unwrap_or(0);
        let now = Instant::now();
        // 下载回调较密集，最多每 400ms 推送一次，并保证最终 100% 可见。
        let complete = total > 0 && downloaded >= total;
        if !complete && now.duration_since(last_emit) < Duration::from_millis(400) { return; }
        last_emit = now;
        let percent = if total == 0 { 0 } else { ((downloaded.min(total) as f64 / total as f64) * 100.0).round() as u8 };
        crate::bridge::emit_native(&progress_app, "updater", serde_json::json!({
            "status": "downloading", "downloaded": downloaded, "total": total, "percent": percent
        }));
    }, move || {
        // Windows NSIS 可能立即退出主进程，必须在下载完成回调内先通知前端。
        crate::bridge::emit_native(&finish_app, "updater", serde_json::json!({"status": "installing"}));
    }).await.map_err(|error| error.to_string())?;
    app.restart();
}
