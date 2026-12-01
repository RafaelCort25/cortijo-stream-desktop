// Cortijo Stream desktop shell.
//
// Rust is only the supervisor here: it owns the window and the lifetime of the
// Node catalogue process. The UI, the API and the HLS proxy all live in that
// process, which is why the webview is simply navigated to the URL the child
// announces. That keeps one source of truth for the app instead of duplicating
// assets into the Tauri bundle.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::{
    io::{BufRead, BufReader, Read, Write},
    net::TcpStream,
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::Mutex,
    time::{Duration, Instant},
};

use serde::Deserialize;
use tauri::{AppHandle, Manager, RunEvent};

/// First stdout line printed by `standalone.js --json`.
#[derive(Debug, Deserialize)]
struct Ready {
    url: String,
    port: u16,
    #[serde(rename = "dbPath")]
    db_path: String,
}

/// The owned Node process, taken and killed when the app exits.
struct Sidecar(Mutex<Option<Child>>);

/// Path of the server entry point. Overridable so a packaged build can point at
/// the bundled copy instead of the development checkout.
fn server_script() -> PathBuf {
    if let Some(path) = std::env::var_os("CORTIJO_SERVER_SCRIPT") {
        return PathBuf::from(path);
    }
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("streaming")
        .join("src")
        .join("server")
        .join("standalone.js")
}

/// Node used for development; replaced by the bundled runtime when packaging.
fn node_binary() -> PathBuf {
    std::env::var_os("CORTIJO_NODE")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("node"))
}

/// One HTTP/1.1 GET over a raw socket: enough to prove the API answers without
/// pulling an HTTP client crate into a supervisor that does nothing else.
fn health_ok(port: u16) -> bool {
    let Ok(mut stream) = TcpStream::connect(("127.0.0.1", port)) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(500)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(500)));
    let request =
        format!("GET /api/health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n");
    if stream.write_all(request.as_bytes()).is_err() {
        return false;
    }
    let mut response = String::new();
    if stream.read_to_string(&mut response).is_err() {
        return false;
    }
    response.starts_with("HTTP/1.1 200")
}

/// Poll the health endpoint until it answers or the deadline passes.
fn wait_for_health(port: u16) -> bool {
    let deadline = Instant::now() + Duration::from_secs(15);
    while Instant::now() < deadline {
        if health_ok(port) {
            return true;
        }
        std::thread::sleep(Duration::from_millis(150));
    }
    false
}

/// Pick the runtime: the bundled Node + single-file server inside an installed
/// app, or the development checkout when running `cargo run` / `tauri dev`.
///
/// The resource directory shape differs between Tauri versions and resource
/// declarations, so both layouts are probed instead of assumed.
fn resolve_runtime(resource_dir: Option<&Path>) -> (PathBuf, PathBuf, PathBuf) {
    if let Some(dir) = resource_dir {
        for base in [dir.to_path_buf(), dir.join("resources")] {
            let node = base.join("node.exe");
            let script = base.join("server.mjs");
            if node.is_file() && script.is_file() {
                return (node, script, base.join("web"));
            }
        }
    }
    let web = std::env::var_os("CORTIJO_WEB_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("..")
                .join("..")
                .join("streaming")
                .join("web")
        });
    (node_binary(), server_script(), web)
}

/// Spawn the catalogue server on an OS-assigned port and read its handshake.
///
/// `--port 0` removes the bind race: the child owns the socket before it tells us
/// the port, so nothing can steal it in between.
fn spawn_server(
    node: &Path,
    script: &Path,
    web_dir: &Path,
    data_dir: &Path,
) -> Result<(Child, Ready), String> {
    if !script.is_file() {
        return Err(format!("server script not found: {}", script.display()));
    }
    let mut child = Command::new(node)
        .arg(script)
        .arg("--port")
        .arg("0")
        .arg("--json")
        .arg("--parent-pid")
        .arg(std::process::id().to_string())
        .arg("--data-dir")
        .arg(data_dir)
        .env("CORTIJO_WEB_DIR", web_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()
        .map_err(|error| format!("cannot start node ({}): {error}", node.display()))?;

    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "server produced no stdout".to_string())?;
    let mut reader = BufReader::new(stdout);
    let mut line = String::new();
    reader
        .read_line(&mut line)
        .map_err(|error| format!("cannot read handshake: {error}"))?;
    let ready: Ready = serde_json::from_str(line.trim())
        .map_err(|error| format!("invalid handshake {line:?}: {error}"))?;

    // Keep draining stdout, or the child blocks once the pipe buffer fills.
    std::thread::spawn(move || {
        for line in reader.lines() {
            match line {
                Ok(text) => eprintln!("[server] {text}"),
                Err(_) => break,
            }
        }
    });

    Ok((child, ready))
}

