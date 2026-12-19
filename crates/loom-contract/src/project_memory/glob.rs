//! The trigger-glob matcher: `*`, `**`, `?` over a whole path-like token, in time linear in `pieces x token length`.
//! TS: `triggerGlobToPieces` / `triggerGlobMatches` in `sessions/project-memory-recall.ts` (primary commit `da31a5834`).

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Piece {
    Literal(u16),
    /// `?`: one unit, not `/`.
    AnyOne,
    /// `*`: any run of non-`/` units.
    AnyRun,
    /// `**`: any run of units that are not line terminators (`/` allowed).
    AnyDepth,
    /// `**/` at a segment start: optionally a run of non-line-terminators and then a `/`.
    OptionalDirs,
}

const SLASH: u16 = b'/' as u16;
const STAR: u16 = b'*' as u16;
const QUESTION: u16 = b'?' as u16;

/// What a regex `.` refuses: `\n`, `\r`, U+2028, U+2029.
fn is_line_terminator(unit: u16) -> bool {
    matches!(unit, 0x000A | 0x000D | 0x2028 | 0x2029)
}

/// A compiled glob. Pieces are UTF-16 code units, as in the reference: a surrogate pair is two units, and a lone `?` takes one.
/// A bare leading `*` with no slash anywhere is read as `**/*...` so `*.ts` matches that file at any depth.
pub(super) struct Glob(Vec<Piece>);

impl Glob {
    pub(super) fn new(raw: &str) -> Self {
        let prefixed;
        let glob = if raw.starts_with('*') && !raw.starts_with("**") && !raw.contains('/') {
            prefixed = format!("**/{raw}");
            prefixed.as_str()
        } else {
            raw
        };
        let units: Vec<u16> = glob.encode_utf16().collect();
        let mut pieces = Vec::new();
        let mut i = 0;
        while i < units.len() {
            match units[i] {
                STAR if units.get(i + 1) == Some(&STAR) => {
                    let slash_before = i == 0 || units[i - 1] == SLASH;
                    if slash_before && units.get(i + 2) == Some(&SLASH) {
                        pieces.push(Piece::OptionalDirs);
                        i += 3;
                    } else {
                        pieces.push(Piece::AnyDepth);
                        i += 2;
                    }
                }
                STAR => {
                    pieces.push(Piece::AnyRun);
                    i += 1;
                }
                QUESTION => {
                    pieces.push(Piece::AnyOne);
                    i += 1;
                }
                other => {
                    pieces.push(Piece::Literal(other));
                    i += 1;
                }
            }
        }
        Self(pieces)
    }

    pub(super) fn matches(&self, token: &str) -> bool {
        self.run(token).0
    }

    /// The match and the number of table cells it evaluated: `pieces x (units + 1)`, whatever the glob and token.
    #[cfg(test)]
    pub(super) fn matches_counting_steps(&self, token: &str) -> (bool, usize) {
        self.run(token)
    }

    /// Bottom-up over (piece, position): `next[j]` says the pieces after this one match `token[j..]` entirely.
    fn run(&self, token: &str) -> (bool, usize) {
        let units: Vec<u16> = token.encode_utf16().collect();
        let n = units.len();
        let mut next = vec![false; n + 2];
        next[n] = true;
        let mut steps = 0;
        for piece in self.0.iter().rev() {
            let mut cur = vec![false; n + 2];
            // For `OptionalDirs`: some k >= j with units[j..k] free of line terminators, units[k] == '/' and next[k + 1].
            let mut slash_reachable = false;
            for j in (0..=n).rev() {
                steps += 1;
                let unit = units.get(j).copied();
                cur[j] = match *piece {
                    Piece::Literal(want) => unit == Some(want) && next[j + 1],
                    Piece::AnyOne => unit.is_some_and(|u| u != SLASH) && next[j + 1],
                    Piece::AnyRun => next[j] || (unit.is_some_and(|u| u != SLASH) && cur[j + 1]),
                    Piece::AnyDepth => next[j] || (unit.is_some_and(|u| !is_line_terminator(u)) && cur[j + 1]),
                    Piece::OptionalDirs => {
                        slash_reachable = unit.is_some_and(|u| (u == SLASH && next[j + 1]) || (!is_line_terminator(u) && slash_reachable));
                        next[j] || slash_reachable
                    }
                };
            }
            next = cur;
        }
        (next[0], steps)
    }
}

#[cfg(test)]
mod tests;
