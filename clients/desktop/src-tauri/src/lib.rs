mod bridge;
mod config;
mod local_hub;
mod pc_bridge;
mod updater;

use config::{resolve_startup_target, AppConfig, StartupTarget};
use pc_bridge::PcBridgeState;
use std::sync::Mutex;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder};
use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_notification::NotificationExt;
use url::Url;

pub fn run() {
    let builder = tauri::Builder::default();
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
        if let Some(window) = app.get_webview_window("main") {
            let _ = window.unminimize();
            let _ = window.show();
            let _ = window.set_focus();
        }
    }));
    builder
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::Builder::new().build())
        .manage(Mutex::new(AppConfig::default()))
        .manage(PcBridgeState::default())
        .manage(Mutex::new(local_hub::ManagedLocalHub::default()))
        .setup(|app| {
            let config = config::load(app.handle());
            *app.state::<Mutex<AppConfig>>().lock().map_err(|_| "配置锁不可用")? = config.clone();
            let saved_theme = config.theme.clone();
            let (background_hex, background_color) = if saved_theme == "dark" {
                ("#0b0e14", tauri::webview::Color(11, 14, 20, 255))
            } else {
                ("#f6f7fa", tauri::webview::Color(246, 247, 250, 255))
            };
            let startup_target = resolve_startup_target(&config, local_hub::has_local_backend(app.handle()));
            let use_local_startup = startup_target == StartupTarget::LocalBoot;
            let url = match startup_target {
                StartupTarget::Picker => WebviewUrl::App("index.html".into()),
                StartupTarget::LocalBoot => WebviewUrl::App("boot.html".into()),
                StartupTarget::Remote(url) => WebviewUrl::External(url),
            };
            let window_builder = WebviewWindowBuilder::new(app, "main", url)
                .title("CrewDeck")
                .min_inner_size(360.0, 480.0)
                .inner_size(1280.0, 820.0)
                .visible(false)
                .background_color(background_color);
            // 原生标题栏在页面加载前就跟随已保存主题，避免首帧闪烁。
            let window_builder = match saved_theme.as_str() {
                "dark" => window_builder.theme(Some(tauri::Theme::Dark)),
                "light" => window_builder.theme(Some(tauri::Theme::Light)),
                _ => window_builder,
            };
            let window = window_builder
                .initialization_script(&bridge::initialization_script(&saved_theme, background_hex))
                .build()?;
            window.show()?;
            if use_local_startup {
                let handle = app.handle().clone();
                tauri::async_runtime::spawn_blocking(move || {
                    match local_hub::ensure_started(&handle) {
                        Ok(url) => {
                            if let Ok(url) = Url::parse(&url) {
                                if let Some(window) = handle.get_webview_window("main") {
                                    let _ = window.navigate(url);
                                }
                            }
                        }
                        Err(_) => {
                            // 内置引擎存在但启动失败时仍提供可操作的连接面板。
                            if let Some(window) = handle.get_webview_window("main") {
                                if let Ok(url) = bridge::connect_page_url() { let _ = window.navigate(url); }
                            }
                        }
                    }
                });
            }

            let open = MenuItem::with_id(app, "open_workbench", "打开工作台", true, None::<&str>)?;
            let picker = MenuItem::with_id(app, "switch_server", "切换工作台（本机 / 远程）", true, None::<&str>)?;
            let bridge_item = MenuItem::with_id(app, "toggle_bridge", "启停本机桥接", true, None::<&str>)?;
            let update = MenuItem::with_id(app, "check_update", "检查更新", true, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "退出 CrewDeck", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&open, &picker, &bridge_item, &update, &quit])?;
            let tray = TrayIconBuilder::with_id("tailai-main")
                .tooltip("CrewDeck")
                .icon(app.default_window_icon().cloned().ok_or("缺少托盘图标")?)
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id().as_ref() {
                    "open_workbench" => show_workbench(app),
                    "switch_server" => {
                        if let Some(window) = app.get_webview_window("main") {
                            if let Ok(url) = bridge::connect_page_url() { let _ = window.navigate(url); }
                            let _ = window.unminimize();
                            let _ = window.show();
                            let _ = window.set_focus();
                        }
                    }
                    "toggle_bridge" => {
                        let handle = app.clone();
                        tauri::async_runtime::spawn(async move {
                            // 成功派发桥接状态，失败派发错误对象，页面侧结构保持一致。
                            let payload = match pc_bridge::toggle(&handle).await {
                                Ok(status) => serde_json::to_value(status).unwrap_or_default(),
                                Err(error) => serde_json::json!({"error": error}),
                            };
                            bridge::emit_native(&handle, "pc-bridge", payload);
                        });
                    }
                    "check_update" => {
                        let handle = app.clone();
                        // 托盘操作也要唤醒主窗口，并让页面立即显示检查中状态。
                        if let Some(window) = handle.get_webview_window("main") {
                            let _ = window.unminimize();
                            let _ = window.show();
                            let _ = window.set_focus();
                        }
                        bridge::emit_native(&handle, "updater", serde_json::json!({"status": "checking"}));
                        tauri::async_runtime::spawn(async move {
                            // 只派发更新结果本身，不把 Rust Result 包装对象序列化给前端。
                            let payload = match bridge::tailai_check_shell_update(handle.clone(), handle.state::<Mutex<AppConfig>>(), None).await {
                                Ok(value) => value,
                                Err(error) => serde_json::json!({"status": "error", "error": error}),
                            };
                            if payload.get("available").and_then(|item| item.as_bool()) == Some(true) {
                                if let Some(version) = payload.get("latest_version").or_else(|| payload.get("version")).and_then(|item| item.as_str()) {
                                    // 窗口隐藏时用户也能从系统通知得知新版本。
                                    let _ = handle.notification().builder()
                                        .title(format!("发现 CrewDeck 新版本 v{}", version.trim_start_matches('v')))
                                        .body("打开 CrewDeck 即可查看并安装更新。")
                                        .show();
                                }
                            }
                            bridge::emit_native(&handle, "updater", payload);
                        });
                    }
                    "quit" => app.exit(0),
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let tauri::tray::TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
                        if let Some(window) = tray.app_handle().get_webview_window("main") {
                            let _ = window.unminimize();
                            let _ = window.show();
                            let _ = window.set_focus();
                        }
                    }
                })
                .build(app)?;
            let _ = tray;
            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .invoke_handler(tauri::generate_handler![
            bridge::tailai_get_state,
            bridge::tailai_set_theme,
            bridge::tailai_save_servers,
            bridge::tailai_connect_server,
            bridge::tailai_notify,
            bridge::tailai_open_server_picker,
            bridge::tailai_open_external,
            bridge::tailai_check_shell_update,
            bridge::tailai_install_shell_update,
            bridge::tailai_pc_bridge_status,
            bridge::tailai_pc_bridge_start,
            bridge::tailai_pc_bridge_stop,
        ])
        .build(tauri::generate_context!())
        .expect("CrewDeck 桌面端构建失败")
        .run(|app_handle, event| {
            if let tauri::RunEvent::Exit = event {
                local_hub::cleanup(app_handle);
                pc_bridge::cleanup(app_handle);
            }
        });
}

