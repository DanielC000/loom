//! ISO-8601 UTC timestamps in the exact shape JavaScript's `Date.toISOString` writes, so stored times sort and compare
//! as strings the way the TS rows do.

use std::time::{SystemTime, UNIX_EPOCH};

const MS_PER_DAY: i64 = 86_400_000;

pub fn iso_now() -> String {
    let ms = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| i64::try_from(d.as_millis()).unwrap_or(i64::MAX));
    iso_from_millis(ms)
}

pub use loom_contract::iso_date::iso_from_millis;

/// The instant a `toISOString`-shaped string names. Any other text is `None`, where JavaScript's `Date.parse` would also
/// read some other formats; every time stored here is `iso_now` output. Only a four-digit year is read: the `+YYYYYY`/`-YYYYYY` years that
/// `iso_from_millis` writes outside 0..=9999 are `None` here (`loom_contract::iso_date::parse_iso_ms` reads those).
pub fn millis_from_iso(text: &str) -> Option<i64> {
    let field = |from: usize, to: usize| text.get(from..to)?.parse::<i64>().ok();
    let (year, month, day) = (field(0, 4)?, field(5, 7)?, field(8, 10)?);
    let in_day = field(11, 13)? * 3_600_000 + field(14, 16)? * 60_000 + field(17, 19)? * 1000 + field(20, 23)?;
    let shifted_year = year - i64::from(month <= 2);
    let era = shifted_year.div_euclid(400);
    let year_of_era = shifted_year - era * 400;
    let day_of_year = (153 * (month + if month > 2 { -3 } else { 9 }) + 2) / 5 + day - 1;
    let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    let ms = (era * 146_097 + day_of_era - 719_468) * MS_PER_DAY + in_day;
    (iso_from_millis(ms) == text).then_some(ms)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn known_instants_match_javascript() {
        assert_eq!(iso_from_millis(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(iso_from_millis(1_000_000_000_000), "2001-09-09T01:46:40.000Z");
        assert_eq!(iso_from_millis(951_782_400_000 + 123), "2000-02-29T00:00:00.123Z");
        assert_eq!(iso_from_millis(-1), "1969-12-31T23:59:59.999Z");
    }

    #[test]
    fn an_iso_string_reads_back_to_its_instant_and_anything_else_reads_as_none() {
        for ms in [0, -1, 1_000_000_000_000, 951_782_400_000 + 123] {
            assert_eq!(millis_from_iso(&iso_from_millis(ms)), Some(ms));
        }
        for text in ["", "garbage", "2026-01-01", "2026-13-01T00:00:00.000Z", "2026-02-30T00:00:00.000Z", "2026-01-01T00:00:00Z"] {
            assert_eq!(millis_from_iso(text), None, "{text}");
        }
    }

    #[test]
    fn now_has_the_shape_of_a_javascript_iso_string() {
        let now = iso_now();
        assert_eq!(now.len(), 24);
        assert!(now.starts_with("20") && now.ends_with('Z'));
    }
}
