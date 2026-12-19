//! `Date.parse` for the one format the engine writes into its transcript lines: ISO 8601 with a `Z` or numeric offset.
//!
//! V8's `Date.parse` also accepts forms this does not, so each is `None` here although V8 reads it (checked against Node): the legacy
//! spellings (`Dec 7 2026`, `2000-1-1`, a five-digit year `20000-01-01`), a date-time with no offset (V8 reads it as LOCAL time, which depends
//! on the host's zone), an offset without its colon (`+0100`), a lowercase `t` or `z`, and a space for the `T`. The engine writes none of them
//! (it writes `toISOString()` output). A value outside the ECMAScript time range (TimeClip, ±8.64e15 ms) is `None` here, as it is `NaN` in V8.
//!
//! A fraction of ten or more digits with leading zeros also differs: V8 skips the leading zeros, keeps nine significant digits and divides by
//! 10^(length-3), so `…00.0001234567891Z` is …060123 in Node and …060000 here (the first three digits). The instant differs by under a second.
//!
//! Fail-open consequence, in the one caller that compares instants (`exhaustion`'s `not_before` cutoff): a timestamp this rejects reads as
//! absent, so the cutoff is skipped and an exhaustion record that V8 would have dated before the cutoff is reported as current. The transcript
//! reader's `line_timestamp` then omits the turn's timestamp, as it does for a value V8 rejects.

/// Milliseconds since the epoch of an ISO 8601 date (`YYYY`, `YYYY-MM`, `YYYY-MM-DD`, read as UTC) or date-time
/// (`YYYY-MM-DDTHH:mm[:ss[.fff]]` followed by `Z` or `+HH:mm`/`-HH:mm`); years may be `+YYYYYY`/`-YYYYYY`.
pub fn parse_iso_ms(text: &str) -> Option<f64> {
    let bytes = text.as_bytes();
    let mut at = 0;
    let year = match bytes.first()? {
        sign @ (b'+' | b'-') => {
            at = 1;
            let year = digits(bytes, &mut at, 6)?;
            match (*sign, year) {
                (b'-', 0) => return None,
                (b'-', y) => -y,
                (_, y) => y,
            }
        }
        _ => digits(bytes, &mut at, 4)?,
    };
    let (mut month, mut day) = (1, 1);
    if bytes.get(at) == Some(&b'-') {
        at += 1;
        month = digits(bytes, &mut at, 2)?;
        if bytes.get(at) == Some(&b'-') {
            at += 1;
            day = digits(bytes, &mut at, 2)?;
        }
    }
    // V8 takes any day 1..=31 in any month and carries the excess into the next one (`2023-02-29` is 1 March), so no month length is checked.
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    let mut ms = days_from_civil(year, month, day) * 86_400_000;
    if at == bytes.len() {
        return time_clip(ms);
    }
    if bytes[at] != b'T' {
        return None;
    }
    at += 1;
    let hour = digits(bytes, &mut at, 2)?;
    expect(bytes, &mut at, b':')?;
    let minute = digits(bytes, &mut at, 2)?;
    let (mut second, mut millis) = (0, 0);
    if bytes.get(at) == Some(&b':') {
        at += 1;
        second = digits(bytes, &mut at, 2)?;
        if bytes.get(at) == Some(&b'.') {
            at += 1;
            let start = at;
            while bytes.get(at).is_some_and(u8::is_ascii_digit) {
                at += 1;
            }
            if at == start {
                return None;
            }
            millis = bytes[start..at].iter().take(3).chain(std::iter::repeat(&b'0')).take(3).fold(0, |n, d| n * 10 + i64::from(d - b'0'));
        }
    }
    if hour > 24 || minute > 59 || second > 59 || (hour == 24 && (minute, second, millis) != (0, 0, 0)) {
        return None;
    }
    let offset_ms = match bytes.get(at)? {
        b'Z' => {
            at += 1;
            0
        }
        sign @ (b'+' | b'-') => {
            at += 1;
            let hours = digits(bytes, &mut at, 2)?;
            expect(bytes, &mut at, b':')?;
            let minutes = digits(bytes, &mut at, 2)?;
            if hours > 23 || minutes > 59 {
                return None;
            }
            let magnitude = (hours * 60 + minutes) * 60_000;
            if *sign == b'-' {
                -magnitude
            } else {
                magnitude
            }
        }
        _ => return None,
    };
    if at != bytes.len() {
        return None;
    }
    ms += ((hour * 60 + minute) * 60 + second) * 1000 + millis - offset_ms;
    time_clip(ms)
}

