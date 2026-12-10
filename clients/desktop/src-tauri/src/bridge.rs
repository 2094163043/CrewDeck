use crate::config::{resolve_startup_target, AppConfig, BridgeConfig, ServerProfile, StartupTarget};
use crate::local_hub;
use crate::pc_bridge;
use crate::updater;
use serde::Serialize;
use std::net::{Ipv4Addr, Ipv6Addr};
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_notification::NotificationExt;
use url::Url;

#[derive(Serialize)]
pub struct NativeState {
    config: AppConfig,
    active_server: Option<ServerProfile>,
    native: NativeInfo,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct NativeInfo {
    version: &'static str,
    protocol_version: u8,
    platform: &'static str,
    arch: &'static str,
    capabilities: Capabilities,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Capabilities {
    updater: bool,
    pc_bridge: bool,
    server_switcher: bool,
    notify: bool,
    theme_sync: bool,
}

// 按目标平台条件编译，未覆盖的平台回退为 unknown，避免非 Linux/macOS/Windows 目标直接编译失败。
#[cfg(target_os = "windows")]
fn platform_name() -> &'static str { "windows" }

#[cfg(target_os = "macos")]
fn platform_name() -> &'static str { "macos" }

#[cfg(target_os = "linux")]
fn platform_name() -> &'static str { "linux" }

#[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
fn platform_name() -> &'static str { "unknown" }

fn arch_name() -> &'static str {
    if cfg!(target_arch = "aarch64") { "aarch64" } else if cfg!(target_arch = "x86_64") { "x86_64" }
    else if cfg!(target_arch = "x86") { "x86" } else { "unknown" }
}

pub fn connect_page_url() -> Result<Url, String> {
    #[cfg(windows)]
    let value = "http://tauri.localhost/index.html";
    #[cfg(not(windows))]
    let value = "tauri://localhost/index.html";
    Url::parse(value).map_err(|error| error.to_string())
}

/// 首帧脚本与六端 bridge-shim 完全一致，并在绘制前恢复上次主题。
pub fn initialization_script(theme: &str, background_hex: &str) -> String {
    let shim = include_str!("../../../shared/bridge-contract/bridge-shim.js");
    format!(
        r#"(function(){{
          function applyInitialLook() {{
            try {{
              if (document && document.documentElement) {{
                var saved = localStorage.getItem('tailai_theme') || {theme:?};
                var dark = saved === 'dark' || (saved === 'system' && matchMedia('(prefers-color-scheme: dark)').matches);
                document.documentElement.dataset.theme = dark ? 'dark' : 'light';
                document.documentElement.style.backgroundColor = {background_hex:?};
                var meta = document.querySelector('meta[name="theme-color"]');
                if (meta) meta.setAttribute('content', dark ? '#0b0e14' : '#f6f7fa');
                return true;
              }}
            }} catch (_) {{}}
            return false;
          }}
          if (!applyInitialLook() && typeof document !== 'undefined' && typeof document.addEventListener === 'function') {{
            document.addEventListener('DOMContentLoaded', applyInitialLook, {{ once: true }});
          }}
          window.__TAILAI_SHELL_VERSION = {shell_version:?};
          window.__TAILAI_INITIAL_THEME = {theme:?};
          window.__TAILAI_SHELL_PLATFORM = {shell_platform:?};
          window.__TAILAI_SHELL_ARCH = {shell_arch:?};
          window.__tailaiNavigate = function(url) {{ window.location.assign(url); }};
          window.addEventListener('tailai-native', function(event) {{
            if (typeof window.__tailaiNativeEvent === 'function') window.__tailaiNativeEvent(event.detail.type, event.detail.payload);
          }});
        }})();
        {shim}"#,
        theme = theme,
        shell_version = env!("CARGO_PKG_VERSION"),
        shell_platform = platform_name(),
        shell_arch = arch_name(),
        background_hex = background_hex,
        shim = shim
    )
}

/// 同时通过 Tauri 事件与页面 CustomEvent 下发原生事件，供托盘菜单等原生入口复用。
pub fn emit_native(app: &AppHandle, event_type: &str, payload: serde_json::Value) {
    let _ = app.emit("tailai://native", serde_json::json!({ "type": event_type, "payload": payload }));
    if let Some(window) = app.get_webview_window("main") {
        let detail = serde_json::to_string(&serde_json::json!({ "type": event_type, "payload": payload })).unwrap_or_default();
        let script = format!("window.dispatchEvent(new CustomEvent('tailai-native', {{detail: {}}}));", detail);
        let _ = window.eval(&script);
    }
}

