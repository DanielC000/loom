const REQUEST: &[u8] = b"\x1b[6n";

/// The reply to a cursor-position request. Without it a ConPTY child never starts.
pub const DSR_REPLY: &[u8] = b"\x1b[1;1R";

/// Counts cursor-position requests in a byte stream, however it is chunked.
#[derive(Debug, Default)]
pub struct DsrScanner {
    carry: Vec<u8>,
}

impl DsrScanner {
    pub fn feed(&mut self, chunk: &[u8]) -> usize {
        self.carry.extend_from_slice(chunk);
        let asks = self.carry.windows(REQUEST.len()).filter(|w| *w == REQUEST).count();
        let keep = REQUEST.len() - 1;
        let drop_to = self.carry.len().saturating_sub(keep);
        self.carry.drain(..drop_to);
        asks
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn count_whole(bytes: &[u8]) -> usize {
        bytes.windows(REQUEST.len()).filter(|w| *w == REQUEST).count()
    }

    fn count_chunked(bytes: &[u8], size: usize) -> usize {
        let mut s = DsrScanner::default();
        bytes.chunks(size).map(|c| s.feed(c)).sum()
    }

    #[test]
    fn a_request_split_at_every_byte_is_still_one() {
        for split in 1..REQUEST.len() {
            let mut s = DsrScanner::default();
            assert_eq!(s.feed(&REQUEST[..split]) + s.feed(&REQUEST[split..]), 1, "split {split}");
        }
    }

    #[test]
    fn a_request_is_never_counted_twice_across_chunks() {
        let mut s = DsrScanner::default();
        assert_eq!(s.feed(b"x\x1b[6n"), 1);
        assert_eq!(s.feed(b"y"), 0);
        assert_eq!(s.feed(b"\x1b[6n\x1b[6n"), 2);
    }

    #[test]
    fn recorded_engine_output_counts_the_same_at_any_chunk_size() {
        let corpus = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../spikes/pty-host/corpus");
        let mut seen = 0;
        for name in
            ["windows-acceptEdits.bin", "windows-auto.bin", "windows-plan.bin", "linux-acceptEdits.bin", "linux-auto.bin", "linux-plan.bin"]
        {
            let bytes = std::fs::read(corpus.join(name)).unwrap();
            let whole = count_whole(&bytes);
            for size in [1, 2, 3, 7, 64, 4096] {
                assert_eq!(count_chunked(&bytes, size), whole, "{name} at chunk size {size}");
            }
            seen += whole;
        }
        assert!(seen > 0, "the corpus must contain at least one request or the check proves nothing");
    }
}
