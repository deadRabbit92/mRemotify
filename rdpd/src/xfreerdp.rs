use std::process::Stdio;
use tokio::process::{Child, Command};
use tokio::io::{AsyncBufReadExt, AsyncRead, BufReader};
use tokio::sync::mpsc::UnboundedSender;
use tracing::{debug, info, warn};

/// Spawn an xfreerdp3 process targeting the given X display.
///
/// Returns the child process handle. The caller is responsible for killing it
/// on session teardown.
pub async fn spawn_xfreerdp(
    display_num: u32,
    host: &str,
    port: u16,
    username: &str,
    password: &str,
    domain: &str,
    width: u16,
    height: u16,
    security: &str,
    clipboard: bool,
    errors: UnboundedSender<String>,
) -> std::io::Result<Child> {
    let display_str = format!(":{}", display_num);
    let geometry = format!("{}x{}", width, height);

    let mut cmd = Command::new("xfreerdp3");
    cmd.env("DISPLAY", &display_str);

    // Connection target
    cmd.arg(format!("/v:{}:{}", host, port));
    cmd.arg(format!("/u:{}", username));
    cmd.arg(format!("/p:{}", password));
    if !domain.is_empty() {
        cmd.arg(format!("/d:{}", domain));
    }

    // Display settings
    cmd.arg(format!("/size:{}", geometry));
    cmd.arg("/bpp:32");
    cmd.arg("/gfx");

    // Security mode — "tls", "nla", "rdp", or "any"
    cmd.arg(format!("/sec:{}", security));
    // Accept all certificates for lab/internal use
    cmd.arg("/cert:ignore");

    // Dynamic resolution — allows us to resize via xrandr
    cmd.arg("/dynamic-resolution");

    // Disable features we don't need
    cmd.arg("-decorations");
    cmd.arg("-wallpaper");
    cmd.arg("-aero");
    cmd.arg("-themes");
    // Audio stays off by not mentioning it: "-sound" and "-microphone" load the
    // channels, and without an audio device here that ends the whole session.

    // Clipboard redirection
    if clipboard {
        cmd.arg("+clipboard");
    } else {
        cmd.arg("-clipboard");
    }

    // TODO: audio forwarding — could use /sound:sys:pulse with a per-session PulseAudio sink

    cmd.stdin(Stdio::null());
    cmd.stdout(Stdio::piped());
    cmd.stderr(Stdio::piped());
    cmd.kill_on_drop(true);

    info!(
        display_str = %display_str,
        host = %host,
        port = %port,
        username = %username,
        geometry = %geometry,
        "spawning xfreerdp3"
    );

    let mut child = cmd.spawn()?;
    info!(pid = child.id().unwrap_or(0), "xfreerdp3 process started");

    // Drain xfreerdp's output. Unread pipes fill up (~64 KB) and xfreerdp
    // then blocks on its next log write, freezing the session.
    if let Some(out) = child.stdout.take() {
        tokio::spawn(forward_output(out, errors.clone()));
    }
    if let Some(err) = child.stderr.take() {
        tokio::spawn(forward_output(err, errors));
    }

    Ok(child)
}

/// Forward xfreerdp log lines to our log: errors as warnings, the rest at debug.
/// Errors also go to the session, which reports them to the browser.
async fn forward_output<R: AsyncRead + Unpin>(stream: R, errors: UnboundedSender<String>) {
    let mut lines = BufReader::new(stream).lines();
    while let Ok(Some(line)) = lines.next_line().await {
        if line.contains("[ERROR]") || line.contains("[FATAL]") {
            warn!(target: "xfreerdp3", "{}", line);
            if line.contains("winpr_log_backtrace") {
                continue; // dozens of lines that only help in our own log
            }
            // Drop the timestamp and thread ids for the browser
            let text = line.split_once("] [ERROR]").map_or(line.as_str(), |(_, text)| text);
            let _ = errors.send(text.to_string());
        } else {
            debug!(target: "xfreerdp3", "{}", line);
        }
    }
}

/// Turn xfreerdp's error codes into something a user can act on.
/// Returns None if the log contains no code we know.
pub fn explain_errors(log: &[String]) -> Option<&'static str> {
    const KNOWN: &[(&str, &str)] = &[
        ("PASSWORD_EXPIRED", "The password has expired"),
        ("PASSWORD_MUST_CHANGE", "The password must be changed before logging in"),
        ("ACCOUNT_LOCKED_OUT", "The account is locked out"),
        ("ACCOUNT_DISABLED", "The account is disabled"),
        ("ACCOUNT_EXPIRED", "The account has expired"),
        ("ACCOUNT_RESTRICTION", "An account restriction prevents this login"),
        ("LOGON_FAILURE", "Authentication failed — check username, password and domain"),
        ("WRONG_PASSWORD", "Authentication failed — check username, password and domain"),
        ("AUTHENTICATION_FAILED", "Authentication failed — check username, password and domain"),
        ("DNS_NAME_NOT_FOUND", "The host name could not be resolved"),
        ("DNS_ERROR", "The host name could not be resolved"),
        ("SECURITY_NEGO_CONNECT_FAILED", "The host does not accept the requested security mode (NLA)"),
        ("TLS_CONNECT_FAILED", "The TLS handshake with the host failed"),
        ("DISCONNECTED_BY_OTHER_CONNECTION", "Another client took over this Windows session"),
        ("LOGOFF_BY_USER", "The user logged off"),
        ("RPC_INITIATED_DISCONNECT", "The session was disconnected by an administrator"),
        ("IDLE_TIMEOUT", "The host closed the session because it was idle"),
        ("CONNECT_TRANSPORT_FAILED", "The host broke off the connection"),
    ];
    KNOWN
        .iter()
        .find(|(code, _)| log.iter().any(|line| line.contains(code)))
        .map(|(_, text)| *text)
}

/// Kill an xfreerdp3 child process gracefully, falling back to SIGKILL.
pub async fn kill_xfreerdp(child: &mut Child) {
    if let Some(pid) = child.id() {
        info!(pid, "terminating xfreerdp3");
        // Try SIGTERM first
        unsafe {
            libc::kill(pid as i32, libc::SIGTERM);
        }
        // Give it a moment to exit
        match tokio::time::timeout(std::time::Duration::from_secs(3), child.wait()).await {
            Ok(Ok(status)) => {
                info!(pid, ?status, "xfreerdp3 exited after SIGTERM");
            }
            _ => {
                warn!(pid, "xfreerdp3 did not exit after SIGTERM, sending SIGKILL");
                let _ = child.kill().await;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn explains_known_codes_most_specific_first() {
        let log = |lines: &[&str]| lines.iter().map(|l| l.to_string()).collect::<Vec<_>>();

        assert_eq!(
            explain_errors(&log(&[
                "[ERROR] ERRCONNECT_LOGON_FAILURE [0x00020014]",
                "[ERROR] ERRCONNECT_CONNECT_TRANSPORT_FAILED [0x0002000D]",
            ])),
            Some("Authentication failed — check username, password and domain")
        );
        assert_eq!(explain_errors(&log(&["[ERROR] audin_pulse_connect failed"])), None);
        assert_eq!(explain_errors(&[]), None);
    }
}
