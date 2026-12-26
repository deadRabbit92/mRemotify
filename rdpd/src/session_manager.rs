use dashmap::DashMap;
use std::path::Path;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Arc;
use tracing::{info, warn};

/// Tracks active sessions and allocates X display numbers.
///
/// Display numbers start at 10 and increment. Released numbers are NOT reused
/// to avoid races with lingering Xvnc processes.
pub struct SessionManager {
    /// Maps display_num → session metadata (currently just a marker).
    sessions: DashMap<u32, SessionInfo>,
    /// Next display number to allocate.
    next_display: AtomicU32,
}

pub struct SessionInfo {
    pub host: String,
    pub username: String,
}

impl SessionManager {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            sessions: DashMap::new(),
            next_display: AtomicU32::new(10),
        })
    }

    /// Allocate a new display number for a session.
    ///
    /// Numbers that still have an X lock file are skipped: the files survive a
    /// container restart while our counter starts over, and Xvnc refuses to
    /// start when the PID in a stale lock happens to be in use again.
    pub fn allocate_display(&self) -> u32 {
        loop {
            let num = self.next_display.fetch_add(1, Ordering::Relaxed);
            if display_in_use(Path::new("/tmp"), num) {
                warn!(display_num = num, "display has a leftover X lock, skipping");
                continue;
            }
            info!(display_num = num, "allocated display number");
            return num;
        }
    }

    /// Register a session as active.
    pub fn register(&self, display_num: u32, host: String, username: String) {
        self.sessions.insert(display_num, SessionInfo { host, username });
        info!(display_num, active = self.sessions.len(), "session registered");
    }

    /// Remove a session when it ends.
    pub fn unregister(&self, display_num: u32) {
        if self.sessions.remove(&display_num).is_some() {
            info!(display_num, active = self.sessions.len(), "session unregistered");
        } else {
            warn!(display_num, "attempted to unregister unknown session");
        }
    }

    /// Number of active sessions.
    pub fn active_count(&self) -> usize {
        self.sessions.len()
    }
}

fn display_in_use(tmp: &Path, num: u32) -> bool {
    tmp.join(format!(".X{num}-lock")).exists() || tmp.join(format!(".X11-unix/X{num}")).exists()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn leftover_lock_or_socket_marks_display_in_use() {
        let tmp = std::env::temp_dir().join(format!("rdpd-test-{}", std::process::id()));
        std::fs::create_dir_all(tmp.join(".X11-unix")).unwrap();
        std::fs::write(tmp.join(".X10-lock"), "20").unwrap();
        std::fs::write(tmp.join(".X11-unix/X11"), "").unwrap();

        assert!(display_in_use(&tmp, 10));
        assert!(display_in_use(&tmp, 11));
        assert!(!display_in_use(&tmp, 12));

        std::fs::remove_dir_all(&tmp).unwrap();
    }
}
