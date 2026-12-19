//! The text a drained message actually writes. One function, [`annotated_message_text`], serves both the write and `written_len`
//! (TS `annotatedMessageText`, `pty/host.ts` 1153): two copies would let the byte bound count something other than what is written.
//!
//! Every length here is in UTF-16 units, because that is what JavaScript counts and what the byte bound was tuned against.

use crate::message::{Queued, Slot};

pub const PASTE_RECOVERY_TAG: &str = "[loom:paste-recovery]";
const POSSIBLE_DUPLICATE_PREFIX: &str = "[loom:possible-duplicate root:";

/// The text one queued message writes at submit generation `current_gen`. Resolving the delivery tail is a side effect (it is memoised on the
/// message, decision ea77f71d), so the first call on a message fixes its tail for every later call.
pub(crate) fn annotated_message_text(message: &Queued, give_up_gen: Option<u64>, current_gen: u64) -> String {
    let base = message.text_with_delivery_tail();
    let framed = match give_up_gen {
        Some(_) => frame_possible_duplicate(&base, &message.logical_id),
        None => base,
    };
    let aged = annotate_paste_recovery_age(&framed, message.minted_at_gen, current_gen, message.minted_at_wall_ms);
    annotate_mint_stamp(aged, give_up_gen, message.minted_at_gen, current_gen, message.minted_at_wall_ms)
}

/// TS `joinSubmittedText`: the members' texts in order, one drain separator between two.
pub(crate) fn join_submitted_text(slots: &[Slot], current_gen: u64) -> String {
    let parts: Vec<String> = slots.iter().map(|slot| slot.written_text(current_gen)).collect();
    parts.join(crate::entry::DRAIN_SEPARATOR)
}

/// `[loom:possible-duplicate root:<8 hex>] ` marks a re-delivery. Idempotent: an existing tag is replaced, never doubled.
pub fn frame_possible_duplicate(text: &str, root_msg_id: &str) -> String {
    format!("{POSSIBLE_DUPLICATE_PREFIX}{}] {}", possible_duplicate_root_label(root_msg_id), strip_possible_duplicate_frame(text))
}

/// The inverse of [`frame_possible_duplicate`]: a leading `[loom:possible-duplicate root:<8 lowercase hex>] ` goes, anything else stays.
pub fn strip_possible_duplicate_frame(text: &str) -> &str {
    let Some(rest) = text.strip_prefix(POSSIBLE_DUPLICATE_PREFIX) else {
        return text;
    };
    let hex_len = rest.bytes().take(8).take_while(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')).count();
    match rest.get(hex_len..).and_then(|after| after.strip_prefix("] ")) {
        Some(stripped) if hex_len == 8 => stripped,
        _ => text,
    }
}

/// The first eight characters when they are lowercase hex, else a 32-bit FNV-1a of the whole id (decision 78e4b3f2: `resendOf` is raw MCP input).
fn possible_duplicate_root_label(root_msg_id: &str) -> String {
    let head: String = root_msg_id.chars().take(8).collect();
    if head.len() == 8 && head.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
        head
    } else {
        fnv1a32(root_msg_id)
    }
}

/// TS `fnv1a32` (`pty/host.ts` 206): FNV-1a over UTF-16 code units, eight lowercase hex digits.
pub fn fnv1a32(text: &str) -> String {
    let hash = text.encode_utf16().fold(0x811c_9dc5_u32, |h, unit| (h ^ u32::from(unit)).wrapping_mul(0x0100_0193));
    format!("{hash:08x}")
}

