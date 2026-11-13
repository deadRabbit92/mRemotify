//! Clipboard bridge between the browser and the RDP session.
//!
//! xfreerdp syncs the X11 CLIPBOARD selection of its display with the Windows
//! clipboard. We sit on the same display:
//!
//! - browser → Windows: hand the text to an `xsel` daemon that becomes the
//!   CLIPBOARD owner; xfreerdp notices the new owner and announces the
//!   formats to the server.
//! - Windows → browser: xfreerdp takes CLIPBOARD ownership every time the
//!   server's clipboard changes. We watch ownership changes via XFixes and
//!   read the text with `xsel --output`.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tracing::{debug, warn};
use x11rb::connection::Connection;
use x11rb::protocol::xfixes::{ConnectionExt as XfixesConnectionExt, SelectionEventMask};
use x11rb::protocol::xproto::{Atom, ConnectionExt as XprotoConnectionExt, Window};
use x11rb::protocol::Event;
use x11rb::rust_connection::RustConnection;
use x11rb::NONE;

type BoxError = Box<dyn std::error::Error + Send + Sync>;

/// How long to wait for the xsel daemon to take CLIPBOARD ownership.
const OWNERSHIP_TIMEOUT: Duration = Duration::from_millis(1000);

/// After we own the selection, xfreerdp has to fetch TARGETS from us and send
/// a Format List PDU to the server, and rdpclip has to process it, before a
/// Ctrl+V on the remote side pastes the new content.
const SERVER_SYNC_DELAY: Duration = Duration::from_millis(250);

/// How often the monitor checks for XFixes events.
const MONITOR_INTERVAL: Duration = Duration::from_millis(50);

/// Upper bound for a single `xsel --output` call. When xfreerdp owns the
/// selection, the data has to come from the RDP server first.
const READ_TIMEOUT: Duration = Duration::from_secs(3);

#[derive(Default)]
struct WriteState {
    /// Window of the xsel daemon holding our last write.
    owner: Window,
    /// Text we last put on the clipboard.
    text: Option<String>,
}

pub struct ClipboardBridge {
    conn: RustConnection,
    clipboard: Atom,
    display: String,
    state: Mutex<WriteState>,
    /// Set while a write is in flight, so the monitor doesn't echo our own
    /// content back to the browser.
    writing: AtomicBool,
}

impl ClipboardBridge {
    pub fn connect(display_num: u32) -> Result<Self, BoxError> {
        let display = format!(":{}", display_num);
        let (conn, screen_num) = RustConnection::connect(Some(&display))?;
        let root = conn.setup().roots[screen_num].root;

        conn.xfixes_query_version(5, 0)?.reply()?;
        let clipboard = conn.intern_atom(false, b"CLIPBOARD")?.reply()?.atom;
        conn.xfixes_select_selection_input(
            root,
            clipboard,
            SelectionEventMask::SET_SELECTION_OWNER
                | SelectionEventMask::SELECTION_WINDOW_DESTROY
                | SelectionEventMask::SELECTION_CLIENT_CLOSE,
        )?;
        conn.flush()?;

        Ok(Self {
            conn,
            clipboard,
            display,
            state: Mutex::new(WriteState::default()),
            writing: AtomicBool::new(false),
        })
    }

    fn current_owner(&self) -> Result<Window, BoxError> {
        Ok(self.conn.get_selection_owner(self.clipboard)?.reply()?.owner)
    }

    /// Put `text` on the remote clipboard. Returns once the RDP server has had
    /// time to learn about it, so a Ctrl+V injected afterwards pastes the new
    /// content.
    pub async fn set_text(&self, text: &str) -> Result<(), BoxError> {
        let previous_owner = self.current_owner()?;

        // Same text and our xsel daemon still owns the selection: Windows
        // already has it, no need to re-announce (and no need to wait).
        {
            let st = self.state.lock().unwrap();
            if previous_owner != NONE
                && previous_owner == st.owner
                && st.text.as_deref() == Some(text)
            {
                debug!("clipboard unchanged, skipping write");
                return Ok(());
            }
        }

        self.writing.store(true, Ordering::SeqCst);
        let result = self.write_with_xsel(text, previous_owner).await;
        self.writing.store(false, Ordering::SeqCst);
        result?;

        tokio::time::sleep(SERVER_SYNC_DELAY).await;
        Ok(())
    }