/// ECMAScript `TimeClip`: a time value more than 8.64e15 ms from the epoch is `NaN`.
fn time_clip(ms: i64) -> Option<f64> {
    (ms.abs() <= 8_640_000_000_000_000).then_some(ms as f64)
}

/// Exactly `n` ASCII digits at `*at`.
fn digits(bytes: &[u8], at: &mut usize, n: usize) -> Option<i64> {
    let slice = bytes.get(*at..*at + n)?;
    if !slice.iter().all(u8::is_ascii_digit) {
        return None;
    }
    *at += n;
    Some(slice.iter().fold(0, |value, d| value * 10 + i64::from(d - b'0')))
}

fn expect(bytes: &[u8], at: &mut usize, byte: u8) -> Option<()> {
    (bytes.get(*at) == Some(&byte)).then(|| *at += 1)
}

/// The instant `ms` as JavaScript's `Date.prototype.toISOString` writes it (`2026-12-15T09:00:00.000Z`; a year outside 0..=9999 is `±YYYYYY`).
/// The caller keeps `ms` inside the ECMAScript time range, where `toISOString` is defined.
pub fn iso_from_millis(ms: i64) -> String {
    const MS_PER_DAY: i64 = 86_400_000;
    let (year, month, day) = civil_from_days(ms.div_euclid(MS_PER_DAY));
    let in_day = ms.rem_euclid(MS_PER_DAY);
    let (hour, minute, second, milli) = (in_day / 3_600_000, in_day / 60_000 % 60, in_day / 1000 % 60, in_day % 1000);
    let year = match year {
        0..=9999 => format!("{year:04}"),
        negative if negative < 0 => format!("-{:06}", -negative),
        _ => format!("+{year:06}"),
    };
    format!("{year}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{milli:03}Z")
}

/// Days since 1970-01-01 to a proleptic Gregorian date (Howard Hinnant's algorithm).
fn civil_from_days(days: i64) -> (i64, i64, i64) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let day_of_era = z.rem_euclid(146_097);
    let year_of_era = (day_of_era - day_of_era / 1460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let month_index = (5 * day_of_year + 2) / 153;
    let day = day_of_year - (153 * month_index + 2) / 5 + 1;
    let month = if month_index < 10 { month_index + 3 } else { month_index - 9 };
    (year_of_era + era * 400 + i64::from(month <= 2), month, day)
}

