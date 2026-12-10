use serde::{Deserialize, Serialize};
use std::fs;
use std::net::IpAddr;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager};
use url::Url;

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct ServerProfile {
    pub id: String,
    pub name: String,
    pub url: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct BridgeConfig {
    pub server_url: String,
    pub token: String,
    #[serde(default)]
    pub workspace_root: String,
    pub heartbeat_interval: Option<u32>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct AppConfig {
    pub servers: Vec<ServerProfile>,
    pub active_server_id: String,
    pub theme: String,
}

impl Default for AppConfig {
    fn default() -> Self {
        Self { servers: Vec::new(), active_server_id: String::new(), theme: "system".into() }
    }
}

/// 桌面端首次启动或恢复工作台时采用的唯一目标。
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum StartupTarget {
    Picker,
    LocalBoot,
    Remote(Url),
}

impl AppConfig {
    pub fn active_server(&self) -> Option<&ServerProfile> {
        if self.active_server_id.is_empty() { return None; }
        self.servers.iter().find(|item| item.id == self.active_server_id)
    }

    /// 只有明确选中的本机档案才优先使用内置引擎。
    pub fn prefers_local_workbench(&self) -> bool {
        self.active_server()
            .map(|server| is_loopback_url(&server.url))
            .unwrap_or(false)
    }

    pub fn validate_url(value: &str) -> Result<Url, String> {
        let mut url = Url::parse(value.trim()).map_err(|_| "服务器地址格式无效".to_string())?;
        if !url.username().is_empty() || !url.password().is_none() || url.query().is_some() || url.fragment().is_some() {
            return Err("服务器地址不能包含凭据、查询参数或片段".into());
        }
        let loopback_http = url.scheme() == "http" && matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "::1"));
        let tailnet_http = url.scheme() == "http" && url.host_str()
            .and_then(|host| host.parse::<IpAddr>().ok())
            .map(|ip| match ip {
                IpAddr::V4(value) => value.octets()[0] == 100 && (64..=127).contains(&value.octets()[1]),
                IpAddr::V6(_) => false,
            }).unwrap_or(false);
        if url.scheme() != "https" && !loopback_http && !tailnet_http {
            return Err("仅允许 HTTPS、本机回环 HTTP 或 Tailscale 100.64.0.0/10 HTTP 地址".into());
        }
        if url.host_str().is_none() {
            return Err("服务器地址缺少主机名".into());
        }
        if !url.path().ends_with('/') {
            url.set_path(&format!("{}/", url.path()));
        }
        Ok(url)
    }

    pub fn validate(&self) -> Result<(), String> {
        if !matches!(self.theme.as_str(), "light" | "dark" | "system") {
            return Err("主题值无效".into());
        }
        for server in &self.servers {
            if server.id.is_empty() || server.name.trim().is_empty() {
                return Err("服务器档案缺少名称或标识".into());
            }
            Self::validate_url(&server.url)?;
        }
        Ok(())
    }
}

/// 判断服务器地址是否指向当前电脑的回环服务。
pub fn is_loopback_url(value: &str) -> bool {
    Url::parse(value.trim())
        .ok()
        .and_then(|url| url.host_str().map(str::to_owned))
        .map(|host| matches!(host.as_str(), "127.0.0.1" | "localhost" | "::1" | "[::1]"))
        .unwrap_or(false)
}

/// 无已激活档案时始终回到选择页，只有明确选中的本机档案才允许启动内置引擎。
pub fn resolve_startup_target(config: &AppConfig, has_local_backend: bool) -> StartupTarget {
    let Some(server) = config.active_server() else { return StartupTarget::Picker; };
    if is_loopback_url(&server.url) {
        return if has_local_backend { StartupTarget::LocalBoot } else { StartupTarget::Picker };
    }
    match AppConfig::validate_url(&server.url) {
        Ok(url) => StartupTarget::Remote(url),
        Err(_) => StartupTarget::Picker,
    }
}

pub fn config_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app.path().app_config_dir().map_err(|error| error.to_string())?.join("config.json"))
}

pub fn load(app: &AppHandle) -> AppConfig {
    let path = match config_path(app) { Ok(path) => path, Err(_) => return AppConfig::default() };
    load_from_path(&path)
}

