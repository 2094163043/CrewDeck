// 发布版在 Windows 下不弹出控制台黑框；调试版保留控制台便于查看日志。
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // 真正的构建脚本逻辑在 build.rs，这里只负责启动桌面壳。
    tailai_client::run();
}
