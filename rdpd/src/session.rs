use crate::capture::FrameCapture;
use crate::clipboard::ClipboardBridge;
use crate::input::InputInjector;
use crate::protocol::{ClientMessage, LogLevel, ServerMessage};
use crate::xfreerdp;

use futures_util::stream::{SplitSink, SplitStream};
use futures_util::{SinkExt, StreamExt};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::net::TcpStream;
use tokio::sync::mpsc::unbounded_channel;
use tokio::sync::Mutex;
use tokio::time::{Instant, MissedTickBehavior};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::WebSocketStream;
use tracing::{debug, error, info, warn};

/// Frame capture rate — ~15 fps.
const FRAME_INTERVAL_MS: u64 = 66;

/// JPEG quality (1-100).
const JPEG_QUALITY: u8 = 85;

type WsSink = Arc<Mutex<SplitSink<WebSocketStream<TcpStream>, Message>>>;

/// How long the TCP check may take before we call the host unreachable.
const REACHABLE_TIMEOUT: Duration = Duration::from_secs(10);

/// How long xfreerdp may take to log in and show the remote desktop.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(45);

async fn send_msg(sink: &WsSink, msg: ServerMessage) {
    let _ = sink.lock().await.send(Message::text(msg.to_json())).await;
}

async fn send_log(sink: &WsSink, level: LogLevel, message: impl Into<String>) {
    send_msg(sink, ServerMessage::Log { level, message: message.into() }).await;
}

/// Represents a single active RDP session.
pub struct Session;

impl Session {
    /// Run an RDP session until either side ends it, then tell the client why.
    pub async fn run(
        display_num: u32,
        ws: WebSocketStream<TcpStream>,
        host: String,
        port: u16,
        username: String,
        password: String,
        domain: String,
        width: u16,
        height: u16,
        security: String,
        clipboard: bool,
    ) {
        let (ws_sink, ws_stream) = ws.split();
        let sink: WsSink = Arc::new(Mutex::new(ws_sink));

        let result = Self::drive(
            display_num, &sink, ws_stream, &host, port, &username, &password, &domain, width, height, &security, clipboard,
        )
        .await;

        match result {
            Ok(()) => send_msg(&sink, ServerMessage::Disconnected).await,
            Err(message) => {
                error!(display_num, %message, "RDP session failed");
                send_msg(&sink, ServerMessage::Error { message }).await;
            }
        }
        let _ = sink.lock().await.close().await;
    }