#[tauri::command]
pub async fn tailai_get_state(state: State<'_, Mutex<AppConfig>>) -> Result<NativeState, String> {
    let config = state.lock().map_err(|_| "配置锁不可用".to_string())?.clone();
    let active_server = config.active_server().cloned();
    Ok(NativeState {
        config,
        active_server,
        native: NativeInfo {
            version: env!("CARGO_PKG_VERSION"), protocol_version: 1,
            platform: platform_name(), arch: arch_name(),
            capabilities: Capabilities { updater: true, pc_bridge: true, server_switcher: true, notify: true, theme_sync: true },
        },
    })
}

#[tauri::command]
pub async fn tailai_set_theme(app: AppHandle, state: State<'_, Mutex<AppConfig>>, theme: String, bg_hex: Option<String>) -> Result<String, String> {
    if !matches!(theme.as_str(), "light" | "dark" | "system") { return Err("主题仅支持 light、dark 或 system".into()); }
    let mut config = state.lock().map_err(|_| "配置锁不可用".to_string())?;
    config.theme = theme.clone();
    crate::config::save(&app, &config)?;
    drop(config);
    if let Some(window) = app.get_webview_window("main") {
        let native_theme = match theme.as_str() {
            "dark" => Some(tauri::Theme::Dark),
            "light" => Some(tauri::Theme::Light),
            _ => None,
        };
        let _ = window.set_theme(native_theme);
        let fallback = if theme == "dark" {
            tauri::webview::Color(11, 14, 20, 255)
        } else {
            tauri::webview::Color(246, 247, 250, 255)
        };
        let background = bg_hex.as_deref().and_then(parse_background_hex).unwrap_or(fallback);
        let _ = window.set_background_color(Some(background));
    }
    emit_native(&app, "theme", serde_json::json!({ "theme": theme, "bgHex": bg_hex }));
    Ok(theme)
}

#[tauri::command]
pub async fn tailai_save_servers(app: AppHandle, state: State<'_, Mutex<AppConfig>>, servers: Vec<ServerProfile>, active_server_id: String) -> Result<(), String> {
    let mut config = state.lock().map_err(|_| "配置锁不可用".to_string())?;
    let mut ids = std::collections::HashSet::new();
    for server in &servers {
        if server.name.trim().is_empty() || !ids.insert(server.id.clone()) { return Err("服务器名称为空或标识重复".into()); }
        AppConfig::validate_url(&server.url)?;
    }
    if !active_server_id.is_empty() && !servers.iter().any(|server| server.id == active_server_id) {
        return Err("当前服务器不在档案列表中".into());
    }
    config.servers = servers;
    config.active_server_id = active_server_id;
    crate::config::save(&app, &config)
}

#[tauri::command]
pub async fn tailai_connect_server(app: AppHandle, state: State<'_, Mutex<AppConfig>>, server_id: String) -> Result<String, String> {
    let target = {
        let mut config = state.lock().map_err(|_| "配置锁不可用".to_string())?;
        if !config.servers.iter().any(|server| server.id == server_id) { return Err("服务器档案不存在".into()); }
        config.active_server_id = server_id;
        crate::config::save(&app, &config)?;
        resolve_startup_target(&config, local_hub::has_local_backend(&app))
    };
    let destination = match target {
        StartupTarget::Picker => return Err("所选工作台暂不可用，请重新选择".into()),
        StartupTarget::LocalBoot => {
            // 引擎就绪最多需要 20 秒，放到阻塞线程，避免卡住桌面事件循环。
            let handle = app.clone();
            let url = tauri::async_runtime::spawn_blocking(move || local_hub::ensure_started(&handle))
                .await
                .map_err(|error| format!("本机引擎启动任务失败：{error}"))??;
            Url::parse(&url).map_err(|error| error.to_string())?
        }
        StartupTarget::Remote(url) => {
            // 切到远程工作台后立即释放内置后端及其模型子进程。
            local_hub::stop(&app);
            url
        }
    };
    if let Some(window) = app.get_webview_window("main") {
        window.navigate(destination.clone()).map_err(|error| error.to_string())?;
    }
    Ok(destination.to_string())
}

#[tauri::command]
pub async fn tailai_notify(app: AppHandle, title: String, body: String, scope: String, id: String) -> Result<bool, String> {
    if title.trim().is_empty() { return Err("通知标题不能为空".into()); }
    let _ = (scope, id);
    let body = if body.is_empty() { title.clone() } else { body };
    app.notification().builder().title(title).body(body).show().map_err(|error| error.to_string())?;
    Ok(true)
}