fn show_workbench(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        // 已离开连接页时只唤醒窗口，避免托盘操作导致工作台页面重新加载。
        let on_connect_page = window.url()
            .map(|url| url.scheme() == "tauri" || url.host_str() == Some("tauri.localhost"))
            .unwrap_or(true);
        if on_connect_page {
            navigate_to_active_workbench(app);
        }
        let _ = window.show();
        let _ = window.set_focus();
    }
}

/// 托盘与连接页共用同一工作台恢复逻辑，远程地址直接打开，本机地址先确保引擎就绪。
fn navigate_to_active_workbench(app: &tauri::AppHandle) {
    let target = app
        .state::<Mutex<AppConfig>>()
        .lock()
        .map(|config| resolve_startup_target(&config, local_hub::has_local_backend(app)))
        .unwrap_or(StartupTarget::Picker);
    match target {
        StartupTarget::Picker => {
            navigate_to_connect_page(app);
        }
        StartupTarget::Remote(url) => {
            local_hub::stop(app);
            if let Some(window) = app.get_webview_window("main") { let _ = window.navigate(url); }
        }
        StartupTarget::LocalBoot => {
            let handle = app.clone();
            tauri::async_runtime::spawn(async move {
                match local_hub::ensure_started(&handle).ok().and_then(|url| Url::parse(&url).ok()) {
                    Some(url) => {
                        if let Some(window) = handle.get_webview_window("main") { let _ = window.navigate(url); }
                    }
                    None => navigate_to_connect_page(&handle),
                }
            });
        }
    }
}

fn navigate_to_connect_page(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        if let Ok(url) = bridge::connect_page_url() { let _ = window.navigate(url); }
    }
}