pub fn load_from_path(path: &Path) -> AppConfig {
    let content = match fs::read_to_string(path) { Ok(content) => content, Err(_) => return AppConfig::default() };
    let config: AppConfig = serde_json::from_str(&content).unwrap_or_default();
    if config.validate().is_err() { AppConfig::default() } else { config }
}

pub fn save(app: &AppHandle, config: &AppConfig) -> Result<(), String> {
    let path = config_path(app)?;
    save_to_path(&path, config)
}

pub fn save_to_path(path: &Path, config: &AppConfig) -> Result<(), String> {
    config.validate()?;
    if let Some(parent) = path.parent() { fs::create_dir_all(parent).map_err(|error| error.to_string())?; }
    let nonce = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_nanos();
    let temporary = path.with_extension(format!("{}.tmp", nonce));
    let bytes = serde_json::to_vec_pretty(config).map_err(|error| error.to_string())?;
    fs::write(&temporary, bytes).map_err(|error| error.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&temporary, fs::Permissions::from_mode(0o600)).map_err(|error| error.to_string())?;
    }
    fs::rename(&temporary, path).map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::{load_from_path, resolve_startup_target, save_to_path, AppConfig, ServerProfile, StartupTarget};
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    static NEXT_PATH: AtomicU64 = AtomicU64::new(0);

    struct TestConfigPath(PathBuf);

    impl Drop for TestConfigPath {
        fn drop(&mut self) {
            let _ = std::fs::remove_file(&self.0);
        }
    }

    fn test_config_path() -> TestConfigPath {
        let nonce = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_nanos();
        let sequence = NEXT_PATH.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!("tailai-config-test-{}-{nonce}-{sequence}.json", std::process::id()));
        TestConfigPath(path)
    }

    fn local_server() -> ServerProfile {
        ServerProfile { id: "preset-local".into(), name: "本机工作台".into(), url: "http://127.0.0.1:18880".into() }
    }

    fn remote_server() -> ServerProfile {
        ServerProfile { id: "remote".into(), name: "远程工作台".into(), url: "https://example.com".into() }
    }

    fn assert_picker(config: &AppConfig) {
        assert!(config.active_server().is_none());
        assert!(!config.prefers_local_workbench());
        assert_eq!(resolve_startup_target(config, true), StartupTarget::Picker);
        assert_eq!(resolve_startup_target(config, false), StartupTarget::Picker);
    }

    #[test]
    fn missing_config_starts_with_picker() {
        let path = test_config_path();
        assert_picker(&load_from_path(&path.0));
    }

    #[test]
    fn empty_servers_start_with_picker() {
        assert_picker(&AppConfig::default());
    }

    #[test]
    fn empty_active_id_start_with_picker() {
        let config = AppConfig { servers: vec![local_server()], ..AppConfig::default() };
        assert_picker(&config);
    }

    #[test]
    fn unmatched_active_id_starts_with_picker() {
        let config = AppConfig { servers: vec![local_server(), remote_server()], active_server_id: "missing".into(), ..AppConfig::default() };
        assert_picker(&config);
    }

    #[test]
    fn selected_local_server_round_trip_starts_local_backend() {
        let path = test_config_path();
        let config = AppConfig { servers: vec![remote_server(), local_server()], active_server_id: "preset-local".into(), ..AppConfig::default() };
        save_to_path(&path.0, &config).unwrap();
        let restored = load_from_path(&path.0);
        assert_eq!(restored.active_server().map(|server| server.id.as_str()), Some("preset-local"));
        assert!(restored.prefers_local_workbench());
        assert_eq!(resolve_startup_target(&restored, true), StartupTarget::LocalBoot);
        assert_eq!(resolve_startup_target(&restored, false), StartupTarget::Picker);
    }

    #[test]
    fn selected_remote_server_round_trip_opens_remote_url() {
        let path = test_config_path();
        let config = AppConfig { servers: vec![local_server(), remote_server()], active_server_id: "remote".into(), ..AppConfig::default() };
        save_to_path(&path.0, &config).unwrap();
        let restored = load_from_path(&path.0);
        assert_eq!(restored.active_server().map(|server| server.id.as_str()), Some("remote"));
        assert!(!restored.prefers_local_workbench());
        assert_eq!(resolve_startup_target(&restored, true), StartupTarget::Remote(AppConfig::validate_url("https://example.com").unwrap()));
    }
}