    /// Launch Xvnc and xfreerdp3, wire up frame capture and input injection,
    /// and proxy everything over the WebSocket. Err carries the reason to show
    /// to the user.
    async fn drive(
        display_num: u32,
        sink: &WsSink,
        mut ws_stream: SplitStream<WebSocketStream<TcpStream>>,
        host: &str,
        port: u16,
        username: &str,
        password: &str,
        domain: &str,
        width: u16,
        height: u16,
        security: &str,
        clipboard: bool,
    ) -> Result<(), String> {
        // 1. Is the host there at all? Checked separately because xfreerdp
        // reports DNS, firewall and service problems all alike.
        send_log(sink, LogLevel::Info, format!("Checking that {host}:{port} is reachable")).await;
        match tokio::time::timeout(REACHABLE_TIMEOUT, TcpStream::connect((host, port))).await {
            Ok(Ok(_)) => send_log(sink, LogLevel::Ok, "Host is reachable").await,
            Ok(Err(e)) => return Err(format!("Cannot reach {host}:{port}: {e}")),
            Err(_) => {
                return Err(format!(
                    "Cannot reach {host}:{port}: no answer within {} seconds (host down, firewall or DNS)",
                    REACHABLE_TIMEOUT.as_secs()
                ))
            }
        }

        // 2. Start Xvnc (TigerVNC) — provides full RandR support for dynamic resize
        let geometry = format!("{}x{}", width, height);
        let display_arg = format!(":{}", display_num);
        let rfb_port = format!("{}", 5900 + display_num); // VNC port (unused but required)

        info!(display_num, %geometry, "starting Xvnc");
        send_log(sink, LogLevel::Info, format!("Starting virtual display {display_arg} ({geometry})")).await;
        let mut xvnc = tokio::process::Command::new("Xvnc")
            .args([
                &display_arg,
                "-geometry", &geometry,
                "-depth", "24",
                "-SecurityTypes", "None",
                "-rfbport", &rfb_port,
                "-ac",           // disable access control
                "-NeverShared",
                "-DisconnectClients=0",
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::inherit()) // the only place Xvnc says why it won't start
            .kill_on_drop(true)
            .spawn()
            .map_err(|e| format!("Failed to start Xvnc: {e}"))?;

        // Connecting retries until Xvnc accepts clients, so xfreerdp below
        // always finds a display that is ready.
        let mut capture = match FrameCapture::connect(display_num).await {
            Ok(c) => c,
            Err(e) => {
                return Err(match xvnc.try_wait() {
                    Ok(Some(status)) => format!("The virtual display {display_arg} did not start ({status})"),
                    _ => format!("Failed to connect to the virtual display: {e}"),
                })
            }
        };
        let input = InputInjector::connect(display_num)
            .await
            .map_err(|e| format!("Failed to connect input injector: {e}"))?;
        send_log(sink, LogLevel::Ok, "Virtual display is ready").await;

        // 3. Start xfreerdp3
        info!(display_num, host = %host, port, "starting xfreerdp3");
        send_log(sink, LogLevel::Info, format!("Logging in as \"{username}\" (security: {security})")).await;
        let (errors_tx, mut errors_rx) = unbounded_channel();
        let mut xfreerdp = xfreerdp::spawn_xfreerdp(
            display_num, host, port, username, password, domain, width, height, security, clipboard, errors_tx,
        )
        .await
        .map_err(|e| format!("Failed to start xfreerdp3: {e}"))?;

        // 4. Spawn frame capture loop
        let shutdown = Arc::new(AtomicBool::new(false));
        // Pause state: when the browser tab is inactive, we skip frame capture
        // to free CPU/bandwidth for the active RDP session.
        let paused = Arc::new(AtomicBool::new(false));
        // Set on resume: the browser drops frames while its tab is inactive, so
        // it needs a new one even if the screen hasn't changed since.
        let refresh = Arc::new(AtomicBool::new(false));

        let capture_handle = tokio::task::spawn_blocking({
            let (sink, shutdown, paused, refresh) = (sink.clone(), shutdown.clone(), paused.clone(), refresh.clone());
            move || {
                let rt = tokio::runtime::Handle::current();

                while !shutdown.load(Ordering::Relaxed) {
                    // When paused (tab inactive), sleep longer and skip capture
                    if paused.load(Ordering::Relaxed) {
                        std::thread::sleep(Duration::from_millis(200));
                        continue;
                    }
                    if refresh.swap(false, Ordering::Relaxed) {
                        capture.force_next_frame();
                    }

                    match capture.capture_frame(JPEG_QUALITY) {
                        Ok(Some(jpeg_bytes)) => {
                            let _ = rt.block_on(async { sink.lock().await.send(Message::binary(jpeg_bytes)).await });
                        }
                        Ok(None) => {
                            // Frame unchanged, skip
                        }
                        // The screen shrank between reading its size and
                        // capturing it — the next round uses the new size.
                        Err(e) if e.to_string().contains("Match") => {
                            debug!(display = display_num, "screen resized during capture, retrying");
                        }
                        Err(e) => {
                            warn!(err = %e, display = display_num, "frame capture error");
                            break;
                        }
                    }

                    std::thread::sleep(Duration::from_millis(FRAME_INTERVAL_MS));
                }
            }
        });

        // 5. Clipboard bridge + monitor (only if clipboard is enabled)
        let clipboard_bridge = if clipboard {
            match ClipboardBridge::connect(display_num) {
                Ok(b) => Some(Arc::new(b)),
                Err(e) => {
                    warn!(err = %e, "clipboard bridge unavailable, clipboard sync disabled");
                    None
                }
            }
        } else {
            None
        };

        let clipboard_handle = clipboard_bridge.clone().map(|bridge| {
            let clip_sink = sink.clone();
            tokio::spawn(bridge.run_monitor(shutdown.clone(), move |text| {
                let clip_sink = clip_sink.clone();
                async move { send_msg(&clip_sink, ServerMessage::ClipboardRead { text }).await }
            }))
        });

        // 6. Process client messages while watching xfreerdp
        let started = Instant::now();
        let mut connected = false;
        let mut size = (width, height);
        let mut wanted_size = size;
        let mut errors: Vec<String> = Vec::new();
        let mut tick = tokio::time::interval(Duration::from_millis(250));
        tick.set_missed_tick_behavior(MissedTickBehavior::Delay);

        let result = loop {
            tokio::select! {
                msg = ws_stream.next() => match msg {
                    Some(Ok(Message::Text(text))) => match serde_json::from_str::<ClientMessage>(&text) {
                        Ok(ClientMessage::Resize { width, height }) => {
                            // Applied on the next tick: only the latest size
                            // matters, and there is no window before login.
                            wanted_size = (width.clamp(320, 7680), height.clamp(200, 4320));
                        }
                        Ok(ClientMessage::Pause) => {
                            info!(display_num, "frame capture paused (tab inactive)");
                            paused.store(true, Ordering::Relaxed);
                        }
                        Ok(ClientMessage::Resume) => {
                            info!(display_num, "frame capture resumed (tab active)");
                            refresh.store(true, Ordering::Relaxed);
                            paused.store(false, Ordering::Relaxed);
                        }
                        Ok(client_msg) if connected => {
                            if let Err(e) = handle_input(&input, client_msg, clipboard_bridge.as_deref()).await {
                                warn!(err = %e, "input injection error");
                            }
                        }
                        Ok(_) => { /* input before the desktop is there */ }
                        Err(e) => warn!(err = %e, "failed to parse client message"),
                    },
                    Some(Ok(Message::Close(_))) | None => {
                        info!(display_num, "client closed the connection");
                        break Ok(());
                    }
                    Some(Ok(_)) => { /* pings are answered by tungstenite */ }
                    Some(Err(e)) => {
                        warn!(err = %e, "WebSocket receive error");
                        break Ok(());
                    }
                },
                Some(line) = errors_rx.recv() => {
                    send_log(sink, LogLevel::Info, format!("xfreerdp: {line}")).await;
                    errors.push(line);
                }
                _ = tick.tick() => {
                    if let Ok(Some(status)) = xfreerdp.try_wait() {
                        // Its last words may still be in the pipe
                        while let Ok(Some(line)) = tokio::time::timeout(Duration::from_millis(500), errors_rx.recv()).await {
                            send_log(sink, LogLevel::Info, format!("xfreerdp: {line}")).await;
                            errors.push(line);
                        }
                        info!(display_num, ?status, "xfreerdp3 exited");
                        if errors.iter().any(|l| l.contains("LOGOFF_BY_USER")) {
                            break Ok(());
                        }
                        break Err(match xfreerdp::explain_errors(&errors) {
                            Some(reason) => reason.to_string(),
                            None => format!("The RDP client stopped unexpectedly ({status})"),
                        });
                    }
                    if capture_handle.is_finished() {
                        break Err("The virtual display stopped working".to_string());
                    }
                    if !connected {
                        if input.has_visible_window() {
                            connected = true;
                            send_log(sink, LogLevel::Ok, "Logged in, remote desktop is ready").await;
                            send_msg(sink, ServerMessage::Connected).await;
                            info!(display_num, "RDP session connected");
                        } else if started.elapsed() > CONNECT_TIMEOUT {
                            break Err(format!(
                                "The host did not complete the login within {} seconds",
                                CONNECT_TIMEOUT.as_secs()
                            ));
                        }
                    }
                    if connected && wanted_size != size {
                        size = wanted_size;
                        if let Err(e) = resize(display_num, size.0, size.1).await {
                            warn!(err = %e, "resize error");
                        }
                    }
                }
            }
        };

        // 7. Cleanup
        info!(display_num, "session ending, cleaning up");

        // Signal capture + clipboard loops to stop
        shutdown.store(true, Ordering::Relaxed);
        let _ = capture_handle.await;
        if let Some(handle) = clipboard_handle {
            handle.abort();
            let _ = handle.await;
        }

        // Release any keys the client left held (e.g. the tab was closed
        // while a modifier was down) so they don't stay stuck in the Windows
        // session, then give xfreerdp a moment to forward the key-ups.
        input.release_all_keys();
        tokio::time::sleep(Duration::from_millis(100)).await;

        // Kill child processes
        xfreerdp::kill_xfreerdp(&mut xfreerdp).await;
        let _ = xvnc.kill().await;

        info!(display_num, "session cleanup complete");
        result
    }
}

#[allow(non_snake_case)]
async fn handle_input(
    input: &InputInjector,
    msg: ClientMessage,
    clipboard: Option<&ClipboardBridge>,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    match msg {
        ClientMessage::MouseMove { x, y } => input.mouse_move(x, y),
        ClientMessage::MouseDown { button, x, y } => input.mouse_down(button, x, y),
        ClientMessage::MouseUp { button, x, y } => input.mouse_up(button, x, y),
        ClientMessage::MouseScroll { delta, x, y } => input.mouse_scroll(delta, x, y),
        ClientMessage::KeyDown { keySym } => input.key_down(keySym),
        ClientMessage::KeyUp { keySym } => input.key_up(keySym),
        ClientMessage::ClipboardWrite { text } => {
            match clipboard {
                Some(bridge) => bridge.set_text(&text).await,
                None => Ok(()),
            }
        }
        // Handled by the session loop
        ClientMessage::Connect { .. }
        | ClientMessage::Resize { .. }
        | ClientMessage::Pause
        | ClientMessage::Resume => Ok(()),
    }
}

/// Resize the X screen and the xfreerdp window, which passes it on to the host.
async fn resize(display_num: u32, w: u16, h: u16) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let display_str = format!(":{}", display_num);
    let mode_name = format!("{}x{}", w, h);