    async fn write_with_xsel(&self, text: &str, previous_owner: Window) -> Result<(), BoxError> {
        // xsel --input forks a daemon that keeps owning the CLIPBOARD
        // selection, unlike xclip which exits and loses it.
        let mut child = tokio::process::Command::new("xsel")
            .args(["--clipboard", "--input"])
            .env("DISPLAY", &self.display)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()?;

        if let Some(mut stdin) = child.stdin.take() {
            use tokio::io::AsyncWriteExt;
            stdin.write_all(text.as_bytes()).await?;
            // Dropping stdin sends EOF so xsel processes the input
        }
        child.wait().await?;

        // The xsel parent exits before its daemon necessarily owns the
        // selection, so wait until the owner actually changes.
        let deadline = tokio::time::Instant::now() + OWNERSHIP_TIMEOUT;
        loop {
            let owner = self.current_owner()?;
            if owner != NONE && owner != previous_owner {
                let mut st = self.state.lock().unwrap();
                st.owner = owner;
                st.text = Some(text.to_string());
                debug!(len = text.len(), owner, "clipboard set via xsel");
                return Ok(());
            }
            if tokio::time::Instant::now() >= deadline {
                return Err("xsel did not take clipboard ownership in time".into());
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }

    async fn read_text(&self) -> Option<String> {
        let cmd = tokio::process::Command::new("xsel")
            .args(["--clipboard", "--output"])
            .env("DISPLAY", &self.display)
            .stdin(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .kill_on_drop(true)
            .output();

        match tokio::time::timeout(READ_TIMEOUT, cmd).await {
            Ok(Ok(o)) if o.status.success() && !o.stdout.is_empty() => String::from_utf8(o.stdout).ok(),
            _ => None,
        }
    }

    /// Watch for clipboard ownership changes and call `on_change` with the new
    /// text whenever the remote side (xfreerdp) puts something on it. Fires on
    /// every remote copy, even if the text is the same as last time.
    pub async fn run_monitor<F, Fut>(self: Arc<Self>, shutdown: Arc<AtomicBool>, on_change: F)
    where
        F: Fn(String) -> Fut,
        Fut: std::future::Future<Output = ()>,
    {
        // Pick up whatever is on the remote clipboard at connect time.
        let mut pending: Option<Window> = self.current_owner().ok().filter(|o| *o != NONE);

        while !shutdown.load(Ordering::Relaxed) {
            loop {
                match self.conn.poll_for_event() {
                    Ok(Some(Event::XfixesSelectionNotify(ev))) if ev.selection == self.clipboard => {
                        pending = if ev.owner != NONE { Some(ev.owner) } else { None };
                    }
                    Ok(Some(_)) => {}
                    Ok(None) => break,
                    Err(e) => {
                        warn!(err = %e, "clipboard monitor: X connection error");
                        return;
                    }
                }
            }

            if let Some(owner) = pending.take() {
                let ours = self.writing.load(Ordering::SeqCst)
                    || owner == self.state.lock().unwrap().owner;
                if !ours {
                    // xfreerdp may need a moment before it can serve the data;
                    // retry a few times. A new ownership change wins.
                    for attempt in 0..3 {
                        if attempt > 0 {
                            tokio::time::sleep(Duration::from_millis(150)).await;
                        }
                        if let Some(text) = self.read_text().await {
                            debug!(len = text.len(), "remote clipboard changed");
                            on_change(text).await;
                            break;
                        }
                    }
                }
            }

            tokio::time::sleep(MONITOR_INTERVAL).await;
        }
    }
}
