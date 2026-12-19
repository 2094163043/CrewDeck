use rand::RngCore;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::thread;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager};

const DEFAULT_HUB_URL: &str = "http://127.0.0.1:18880/";
const START_TIMEOUT: Duration = Duration::from_secs(20);

#[derive(Default)]
pub struct ManagedLocalHub {
    child: Option<Child>,
    bootstrap_url: Option<String>,
}

impl ManagedLocalHub {
    fn reset(&mut self) {
        self.child = None;
        self.bootstrap_url = None;
    }
}

/// 查找内置引擎；环境变量可用于开发或便携版覆盖默认资源位置。
pub fn engine_binary(app: &AppHandle) -> Option<PathBuf> {
    let name = if cfg!(windows) {
        "tailai-hub-engine.exe"
    } else {
        "tailai-hub-engine"
    };
    if let Some(value) = std::env::var_os("TAILAI_HUB_ENGINE_BIN") {
        let path = PathBuf::from(value);
        if path.is_file() {
            return Some(path);
        }
    }
    let resource_dir = app.path().resource_dir().ok()?;
    [resource_dir.join("hub-engine"), resource_dir.join("_up_/hub-engine")]
        .into_iter()
        .map(|directory| directory.join(name))
        .find(|path| path.is_file())
}

pub fn external_hub_ready() -> bool {
    health_ok(DEFAULT_HUB_URL)
}

pub fn has_local_backend(app: &AppHandle) -> bool {
    engine_binary(app).is_some() || external_hub_ready()
}

/// 使用标准库发送最小 HTTP 请求，避免为同步启动流程引入阻塞客户端特性。
fn health_ok(base_url: &str) -> bool {
    let authority = base_url
        .trim_end_matches('/')
        .strip_prefix("http://")
        .unwrap_or(base_url.trim_end_matches('/'))
        .split('/')
        .next()
        .unwrap_or("127.0.0.1:18880");
    let address = authority.parse().unwrap_or_else(|_| "127.0.0.1:18880".parse().unwrap());
    let Ok(mut stream) = TcpStream::connect_timeout(&address, Duration::from_millis(500)) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(500)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(500)));
    if stream
        .write_all(b"GET /api/health HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
        .is_err()
    {
        return false;
    }
    let mut response = [0_u8; 1024];
    let Ok(size) = stream.read(&mut response) else {
        return false;
    };
    let status = String::from_utf8_lossy(&response[..size]);
    status.starts_with("HTTP/1.1 200 ") || status.starts_with("HTTP/1.0 200 ")
}

fn free_port() -> Result<u16, String> {
    TcpListener::bind("127.0.0.1:0")
        .map_err(|error| format!("无法分配本机引擎端口：{error}"))?
        .local_addr()
        .map(|address| address.port())
        .map_err(|error| format!("无法读取本机引擎端口：{error}"))
}

fn random_token() -> String {
    let mut bytes = [0_u8; 32];
    rand::thread_rng().fill_bytes(&mut bytes);
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn stop_child(child: &mut Child) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // 先清理引擎派生的模型进程树，再回收引擎本身；全程不弹控制台窗口。
        let _ = Command::new("taskkill")
            .args(["/F", "/T", "/PID", &child.id().to_string()])
            .creation_flags(0x08000000)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    let _ = child.kill();
    let _ = child.wait();
}

fn stop_managed(managed: &mut ManagedLocalHub) {
    if let Some(mut child) = managed.child.take() {
        stop_child(&mut child);
    }
    managed.reset();
}

/// 启动或复用本机引擎，并返回可直接导航的免密引导地址。
pub fn ensure_started(app: &AppHandle) -> Result<String, String> {
    let state = app.state::<Mutex<ManagedLocalHub>>();
    let mut managed = state
        .lock()
        .map_err(|_| "本机引擎状态锁不可用".to_string())?;
    if let Some(url) = managed.bootstrap_url.clone() {
        if health_ok(&url) {
            return Ok(url);
        }
    }
    if managed.child.is_none() && external_hub_ready() {
        return Ok(DEFAULT_HUB_URL.to_string());
    }
    stop_managed(&mut managed);

    let binary = engine_binary(app).ok_or("未找到内置本机引擎")?;
    let http_port = free_port()?;
    let exit_port = loop {
        let port = free_port()?;
        if port != http_port {
            break port;
        }
    };
    let token = random_token();
    let data_dir = app
        .path()
        .app_data_dir()
        .map_err(|error| format!("无法定位客户端数据目录：{error}"))?
        .join("hub-engine");
    std::fs::create_dir_all(&data_dir)
        .map_err(|error| format!("无法创建本机引擎数据目录：{error}"))?;
    let mut command = Command::new(binary);
    command
        .env("PYTHONDONTWRITEBYTECODE", "1")
        .env("HUB_USER_DATA_DIR", data_dir)
        .env("HUB_HTTP_HOST", "127.0.0.1")
        .env("HUB_HTTP_PORT", http_port.to_string())
        .env("HUB_EXIT_PROXY_PORT", exit_port.to_string())
        .env("HUB_DESKTOP_BOOTSTRAP_TOKEN", &token)
        .env("HUB_RUNTIME_PROFILE", "local")
        .env("HUB_DESKTOP_SHELL", "1")
        .env("HUB_SLOT", "single")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    let mut child = command
        .spawn()
        .map_err(|error| format!("无法启动内置本机引擎：{error}"))?;
    let origin = format!("http://127.0.0.1:{http_port}");
    let deadline = Instant::now() + START_TIMEOUT;
    while Instant::now() < deadline {
        if child
            .try_wait()
            .map_err(|error| format!("无法检查本机引擎状态：{error}"))?
            .is_some()
        {
            return Err("内置本机引擎启动后提前退出".to_string());
        }
        if health_ok(&(origin.clone() + "/")) {
            let url = format!("{origin}/api/auth/desktop-bootstrap?token={token}");
            managed.child = Some(child);
            managed.bootstrap_url = Some(url.clone());
            return Ok(url);
        }
        thread::sleep(Duration::from_millis(150));
    }
    stop_child(&mut child);
    Err("内置本机引擎启动超时（20 秒）".to_string())
}

/// 切换远程工作台或退出客户端时回收内置引擎；外部 18880 服务不受影响。
pub fn stop(app: &AppHandle) {
    let state = app.state::<Mutex<ManagedLocalHub>>();
    if let Ok(mut managed) = state.lock() {
        stop_managed(&mut managed);
    };
}

pub fn cleanup(app: &AppHandle) {
    stop(app)
}

#[cfg(test)]
mod tests {
    use super::{free_port, random_token};

    #[test]
    fn token_is_32_byte_hex() {
        let token = random_token();
        assert_eq!(token.len(), 64);
        assert!(token.bytes().all(|byte| byte.is_ascii_hexdigit()));
    }

    #[test]
    fn loopback_ports_are_distinct() {
        let first = free_port().unwrap();
        let second = free_port().unwrap();
        assert_ne!(first, second);
    }
}
