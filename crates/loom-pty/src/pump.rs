//! The three session threads every backend shares: reader (with the cursor-position reply), writer and waiter.

use std::io::{Read, Write};
use std::sync::{mpsc as std_mpsc, Arc};

use tokio::sync::{mpsc, oneshot};

use crate::child::{Containment, ProcessTree, PtyChild, PtyWriter, Shared};
use crate::dsr::{DsrScanner, DSR_REPLY};
use crate::error::PtyError;
use crate::spec::StopTimings;

const OUTPUT_QUEUE: usize = 256;
const READ_BUF: usize = 4096;

pub(crate) struct Io {
    pub reader: Box<dyn Read + Send>,
    pub writer: Box<dyn Write + Send>,
}

pub(crate) fn assemble(io: Io, containment: Box<dyn Containment>, timings: StopTimings) -> Result<PtyChild, PtyError> {
    let (in_tx, in_rx) = std_mpsc::channel::<Vec<u8>>();
    let input = PtyWriter::new(in_tx);
    let (out_tx, output) = mpsc::channel::<Vec<u8>>(OUTPUT_QUEUE);
    let (exit_tx, exit) = oneshot::channel();
    let shared = Arc::new(Shared::new(containment));

    spawn_named("loom-pty-writer", move || write_loop(io.writer, in_rx))?;
    let replies = input.clone();
    spawn_named("loom-pty-reader", move || read_loop(io.reader, out_tx, replies))?;
    let waiter = Arc::clone(&shared);
    spawn_named("loom-pty-waiter", move || {
        let info = waiter.wait_and_teardown();
        let _ = exit_tx.send(info);
    })?;

    let tree = ProcessTree::new(shared, input.clone(), timings);
    Ok(PtyChild { output, input, exit, tree })
}

fn spawn_named(name: &str, f: impl FnOnce() + Send + 'static) -> Result<(), PtyError> {
    std::thread::Builder::new().name(name.into()).spawn(f)?;
    Ok(())
}

fn write_loop(mut writer: Box<dyn Write + Send>, rx: std_mpsc::Receiver<Vec<u8>>) {
    for msg in rx {
        if writer.write_all(&msg).and_then(|()| writer.flush()).is_err() {
            break;
        }
    }
}

/// Keeps draining after the consumer is gone: a ConPTY whose output pipe is not read cannot close.
fn read_loop(mut reader: Box<dyn Read + Send>, out: mpsc::Sender<Vec<u8>>, replies: PtyWriter) {
    let mut scanner = DsrScanner::default();
    let mut buf = [0u8; READ_BUF];
    let mut consumer_open = true;
    while let Ok(n) = reader.read(&mut buf) {
        if n == 0 {
            break;
        }
        for _ in 0..scanner.feed(&buf[..n]) {
            let _ = replies.write(DSR_REPLY);
        }
        if consumer_open && out.blocking_send(buf[..n].to_vec()).is_err() {
            consumer_open = false;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::spec::ExitInfo;
    use std::io::Cursor;
    use std::sync::Mutex;
    use std::time::Duration;

    struct Capture(Arc<Mutex<Vec<u8>>>);
    impl Write for Capture {
        fn write(&mut self, b: &[u8]) -> std::io::Result<usize> {
            self.0.lock().unwrap().extend_from_slice(b);
            Ok(b.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    struct NoTree;
    impl Containment for NoTree {
        fn root_pid(&self) -> u32 {
            0
        }
        fn wait_root(&self) -> ExitInfo {
            ExitInfo { code: 7 }
        }
        fn members(&self) -> Result<Vec<u32>, PtyError> {
            Ok(Vec::new())
        }
        fn terminate_tree(&self) {}
        fn describe(&self) -> &'static str {
            "none"
        }
    }

    #[test]
    fn the_reader_answers_each_request_and_forwards_every_byte() {
        let sent = Arc::new(Mutex::new(Vec::new()));
        let stream = b"a\x1b[6nb\x1b[6nc".to_vec();
        let io = Io { reader: Box::new(Cursor::new(stream.clone())), writer: Box::new(Capture(Arc::clone(&sent))) };
        let mut child = assemble(io, Box::new(NoTree), StopTimings::default()).unwrap();

        let exit = child.exit.blocking_recv().unwrap();
        assert_eq!(exit, ExitInfo { code: 7 });
        let mut got = Vec::new();
        while let Some(chunk) = child.output.blocking_recv() {
            got.extend(chunk);
        }
        assert_eq!(got, stream, "output is forwarded untouched");
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while sent.lock().unwrap().len() < 2 * DSR_REPLY.len() && std::time::Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(10));
        }
        assert_eq!(*sent.lock().unwrap(), [DSR_REPLY, DSR_REPLY].concat());
    }
}