/// Stop the sidecar exactly once.
fn stop_server(app: &AppHandle) {
    let Some(state) = app.try_state::<Sidecar>() else {
        return;
    };
    let Ok(mut slot) = state.0.lock() else {
        return;
    };
    if let Some(mut child) = slot.take() {
        let _ = child.kill();
        let _ = child.wait();
    }
}

/// Pin WebView2's user-data folder somewhere writable.
///
/// Left to itself, WebView2 picks a folder beside the executable. Inside a
/// synced directory (OneDrive, in this project's case) creating it fails with
/// `Access is denied (os error 5)` before Tauri even reaches `setup`, which is a
/// confusing failure. Pinning it to `%LOCALAPPDATA%` removes the dependency on
/// where the binary happens to live.
fn pin_webview_data_dir() {
    let Some(base) = std::env::var_os("LOCALAPPDATA").map(PathBuf::from) else {
        return;
    };
    let dir = base.join("com.cortijo.stream").join("WebView2");
    if std::fs::create_dir_all(&dir).is_ok() {
        std::env::set_var("WEBVIEW2_USER_DATA_FOLDER", &dir);
    }
}

fn main() {
    pin_webview_data_dir();
    let app = tauri::Builder::default()
        .setup(|app| {
            eprintln!("[cortijo] setup start");
            // The database belongs in the user's app-data directory, never next to
            // the executable: an installer directory is not writable in practice.
            // `CORTIJO_DATA_DIR` points development runs at the library the agent
            // tools already populated, instead of an empty per-app database.
            let data_dir = match std::env::var_os("CORTIJO_DATA_DIR") {
                Some(dir) => PathBuf::from(dir),
                None => app
                    .path()
                    .app_data_dir()
                    .map_err(|error| format!("no app data directory: {error}"))?,
            };
            std::fs::create_dir_all(&data_dir)
                .map_err(|error| format!("cannot create {}: {error}", data_dir.display()))?;
            eprintln!("[cortijo] data dir ready: {}", data_dir.display());

            let resource_dir = app.path().resource_dir().ok();
            let (node, script, web_dir) = resolve_runtime(resource_dir.as_deref());
            let (child, ready) = spawn_server(&node, &script, &web_dir, &data_dir)?;
            app.manage(Sidecar(Mutex::new(Some(child))));

            if !wait_for_health(ready.port) {
                return Err(format!("server never answered at {}", ready.url).into());
            }

            let window = app
                .get_webview_window("main")
                .ok_or_else(|| "main window is missing from tauri.conf.json".to_string())?;
            let target: tauri::Url = ready
                .url
                .parse()
                .map_err(|error| format!("invalid server URL {}: {error}", ready.url))?;
            window
                .navigate(target)
                .map_err(|error| format!("step navigate: {error}"))?;
            // Only now is there something to look at: no white flash, no
            // "connection refused" frame.
            window.show().map_err(|error| format!("step show: {error}"))?;

            println!(
                "Cortijo Stream ready on {} (library: {})",
                ready.url, ready.db_path
            );
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("failed to build Cortijo Stream");

    app.run(|app_handle, event| {
        // `Exit` covers the last window closing, a quit from the tray, and a
        // normal shutdown path; the child must not outlive the app.
        if matches!(event, RunEvent::Exit) {
            stop_server(app_handle);
        }
    });
}