/// 与 shared/bridge-contract/bridge-shim.js 中的 invoke("open_server_picker") 对齐。
#[tauri::command]
pub async fn tailai_open_server_picker(app: AppHandle) -> Result<(), String> {
    if let Some(window) = app.get_webview_window("main") {
        window.navigate(connect_page_url()?).map_err(|error| error.to_string())?;
        window.show().map_err(|error| error.to_string())?;
        window.set_focus().map_err(|error| error.to_string())?;
    }
    Ok(())
}

/// 外链与手动下载地址保留完整路径、查询参数和片段，不能复用服务器地址的补斜杠逻辑。
fn validate_external(value: &str) -> Result<Url, String> {
    let url = Url::parse(value.trim()).map_err(|_| "外部地址格式无效".to_string())?;
    let host = url.host().ok_or("外部地址缺少主机名")?;
    if !url.username().is_empty() || !url.password().is_none() {
        return Err("外部地址不能包含用户名或密码".into());
    }
    let loopback_http = url.scheme() == "http" && match &host {
        url::Host::Ipv4(ip) => *ip == Ipv4Addr::LOCALHOST,
        url::Host::Ipv6(ip) => *ip == Ipv6Addr::LOCALHOST,
        url::Host::Domain(domain) => domain.eq_ignore_ascii_case("localhost"),
    };
    let tailscale_http = url.scheme() == "http" && match &host {
        url::Host::Ipv4(ip) => {
            let octets = ip.octets();
            octets[0] == 100 && (64..=127).contains(&octets[1])
        }
        _ => false,
    };
    if url.scheme() != "https" && !loopback_http && !tailscale_http {
        return Err("仅允许 HTTPS、本机回环 HTTP 或 Tailscale 100.64.0.0/10 HTTP 地址".into());
    }
    Ok(url)
}

/// 仅接受 #RRGGBB，格式不正确时由调用方回退到当前主题的默认背景色。
fn parse_background_hex(value: &str) -> Option<tauri::webview::Color> {
    let hex = value.strip_prefix('#')?;
    if hex.len() != 6 || !hex.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return None;
    }
    Some(tauri::webview::Color(
        u8::from_str_radix(&hex[0..2], 16).ok()?,
        u8::from_str_radix(&hex[2..4], 16).ok()?,
        u8::from_str_radix(&hex[4..6], 16).ok()?,
        255,
    ))
}

