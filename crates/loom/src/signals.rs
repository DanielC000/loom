//! The OS stop signals, named as Node names them. Registered once, early, so a stop during boot is seen too; each one is a stop request.

use std::io;

use loom_gateway::Stop;

/// Registers the handlers now, so a signal that arrives before anyone listens is held in the request channel, not lost. Each handler is installed on
/// its own: one that cannot be installed is warned about by name and leaves the others active.
pub fn watch(stop: &Stop) {
    platform::watch(stop);
}

fn not_installed(name: &str, error: &io::Error) {
    tracing::warn!(%error, "[boot] the {name} stop handler could not be installed; the other stop handlers are active, and {name} will end the daemon with no marker and no drain");
}

#[cfg(unix)]
mod platform {
    use loom_gateway::Stop;
    use tokio::signal::unix::{signal, SignalKind};

    use super::not_installed;

    pub fn watch(stop: &Stop) {
        for (kind, name) in [(SignalKind::interrupt(), "SIGINT"), (SignalKind::terminate(), "SIGTERM"), (SignalKind::hangup(), "SIGHUP")] {
            match signal(kind) {
                Ok(mut stream) => {
                    let stop = stop.clone();
                    tokio::spawn(async move {
                        while stream.recv().await.is_some() {
                            stop.request(name);
                        }
                    });
                }
                Err(error) => not_installed(name, &error),
            }
        }
    }
}

/// Windows has no SIGTERM to send. Ctrl+C is Node's SIGINT and closing the console window is its SIGHUP; the OS ends the process a few seconds after
/// the close event whatever the handler does, so the marker write has to fit in that bound.
#[cfg(windows)]
mod platform {
    use loom_gateway::Stop;
    use tokio::signal::windows::{ctrl_c, ctrl_close};

    use super::not_installed;

    pub fn watch(stop: &Stop) {
        match ctrl_c() {
            Ok(mut interrupt) => {
                let stop = stop.clone();
                tokio::spawn(async move {
                    while interrupt.recv().await.is_some() {
                        stop.request("SIGINT");
                    }
                });
            }
            Err(error) => not_installed("SIGINT", &error),
        }
        match ctrl_close() {
            Ok(mut close) => {
                let stop = stop.clone();
                tokio::spawn(async move {
                    while close.recv().await.is_some() {
                        stop.request("SIGHUP");
                    }
                });
            }
            Err(error) => not_installed("SIGHUP", &error),
        }
    }
}

#[cfg(test)]
#[cfg(unix)]
mod tests {
    use std::time::Duration;

    use super::*;

    /// Delivers `signal` to this process with `kill`. The handlers are installed first, so the default action (ending the test process) never applies.
    fn raise(signal: i32) {
        let status = std::process::Command::new("kill").arg(format!("-{signal}")).arg(std::process::id().to_string()).status().unwrap();
        assert!(status.success());
    }

    /// One test, in sequence: a signal goes to the whole process, so parallel tests would hear each other's.
    #[tokio::test]
    async fn each_stop_signal_is_named_as_node_names_it() {
        let (stop, mut requests) = Stop::channel();
        watch(&stop);
        for (number, name) in [(15, "SIGTERM"), (2, "SIGINT"), (1, "SIGHUP")] {
            raise(number);
            let seen = tokio::time::timeout(Duration::from_secs(20), requests.recv()).await.expect("the signal was never seen");
            assert_eq!(seen.as_deref(), Some(name));
        }
    }
}
