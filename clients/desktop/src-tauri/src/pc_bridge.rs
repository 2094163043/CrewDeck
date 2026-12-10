use crate::config::BridgeConfig;
use serde::Serialize;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use tauri::{AppHandle, Manager, State};

#[derive(Default)]
pub struct PcBridgeState {
    child: Mutex<Option<Child>>,
    // 令牌仅保留在当前进程内存中，不写入配置文件。
    last_config: Mutex<Option<BridgeConfig>>,
}

#[derive(Clone, Serialize)]
pub struct PcBridgeStatus {
    running: bool,
    pid: Option<u32>,
}

fn validate_config(config: &BridgeConfig) -> Result<(), String> {
    crate::config::AppConfig::validate_url(&config.server_url)?;
    if config.token.trim().is_empty() || config.token.len() > 8192 {
        return Err("本机桥接令牌为空或过长".into());
    }
    let workspace = if config.workspace_root.trim().is_empty() {
        std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE"))
            .map(PathBuf::from).ok_or("无法确定当前用户主目录")?
    } else {
        PathBuf::from(&config.workspace_root)
    };
    if !workspace.is_absolute() || !workspace.is_dir() {
        return Err("工作区目录须为已存在的绝对路径".into());
    }
    Ok(())
}

/// 定位内置伴随代理：优先资源根目录，兼容 Tauri 把 `_up_` 层级一并打包的情况。
fn agent_path(app: &AppHandle) -> Result<PathBuf, String> {
    let resource_dir = app.path().resource_dir().map_err(|error| error.to_string())?;
    let direct = resource_dir.join("tailai_pc_agent.py");
    if direct.is_file() {
        return Ok(direct);
    }
    Ok(resource_dir
        .join("_up_")
        .join("_up_")
        .join("shared")
        .join("pc-bridge-agent")
        .join("tailai_pc_agent.py"))
}

/// 候选解释器及其前置参数：Windows 上微软商店的 python3.exe 只是占位，需要避开。
fn python_candidates() -> Vec<(&'static str, Option<&'static str>)> {
    #[cfg(windows)]
    {
        vec![("py", Some("-3")), ("python", None), ("python3", None)]
    }
    #[cfg(not(windows))]
    {
        vec![("python3", None), ("python", None)]
    }
}

/// 通过 `--version` 探测解释器是否真实可用（退出码为 0 才算通过）。
fn probe_python(program: &str, prefix: Option<&str>) -> bool {
    let mut command = Command::new(program);
    if let Some(flag) = prefix {
        command.arg(flag);
    }
    command
        .arg("--version")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    matches!(command.status(), Ok(status) if status.success())
}

fn stop_locked(child: &mut Option<Child>) -> Result<(), String> {
    if let Some(mut process) = child.take() {
        let _ = process.kill();
        process.wait().map_err(|error| error.to_string())?;
    }
    Ok(())
}

/// 命令注册统一在 bridge.rs 中完成，此处不再重复标注 #[tauri::command]。
pub async fn pc_bridge_status(state: State<'_, PcBridgeState>) -> Result<PcBridgeStatus, String> {
    let mut guard = state.child.lock().map_err(|_| "桥接状态锁不可用".to_string())?;
    if let Some(child) = guard.as_mut() {
        match child.try_wait() {
            Ok(Some(_)) => { guard.take(); }
            Ok(None) => return Ok(PcBridgeStatus { running: true, pid: Some(child.id()) }),
            Err(error) => return Err(error.to_string()),
        }
    }
    Ok(PcBridgeStatus { running: false, pid: None })
}

/// 命令注册统一在 bridge.rs 中完成，此处不再重复标注 #[tauri::command]。
pub async fn pc_bridge_start(app: AppHandle, state: State<'_, PcBridgeState>, cfg: BridgeConfig) -> Result<PcBridgeStatus, String> {
    validate_config(&cfg)?;
    let workspace = if cfg.workspace_root.trim().is_empty() {
        std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE"))
            .map(|value| value.to_string_lossy().into_owned()).ok_or("无法确定当前用户主目录")?
    } else {
        cfg.workspace_root.clone()
    };
    let mut cfg = cfg;
    cfg.workspace_root = workspace;
    *state.last_config.lock().map_err(|_| "桥接配置锁不可用".to_string())? = Some(cfg.clone());
    let mut guard = state.child.lock().map_err(|_| "桥接状态锁不可用".to_string())?;
    stop_locked(&mut guard)?;
    let script = agent_path(&app)?;
    if !script.is_file() { return Err("未找到内置伴随代理".into()); }
    let candidates = python_candidates();
    let mut last_error = String::new();
    for (program, prefix) in candidates {
        // 先探测解释器真实可用，避免 Windows 微软商店占位程序把启动误判为成功。
        if !probe_python(program, prefix) {
            last_error = format!("{} 不可用：解释器探测失败", program);
            continue;
        }
        let mut command = Command::new(program);
        if let Some(flag) = prefix {
            command.arg(flag);
        }
        // 首参必须是脚本路径，随后才是伴随代理支持的参数。
        command.arg(&script)
            .args(["--server", &cfg.server_url, "--workspace-root", &cfg.workspace_root]);
        // 心跳间隔低于 5 秒时不覆盖伴随代理的默认值，避免过于频繁地上报。
        if let Some(sec) = cfg.heartbeat_interval.filter(|value| *value >= 5) {
            command.args(["--heartbeat-interval", &sec.to_string()]);
        }
        command
            .env("TAILAI_PC_TOKEN", cfg.token.trim())
            .env("PYTHONUNBUFFERED", "1")
            .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x08000000);
        }
        match command.spawn() {
            Ok(child) => {
                let pid = child.id();
                *guard = Some(child);
                return Ok(PcBridgeStatus { running: true, pid: Some(pid) });
            }
            Err(error) => last_error = format!("{} 不可用：{}", program, error),
        }
    }
    Err(format!("无法启动 Python：{}", last_error))
}

/// 命令注册统一在 bridge.rs 中完成，此处不再重复标注 #[tauri::command]。
pub async fn pc_bridge_stop(state: State<'_, PcBridgeState>) -> Result<PcBridgeStatus, String> {
    let mut guard = state.child.lock().map_err(|_| "桥接状态锁不可用".to_string())?;
    stop_locked(&mut guard)?;
    Ok(PcBridgeStatus { running: false, pid: None })
}

pub async fn toggle(app: &AppHandle) -> Result<PcBridgeStatus, String> {
    let state = app.state::<PcBridgeState>();
    let status = pc_bridge_status(state.clone()).await?;
    if status.running {
        return pc_bridge_stop(state).await;
    }
    let cfg = state.last_config.lock().map_err(|_| "桥接配置锁不可用".to_string())?.clone()
        .ok_or("请先在工作台的本机桥接面板完成一次连接")?;
    pc_bridge_start(app.clone(), state, cfg).await
}

pub fn cleanup(app: &AppHandle) {
    if let Some(state) = app.try_state::<PcBridgeState>() {
        if let Ok(mut guard) = state.child.lock() { let _ = stop_locked(&mut guard); }
    }
}