/// Decision 4af5aefa: annotates only a paste-recovery notice that is at least one generation old (or was minted before this session began).
fn annotate_paste_recovery_age(text: &str, minted_at_gen: Option<u64>, current_gen: u64, minted_at_wall_ms: Option<i64>) -> String {
    if minted_at_gen.is_none() && minted_at_wall_ms.is_none() {
        return text.to_owned();
    }
    if minted_at_gen.is_some_and(|minted| current_gen <= minted) {
        return text.to_owned();
    }
    let stripped = strip_possible_duplicate_frame(text);
    let Some(after_tag) = stripped.strip_prefix(PASTE_RECOVERY_TAG) else {
        return text.to_owned();
    };
    let frame_prefix = &text[..text.len() - stripped.len()];
    let note = if let Some(minted) = minted_at_gen {
        let since = current_gen - minted;
        let sent_at = minted_at_wall_ms.map_or_else(String::new, |ms| format!(" Originally sent at {}.", iso_8601(ms)));
        let plural = if since == 1 { "" } else { "s" };
        format!("[this refers to an EARLIER message ({since} submit generation{plural} ago), not your most recent one.{sent_at}]")
    } else if let Some(ms) = minted_at_wall_ms {
        format!("[this refers to a message minted at {}, from BEFORE this session began — compare that timestamp against your own handoff/transcript to judge whether it's still current.]", iso_8601(ms))
    } else {
        return text.to_owned();
    };
    format!("{frame_prefix}{PASTE_RECOVERY_TAG} {note} {}", trim_start_js(after_tag))
}

/// Decision 21a281b6: the mint-time stamp rides an ordinary message once, at drain time. Gate 2 leaves a re-delivery (`give_up_gen`) alone and
/// gate 1 leaves a message's own first write alone, so a resend still content-matches the original.
fn annotate_mint_stamp(
    text: String,
    give_up_gen: Option<u64>,
    minted_at_gen: Option<u64>,
    current_gen: u64,
    minted_at_wall_ms: Option<i64>,
) -> String {
    let Some(minted_ms) = minted_at_wall_ms else {
        return text;
    };
    if give_up_gen.is_some() {
        return text;
    }
    if minted_at_gen.is_some_and(|minted| current_gen <= minted) {
        return text;
    }
    format!("{text}\n\n[loom:mint-time] Originally sent at {}.", iso_8601(minted_ms))
}

/// JavaScript `String.prototype.trimStart`: the Unicode spaces and line terminators, plus the byte-order mark, but not U+0085.
pub fn trim_start_js(text: &str) -> &str {
    text.trim_start_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}')
}

/// JavaScript `new Date(ms).toISOString()` for the supported range (years 0 to 9999); outside it the extended `+YYYYYY` form.
pub fn iso_8601(ms: i64) -> String {
    let days = ms.div_euclid(86_400_000);
    let in_day = ms.rem_euclid(86_400_000);
    let (year, month, day) = civil_from_days(days);
    let (hour, minute, second, milli) = (in_day / 3_600_000, in_day / 60_000 % 60, in_day / 1_000 % 60, in_day % 1_000);
    let year_text = match year {
        0..=9999 => format!("{year:04}"),
        y if y < 0 => format!("-{:06}", -y),
        y => format!("+{y:06}"),
    };
    format!("{year_text}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{milli:03}Z")
}