    info!(width = w, height = h, display = display_num, "resize requested");

    // Xvnc supports full RandR. Add a new mode (dummy timings work fine)
    // and switch to it. Errors from --newmode/--addmode are ignored since
    // the mode may already exist from a previous resize.
    let _ = tokio::process::Command::new("xrandr")
        .env("DISPLAY", &display_str)
        .args([
            "--newmode", &mode_name,
            "0",  // dummy clock
            &w.to_string(), &w.to_string(), &w.to_string(), &w.to_string(),
            &h.to_string(), &h.to_string(), &h.to_string(), &h.to_string(),
        ])
        .output()
        .await;

    let _ = tokio::process::Command::new("xrandr")
        .env("DISPLAY", &display_str)
        .args(["--addmode", "VNC-0", &mode_name])
        .output()
        .await;

    let resize_result = tokio::process::Command::new("xrandr")
        .env("DISPLAY", &display_str)
        .args(["--output", "VNC-0", "--mode", &mode_name])
        .output()
        .await?;

    if resize_result.status.success() {
        info!(width = w, height = h, display = display_num, "xrandr resize succeeded");

        // Resize the xfreerdp3 window to fill the new screen.
        // xfreerdp3 with /dynamic-resolution detects its window resize
        // and sends a Display Control Channel update to the RDP server.
        tokio::time::sleep(Duration::from_millis(100)).await;

        // Find the xfreerdp window and resize it
        let search_result = tokio::process::Command::new("xdotool")
            .env("DISPLAY", &display_str)
            .args(["search", "--onlyvisible", "--name", ""])
            .output()
            .await;

        if let Ok(output) = search_result {
            let wids = String::from_utf8_lossy(&output.stdout);
            for wid in wids.lines() {
                let wid = wid.trim();
                if wid.is_empty() { continue; }
                let _ = tokio::process::Command::new("xdotool")
                    .env("DISPLAY", &display_str)
                    .args([
                        "windowmove", "--sync", wid, "0", "0",
                    ])
                    .output()
                    .await;
                let _ = tokio::process::Command::new("xdotool")
                    .env("DISPLAY", &display_str)
                    .args([
                        "windowsize", "--sync", wid,
                        &w.to_string(), &h.to_string(),
                    ])
                    .output()
                    .await;
            }
        }
    } else {
        let stderr = String::from_utf8_lossy(&resize_result.stderr);
        warn!(width = w, height = h, stderr = %stderr, "xrandr resize failed");
    }

    Ok(())
}
