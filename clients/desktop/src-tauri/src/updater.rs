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

/// 显式服务器地址优先；空白值视为未提供并回退到当前连接服务器。
fn update_server(_app: &AppHandle, state: &State<'_, Mutex<AppConfig>>, server_url: Option<String>) -> Result<String, String> {
    match server_url {
        Some(value) if !value.trim().is_empty() => {
            Ok(AppConfig::validate_url(&value)?.to_string().trim_end_matches('/').to_string())
        }
        _ => active_url(_app, state),
    }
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

/// 端点：{server_url}/api/client/tauri-updater/{target}/{arch}/{current_version}
pub fn endpoint(server: &str, current: &str) -> String {
    format!("{}/api/client/tauri-updater/{}/{}/{}", server.trim_end_matches('/'), target_key(), arch_key(), current)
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

/// 命令注册统一在 bridge.rs 中完成，此处不再重复标注 #[tauri::command]。
pub async fn check_shell_update(app: AppHandle, state: State<'_, Mutex<AppConfig>>, server_url: Option<String>) -> Result<serde_json::Value, String> {
    let server = update_server(&app, &state, server_url)?;
    let url = endpoint(&server, env!("CARGO_PKG_VERSION"));
    let client = reqwest::Client::builder().timeout(Duration::from_secs(15)).build().map_err(|error| error.to_string())?;
    let response = client.get(&url).send().await.map_err(|error| error.to_string())?;
    if response.status() == reqwest::StatusCode::NO_CONTENT {
        let current = env!("CARGO_PKG_VERSION");
        return Ok(serde_json::json!({
            "status": "up-to-date", "available": false, "has_update": false,
            "version": current, "latest_version": current, "notes": "", "url": "", "signature": "",
            "server": server
        }));
    }
    let response = response.error_for_status().map_err(|error| error.to_string())?;
    let metadata: serde_json::Value = response.json().await.map_err(|error| error.to_string())?;
    let version = metadata.get("version").and_then(|item| item.as_str()).ok_or("更新响应缺少 version")?;
    let notes = metadata.get("notes").and_then(|item| item.as_str()).unwrap_or("");
    let artifact = if metadata.get("url").is_some() && metadata.get("signature").is_some() {
        metadata.clone()
    } else {
        metadata.get("platforms").and_then(|item| item.as_object()).and_then(|items| items.get(&updater_key()))
            .cloned().ok_or("当前平台没有可用更新")?
    };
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
        "version": version, "latest_version": version, "notes": notes,
        "url": download_url, "signature": signature, "server": server
    }))
}

/// 命令注册统一在 bridge.rs 中完成，此处不再重复标注 #[tauri::command]。
pub async fn install_shell_update(app: AppHandle, state: State<'_, Mutex<AppConfig>>, payload: Option<serde_json::Value>) -> Result<(), String> {
    let requested_server = payload.as_ref()
        .and_then(|item| item.get("server"))
        .and_then(|value| value.as_str())
        .map(str::to_string);
    let expected_version = payload.and_then(|item| item.get("version").and_then(|value| value.as_str()).map(str::to_string));
    let server = update_server(&app, &state, requested_server)?;
    let url = endpoint(&server, env!("CARGO_PKG_VERSION"));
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