/// Days since 1970-01-01 to a proleptic Gregorian date (Howard Hinnant's `civil_from_days`).
fn civil_from_days(days: i64) -> (i64, i64, i64) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let day_of_era = z.rem_euclid(146_097);
    let year_of_era = (day_of_era - day_of_era / 1_460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let mp = (5 * day_of_year + 2) / 153;
    let day = day_of_year - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = year_of_era + era * 400 + i64::from(month <= 2);
    (year, month, day)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::entry::{utf16_len, Kind};
    use crate::message::GiveUp;

    fn msg(text: &str) -> Queued {
        Queued::new(text, Kind::Agent)
    }

    /// The text of a first delivery (no give-up); [`redelivered`] is the same message after a give-up.
    fn annotated_message_text(message: &mut Queued, current_gen: u64) -> String {
        super::annotated_message_text(message, None, current_gen)
    }

    fn redelivered(message: &mut Queued, current_gen: u64) -> String {
        super::annotated_message_text(message, Some(1), current_gen)
    }

    #[test]
    fn a_plain_message_writes_its_own_text() {
        assert_eq!(annotated_message_text(&mut msg("hello"), 7), "hello");
    }

    /// `new Date(...).toISOString()` for dates JavaScript prints (checked against known values).
    #[test]
    fn the_iso_form_matches_javascript() {
        assert_eq!(iso_8601(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(iso_8601(1_700_000_000_123), "2023-11-14T22:13:20.123Z");
        assert_eq!(iso_8601(951_782_400_000), "2000-02-29T00:00:00.000Z");
        assert_eq!(iso_8601(-1), "1969-12-31T23:59:59.999Z");
        assert_eq!(iso_8601(253_402_300_800_000), "+010000-01-01T00:00:00.000Z");
    }

    /// TS fnv1a32 over UTF-16 units: the standard FNV-1a vectors, and an astral character counts as its two surrogates.
    #[test]
    fn the_hash_is_fnv1a_over_utf16_units() {
        assert_eq!(fnv1a32(""), "811c9dc5");
        assert_eq!(fnv1a32("a"), "e40c292c");
        assert_eq!(fnv1a32("foobar"), "bf9cf968");
        assert_ne!(fnv1a32("\u{1F600}"), fnv1a32("\u{fffd}"));
        // Values the reference's own `fnv1a32` prints for these inputs: a UTF-8 byte loop would differ on both.
        assert_eq!(fnv1a32("\u{e9}"), "6c0b6c44");
        assert_eq!(fnv1a32("\u{1F600}"), "cb31c4b8");
    }

    #[test]
    fn a_possible_duplicate_frame_is_idempotent_and_strippable() {
        let framed = frame_possible_duplicate("body", "0123abcd-ffff");
        assert_eq!(framed, "[loom:possible-duplicate root:0123abcd] body");
        assert_eq!(frame_possible_duplicate(&framed, "99999999-x"), "[loom:possible-duplicate root:99999999] body");
        assert_eq!(strip_possible_duplicate_frame(&framed), "body");
        assert_eq!(
            strip_possible_duplicate_frame("[loom:possible-duplicate root:0123ABCD] body"),
            "[loom:possible-duplicate root:0123ABCD] body"
        );
        assert_eq!(
            strip_possible_duplicate_frame("[loom:possible-duplicate root:0123abc] body"),
            "[loom:possible-duplicate root:0123abc] body"
        );
        assert_eq!(strip_possible_duplicate_frame("plain"), "plain");
    }

    #[test]
    fn a_root_id_that_is_not_hex_falls_back_to_a_hash() {
        let framed = frame_possible_duplicate("b", "not-a-uuid");
        assert_eq!(framed, format!("[loom:possible-duplicate root:{}] b", fnv1a32("not-a-uuid")));
        assert_eq!(strip_possible_duplicate_frame(&framed), "b");
    }

    /// Decision 78e4b3f2: a message that gave up is framed as a possible duplicate at the write, and its stored text stays pristine.
    #[test]
    fn a_given_up_message_is_framed_at_write_time_only() {
        let mut m = msg("body");
        m.logical_id = "0123abcd-1".into();
        assert_eq!(annotated_message_text(&mut m, 1), "body");
        assert_eq!(redelivered(&mut m, 1), "[loom:possible-duplicate root:0123abcd] body");
        assert_eq!(m.text, "body");
    }

    /// Decision 21a281b6, gate 1: the stamp is off on a message's own generation and on from the next.
    #[test]
    fn the_mint_stamp_appears_only_once_the_generation_has_advanced() {
        let mut m = msg("hi");
        m.minted_at_gen = Some(3);
        m.minted_at_wall_ms = Some(1_700_000_000_000);
        assert_eq!(annotated_message_text(&mut m, 3), "hi");
        assert_eq!(annotated_message_text(&mut m, 4), "hi\n\n[loom:mint-time] Originally sent at 2023-11-14T22:13:20.000Z.");
    }

    /// Decision 21a281b6, gate 2: a re-delivery keeps its text, so a manual resend can still content-match it.
    #[test]
    fn the_mint_stamp_never_rides_a_redelivery() {
        let mut m = msg("hi");
        m.logical_id = "0123abcd".into();
        m.minted_at_gen = Some(0);
        m.minted_at_wall_ms = Some(0);
        assert_eq!(redelivered(&mut m, 9), "[loom:possible-duplicate root:0123abcd] hi");
    }

    /// A wall-clock stamp alone (no minted generation) stamps at once: gate 1 needs a generation to compare.
    #[test]
    fn a_wall_clock_stamp_without_a_generation_stamps_at_once() {
        let mut m = msg("hi");
        m.minted_at_wall_ms = Some(0);
        assert_eq!(annotated_message_text(&mut m, 0), "hi\n\n[loom:mint-time] Originally sent at 1970-01-01T00:00:00.000Z.");
    }

    #[test]
    fn a_stale_paste_recovery_notice_discloses_its_age() {
        let mut m = msg("[loom:paste-recovery]   resend this");
        m.minted_at_gen = Some(2);
        assert_eq!(annotated_message_text(&mut m, 2), "[loom:paste-recovery]   resend this");
        let one = annotated_message_text(&mut m, 3);
        assert_eq!(
            one,
            "[loom:paste-recovery] [this refers to an EARLIER message (1 submit generation ago), not your most recent one.] resend this"
        );
        let many = annotated_message_text(&mut m, 5);
        assert!(many.contains("(3 submit generations ago)"), "{many}");
        m.minted_at_wall_ms = Some(0);
        assert!(annotated_message_text(&mut m, 5).contains("Originally sent at 1970-01-01T00:00:00.000Z.]"));
    }

    /// Decision 4af5aefa: the tag is read through a possible-duplicate frame, and the frame stays in front.
    #[test]
    fn the_paste_recovery_age_is_found_behind_a_possible_duplicate_frame() {
        let mut m = msg("[loom:paste-recovery] x");
        m.logical_id = "0123abcd".into();
        m.minted_at_gen = Some(0);
        let text = redelivered(&mut m, 4);
        assert!(
            text.starts_with("[loom:possible-duplicate root:0123abcd] [loom:paste-recovery] [this refers to an EARLIER message (4 "),
            "{text}"
        );
    }

    #[test]
    fn a_message_that_is_not_a_paste_recovery_notice_has_no_age_note() {
        let mut m = msg("ordinary");
        m.minted_at_gen = Some(0);
        assert_eq!(annotated_message_text(&mut m, 9), "ordinary");
    }

    /// Decision ea77f71d: the delivery tail resolves once, on first touch, and a later change to what it would return is never seen.
    #[test]
    fn the_delivery_tail_resolves_once() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::Arc;
        let calls = Arc::new(AtomicUsize::new(0));
        let seen = Arc::clone(&calls);
        let mut m = msg("body");
        m.set_tail(move || Some(format!(" [tail {}]", seen.fetch_add(1, Ordering::SeqCst))));
        assert_eq!(annotated_message_text(&mut m, 0), "body [tail 0]");
        assert_eq!(annotated_message_text(&mut m, 0), "body [tail 0]");
        assert_eq!(calls.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn a_failing_or_empty_tail_adds_nothing_and_is_still_resolved_once() {
        let mut empty = msg("a");
        empty.set_tail(|| Some(String::new()));
        assert_eq!(annotated_message_text(&mut empty, 0), "a");
        fn throws() -> Option<String> {
            panic!("resolver threw")
        }
        let mut failing = msg("b");
        failing.set_tail(throws);
        assert_eq!(annotated_message_text(&mut failing, 0), "b");
        assert_eq!(annotated_message_text(&mut failing, 0), "b");
    }

    #[test]
    fn the_join_puts_the_drain_separator_between_members_only() {
        let two = vec![Slot::new(msg("one"), GiveUp::default(), 0), Slot::new(msg("two"), GiveUp::default(), 1)];
        assert_eq!(join_submitted_text(&two, 0), "one\n\n────────\n\ntwo");
        assert_eq!(utf16_len(&join_submitted_text(&two, 0)), 3 + crate::entry::DRAIN_SEPARATOR_LEN + 3);
    }

    /// JavaScript `trimStart` trims the byte-order mark and not the next-line control.
    #[test]
    fn trim_start_follows_javascript_whitespace() {
        assert_eq!(trim_start_js("\u{feff}\u{a0} \t\nx"), "x");
        assert_eq!(trim_start_js("\u{85}x"), "\u{85}x");
    }
}