/// Days from 1970-01-01 to the given proleptic Gregorian date.
fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let year = if month <= 2 { year - 1 } else { year };
    let era = year.div_euclid(400);
    let year_of_era = year - era * 400;
    let day_of_year = (153 * ((month + 9) % 12) + 2) / 5 + day - 1;
    let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    era * 146_097 + day_of_era - 719_468
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_instant_is_written_as_to_iso_string_writes_it_and_parses_back() {
        for (ms, text) in [
            (0, "1970-01-01T00:00:00.000Z"),
            (-1, "1969-12-31T23:59:59.999Z"),
            (951_782_400_000 + 123, "2000-02-29T00:00:00.123Z"),
            (8_640_000_000_000_000, "+275760-09-13T00:00:00.000Z"),
            (-62_198_755_200_000, "-000001-01-01T00:00:00.000Z"),
        ] {
            assert_eq!(iso_from_millis(ms), text);
            assert_eq!(parse_iso_ms(text), Some(ms as f64), "{text} reads back");
        }
    }

    #[test]
    fn known_instants_parse_to_their_epoch_milliseconds() {
        for (text, ms) in [
            ("1970-01-01T00:00:00Z", 0.0),
            ("2000-01-01T00:00:00Z", 946_684_800_000.0),
            ("2024-02-29T12:00:00Z", 1_709_208_000_000.0),
            ("2000-01-01T01:00:00+01:00", 946_684_800_000.0),
            ("1999-12-31T19:00:00-05:00", 946_684_800_000.0),
            ("2000-01-01T00:00Z", 946_684_800_000.0),
            ("2000-01-01T00:00:00.123Z", 946_684_800_123.0),
            ("2000-01-01T00:00:00.5Z", 946_684_800_500.0),
            ("2000-01-01T00:00:00.123987Z", 946_684_800_123.0),
            ("1999-12-31T24:00:00Z", 946_684_800_000.0),
            ("2000-01-01", 946_684_800_000.0),
            ("2000-01", 946_684_800_000.0),
            ("2000", 946_684_800_000.0),
            ("+002000-01-01T00:00:00Z", 946_684_800_000.0),
            ("1969-12-31T23:59:59.999Z", -1.0),
            ("2023-02-29", 1_677_628_800_000.0),
            ("2000-02-31", 951_955_200_000.0),
            ("2000-04-31", 957_139_200_000.0),
            ("2000-03-01", 951_868_800_000.0),
            ("2000-12-31T23:59:59Z", 978_307_199_000.0),
            ("2024-07-04T12:00:00Z", 1_720_094_400_000.0),
            ("1900-03-01", -2_203_891_200_000.0),
        ] {
            assert_eq!(parse_iso_ms(text), Some(ms), "{text}");
        }
    }

    #[test]
    fn a_form_v8_reads_but_this_does_not_is_none_a_named_gap() {
        for v8_reads in [
            "Dec 7 2026",
            "2000-1-1",
            "20000-01-01",
            "2000-01-01T00:00:00",
            "2000-01-01T00:00",
            "2000-01-01T00:00:00+0100",
            "2000-01-01t00:00:00z",
            "2000-01-01 00:00:00Z",
        ] {
            assert_eq!(parse_iso_ms(v8_reads), None, "{v8_reads:?}");
        }
    }

    #[test]
    fn a_time_past_the_ecmascript_range_is_none_and_the_range_ends_are_kept() {
        assert_eq!(parse_iso_ms("+275760-09-13T00:00:00Z"), Some(8_640_000_000_000_000.0));
        assert_eq!(parse_iso_ms("+275760-09-13T00:00:00.001Z"), None);
        assert_eq!(parse_iso_ms("+275760-09-14"), None);
        assert_eq!(parse_iso_ms("-271821-04-20T00:00:00Z"), Some(-8_640_000_000_000_000.0));
        assert_eq!(parse_iso_ms("-271821-04-19T23:59:59.999Z"), None);
        assert_eq!(parse_iso_ms("+999999-12-31T23:59:59Z"), None);
        assert_eq!(parse_iso_ms("+275760-09-13T00:00:00+01:00"), Some(8_639_999_996_400_000.0));
        assert_eq!(parse_iso_ms("+275760-09-13T00:00:00-01:00"), None, "the offset is applied before the range is checked");
    }

    #[test]
    fn a_string_both_v8_and_this_reject_is_none() {
        for bad in [
            "",
            "2000-13-01",
            "2000-00-10",
            "2000-02-32",
            "2000-01-00",
            "2000-01-01T25:00:00Z",
            "2000-01-01T24:00:01Z",
            "2000-01-01T00:60:00Z",
            "2000-01-01T00:00:60Z",
            "2000-01-01T00:00:00+24:00",
            "2000-01-01T00:00:00.Z",
            "2000-01-01T00:00:00Zx",
            "2000-01-01x",
            "-000000-01-01T00:00:00Z",
        ] {
            assert_eq!(parse_iso_ms(bad), None, "{bad:?}");
        }
    }
}
