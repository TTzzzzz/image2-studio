#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::net::{TcpListener, TcpStream};
use std::fs::{self, File};
use std::process::{Command, Stdio};
use std::time::Duration;
use std::os::windows::process::CommandExt;
use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};

fn main() {
    tauri::Builder::default()
        .setup(|app| {
            let port = find_free_port();
            let data_dir = app.path().app_data_dir()?;
            let _ = fs::create_dir_all(&data_dir);
            let log_path = data_dir.join("startup.log");
            let log = |message: &str| {
                let _ = fs::write(
                    &log_path,
                    format!("{}\n{}", chrono_like_now(), message),
                );
            };
            log("start setup");
            let server_script = app
                .path()
                .resolve("_up_/server.js", tauri::path::BaseDirectory::Resource)?;
            log(&format!("server_script: {:?}", server_script));

            let node_path = app
                .path()
                .resolve("node.exe", tauri::path::BaseDirectory::Resource)?;
            log(&format!("node_path: {:?}", node_path));

            let log_file = File::create(&log_path)?;
            let error_file = log_file.try_clone()?;
            let _child = Command::new(node_path)
                .creation_flags(0x08000000)
                .env("HOST", "127.0.0.1")
                .env("PORT", port.to_string())
                .env("IMAGE2_DATA_DIR", data_dir.to_string_lossy().to_string())
                .env("REQUEST_TIMEOUT_MS", "180000")
                .arg(server_script)
                .stdout(Stdio::from(log_file))
                .stderr(Stdio::from(error_file))
                .spawn()
                .map_err(|error| -> Box<dyn std::error::Error> { error.to_string().into() })?;
            log("node process spawned");

            let url = format!("http://127.0.0.1:{port}");
            if !wait_for_server(&url) {
                log("server wait timeout");
                return Err("本地服务启动超时".into());
            }
            log(&format!("server ready: {url}"));

            WebviewWindowBuilder::new(app, "main", WebviewUrl::External(url.parse().unwrap()))
                .title("Image2 Studio")
                .inner_size(1380.0, 900.0)
                .min_inner_size(960.0, 640.0)
                .build()?;
            log("window created");

            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running Image2 Studio");
}

fn chrono_like_now() -> String {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|value| value.as_secs().to_string())
        .unwrap_or_else(|_| "unknown".into())
}

fn find_free_port() -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").expect("无法分配本地端口");
    listener.local_addr().expect("无法读取本地端口").port()
}

fn wait_for_server(url: &str) -> bool {
    for _ in 0..60 {
        if TcpStream::connect_timeout(
            &url.replace("http://", "").parse::<std::net::SocketAddr>().unwrap(),
            Duration::from_millis(200),
        )
        .is_ok()
        {
            return true;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    false
}