#[tauri::command]
pub async fn tailai_open_external(url: String) -> Result<(), String> {
    let url = validate_external(&url)?;
    tauri_plugin_opener::open_url(url.as_str(), None::<&str>).map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn tailai_check_shell_update(app: AppHandle, state: State<'_, Mutex<AppConfig>>, server_url: Option<String>) -> Result<serde_json::Value, String> {
    updater::check_shell_update(app, state, server_url).await
}

#[tauri::command]
pub async fn tailai_install_shell_update(app: AppHandle, state: State<'_, Mutex<AppConfig>>, payload: Option<serde_json::Value>) -> Result<(), String> {
    updater::install_shell_update(app, state, payload).await
}

#[tauri::command]
pub async fn tailai_pc_bridge_status(state: State<'_, pc_bridge::PcBridgeState>) -> Result<pc_bridge::PcBridgeStatus, String> {
    pc_bridge::pc_bridge_status(state).await
}

#[tauri::command]
pub async fn tailai_pc_bridge_start(app: AppHandle, state: State<'_, pc_bridge::PcBridgeState>, cfg: BridgeConfig) -> Result<pc_bridge::PcBridgeStatus, String> {
    pc_bridge::pc_bridge_start(app, state, cfg).await
}

#[tauri::command]
pub async fn tailai_pc_bridge_stop(state: State<'_, pc_bridge::PcBridgeState>) -> Result<pc_bridge::PcBridgeStatus, String> {
    pc_bridge::pc_bridge_stop(state).await
}

#[cfg(test)]
mod tests {
    use super::{initialization_script, validate_external};

    #[test]
    fn initialization_script_is_safe_before_document_element_exists() {
        let script = initialization_script("dark", "#0b0e14");
        let guard = script.find("if (document && document.documentElement)").expect("首帧脚本必须判空");
        let theme = script.find("document.documentElement.dataset.theme").expect("首帧脚本必须设置主题");
        let background = script.find("document.documentElement.style.backgroundColor").expect("首帧脚本必须设置背景色");
        assert!(guard < theme && theme < background, "主题与背景色必须在判空之后设置");
        assert!(script.contains("document.addEventListener('DOMContentLoaded', applyInitialLook, { once: true })"));
        assert!(script.contains("TailAINative"), "首帧失败不能阻断原生桥接注入");
    }

    #[test]
    fn external_download_keeps_exe_path_without_trailing_slash() {
        let url = validate_external("https://example.com/downloads/TailAI-1.0.2.exe").unwrap();
        assert_eq!(url.path(), "/downloads/TailAI-1.0.2.exe");
    }

    #[test]
    fn external_download_keeps_query_and_fragment() {
        let url = validate_external("https://example.com/download.exe?a=1#b").unwrap();
        assert_eq!(url.query(), Some("a=1"));
        assert_eq!(url.fragment(), Some("b"));
    }

    #[test]
    fn external_rejects_credentials_and_invalid_protocols() {
        for value in [
            "https://user:pass@example.com/download.exe",
            "http://user@example.com/download.exe",
            "ftp://example.com/download.exe",
            "file:///C:/TailAI.exe",
        ] {
            assert!(validate_external(value).is_err(), "不应接受外部地址：{}", value);
        }
    }

    #[test]
    fn external_allows_loopback_and_tailscale_http() {
        for value in [
            "http://127.0.0.1:8080/download.exe",
            "http://localhost:8080/download.exe",
            "http://[::1]:8080/download.exe",
            "http://100.64.0.1/download.exe",
            "http://100.127.255.254/download.exe",
        ] {
            assert!(validate_external(value).is_ok(), "应接受外部地址：{}", value);
        }
        assert!(validate_external("http://100.63.255.254/download.exe").is_err());
        assert!(validate_external("http://100.128.0.1/download.exe").is_err());
    }

    #[test]
    fn native_permissions_cover_all_registered_commands() {
        let value: serde_json::Value = serde_json::from_str(include_str!(
            "../permissions/tailai-commands.json"
        ))
        .expect("原生命令权限文件必须是有效 JSON");
        let permissions = value["permission"]
            .as_array()
            .expect("权限文件必须包含 permission 数组");
        let mut workbench = Vec::new();
        let mut local = Vec::new();
        for permission in permissions {
            let identifier = permission["identifier"].as_str().expect("权限必须有标识符");
            let commands = permission["commands"]["allow"]
                .as_array()
                .expect("权限必须声明 commands.allow");
            let names: Vec<String> = commands
                .iter()
                .map(|command| command.as_str().expect("命令名必须是字符串").to_string())
                .collect();
            match identifier {
                "allow-tailai-workbench-bridge" => workbench = names,
                "allow-tailai-local-connect" => local = names,
                _ => panic!("出现未约定的权限：{}", identifier),
            }
        }
        assert_eq!(
            workbench,
            vec![
                "tailai_set_theme",
                "tailai_notify",
                "tailai_open_server_picker",
                "tailai_open_external",
                "tailai_check_shell_update",
                "tailai_install_shell_update",
                "tailai_pc_bridge_status",
                "tailai_pc_bridge_start",
                "tailai_pc_bridge_stop",
            ]
        );
        assert_eq!(
            local,
            vec!["tailai_get_state", "tailai_save_servers", "tailai_connect_server"]
        );
        let mut all_commands = workbench;
        all_commands.extend(local);
        all_commands.sort();
        let mut expected = vec![
            "tailai_set_theme",
            "tailai_notify",
            "tailai_open_server_picker",
            "tailai_open_external",
            "tailai_check_shell_update",
            "tailai_install_shell_update",
            "tailai_pc_bridge_status",
            "tailai_pc_bridge_start",
            "tailai_pc_bridge_stop",
            "tailai_get_state",
            "tailai_save_servers",
            "tailai_connect_server",
        ];
        expected.sort();
        assert_eq!(all_commands, expected, "权限必须完整覆盖 12 个注册命令");
    }

    #[test]
    fn default_capability_does_not_grant_local_connect_commands() {
        let value: serde_json::Value = serde_json::from_str(include_str!(
            "../capabilities/default.json"
        ))
        .expect("默认能力文件必须是有效 JSON");
        let permissions = value["permissions"]
            .as_array()
            .expect("默认能力必须包含 permissions 数组");
        let names: Vec<&str> = permissions
            .iter()
            .map(|permission| permission.as_str().expect("权限名必须是字符串"))
            .collect();
        assert!(names.contains(&"allow-tailai-workbench-bridge"));
        assert!(!names.contains(&"allow-tailai-local-connect"));
    }

    #[test]
    fn local_connect_capability_is_local_only_and_registered() {
        let local: serde_json::Value = serde_json::from_str(include_str!(
            "../capabilities/local-connect.json"
        ))
        .expect("本地连接能力文件必须是有效 JSON");
        assert_eq!(local["local"].as_bool(), Some(true));
        assert!(local.get("remote").is_none(), "本地连接页不能配置远程来源");

        let config: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json"))
                .expect("Tauri 配置必须是有效 JSON");
        assert_eq!(
            config["app"]["security"]["capabilities"],
            serde_json::json!(["default", "local-connect"])
        );
    }
}
