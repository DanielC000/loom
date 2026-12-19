//! A 5-field cron read back into a human summary. TS: `describeCron` (packages/shared/src/cron.ts).
//!
//! It recognises exactly the shapes the schedule builder writes; anything else comes back as the trimmed expression, so a hand-written cron reads
//! as itself and never as a wrong guess. A numeric field is a JavaScript number, as in TS: above 2^53 it rounds and prints like `Number()` and
//! `String()` do.
//!
//! It also holds the next fire of a cron expression ([`next_fire_at`], [`next_fire_times`], [`validate_cron`]): TS `nextFireAt`/`nextFireTimes` on
//! cron-parser 5.5.0 and luxon 3.7, in the zone a [`LocalZone`] names ([`OsLocalZone`] in production, a [`FixedOffsetTable`] to pin one). It matches
//! that library's DST handling, its `L`/`#`/day-of-month-or-weekday rules and its error boundary, with one deliberate difference: an `H` slot is refused.

use crate::number::{is_js_space, js_number_text, js_trim, parse_js_number};

pub use crate::cron_fields::CronError;
pub use crate::cron_next::{next_fire_at, next_fire_times, validate_cron};
pub use crate::cron_zone::{FixedOffsetTable, LocalZone, OsLocalZone};

const DAY_NAMES: [&str; 7] = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

fn is_digits(field: &str) -> bool {
    !field.is_empty() && field.bytes().all(|b| b.is_ascii_digit())
}

fn num(field: &str) -> Option<f64> {
    is_digits(field).then(|| parse_js_number(field))
}

/// `String(n).padStart(2, "0")`.
fn two(n: f64) -> String {
    format!("{:0>2}", js_number_text(n))
}

fn time_of_day(hour: f64, minute: f64) -> String {
    let period = if hour < 12.0 { "AM" } else { "PM" };
    let h12 = if hour % 12.0 == 0.0 { 12.0 } else { hour % 12.0 };
    format!("{}:{} {period}", js_number_text(h12), two(minute))
}

fn ordinal(n: f64) -> String {
    let suffix = if (11.0..=13.0).contains(&(n % 100.0)) {
        "th"
    } else if n % 10.0 == 1.0 {
        "st"
    } else if n % 10.0 == 2.0 {
        "nd"
    } else if n % 10.0 == 3.0 {
        "rd"
    } else {
        "th"
    };
    format!("{}{suffix}", js_number_text(n))
}

/// `0,3,5` style weekday list, each a single digit 0 to 6.
fn weekdays(field: &str) -> Option<Vec<usize>> {
    let mut days = Vec::new();
    for part in field.split(',') {
        match part.as_bytes() {
            [d @ b'0'..=b'6'] => days.push(usize::from(d - b'0')),
            _ => return None,
        }
    }
    days.sort_unstable();
    days.dedup();
    Some(days)
}

pub fn describe_cron(cron: &str) -> String {
    let trimmed = js_trim(cron);
    let parts: Vec<&str> = trimmed.split(is_js_space).filter(|p| !p.is_empty()).collect();
    let [min, hour, dom, mon, dow] = parts.as_slice() else { return trimmed.to_owned() };
    let (min, hour, dom, mon, dow) = (*min, *hour, *dom, *mon, *dow);

    if let (Some(m), "*", "*", "*") = (num(min), dom, mon, dow) {
        if hour == "*" {
            return format!("Every hour at :{}", two(m));
        }
        if let Some(n) = hour.strip_prefix("*/").filter(|n| is_digits(n)) {
            return format!("Every {n} hours at :{}", two(m));
        }
        if let Some(h) = num(hour) {
            return format!("Every day at {}", time_of_day(h, m));
        }
    }

    if let (Some(m), Some(h), "*", "*") = (num(min), num(hour), dom, mon) {
        let at = time_of_day(h, m);
        if dow == "1-5" {
            return format!("Every weekday at {at}");
        }
        if let Some(days) = weekdays(dow) {
            if days.len() == 7 {
                return format!("Every day at {at}");
            }
            let names: Vec<&str> = days.iter().map(|d| DAY_NAMES[*d]).collect();
            return format!("Every {} at {at}", names.join(", "));
        }
    }

    if let (Some(m), Some(h), Some(d), "*", "*") = (num(min), num(hour), num(dom), mon, dow) {
        return format!("Monthly on the {} at {}", ordinal(d), time_of_day(h, m));
    }

    trimmed.to_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_builder_shapes_read_back_as_their_summary() {
        for (cron, text) in [
            ("0 * * * *", "Every hour at :00"),
            ("5 */3 * * *", "Every 3 hours at :05"),
            ("0 9 * * *", "Every day at 9:00 AM"),
            ("30 0 * * *", "Every day at 12:30 AM"),
            ("0 12 * * *", "Every day at 12:00 PM"),
            ("0 17 * * 1-5", "Every weekday at 5:00 PM"),
            ("0 9 * * 5,1,1", "Every Mon, Fri at 9:00 AM"),
            ("0 9 * * 0,1,2,3,4,5,6", "Every day at 9:00 AM"),
            ("15 8 1 * *", "Monthly on the 1st at 8:15 AM"),
            ("0 8 22 * *", "Monthly on the 22nd at 8:00 AM"),
            ("0 8 13 * *", "Monthly on the 13th at 8:00 AM"),
            ("0 8 23 * *", "Monthly on the 23rd at 8:00 AM"),
            ("0 8 11 * *", "Monthly on the 11th at 8:00 AM"),
        ] {
            assert_eq!(describe_cron(cron), text, "{cron}");
        }
    }

    #[test]
    fn anything_else_reads_as_the_trimmed_expression() {
        for (cron, text) in [
            ("  */5 * * * *  ", "*/5 * * * *"),
            ("0 9 * 6 *", "0 9 * 6 *"),
            ("0 9 * * MON", "0 9 * * MON"),
            ("0 9 * *", "0 9 * *"),
            ("", ""),
            ("0 9 * * 7", "0 9 * * 7"),
            ("0 9 * * 1,", "0 9 * * 1,"),
        ] {
            assert_eq!(describe_cron(cron), text, "{cron:?}");
        }
    }

    /// Expected strings computed in Node with the TS `describeCron` bodies (`Number()`, `String()`, `%`).
    #[test]
    fn numeric_fields_above_2_pow_53_round_and_print_like_javascript_numbers() {
        for (cron, text) in [
            ("9007199254740993 * * * *", "Every hour at :9007199254740992"),
            ("99999999999999999999 * * * *", "Every hour at :100000000000000000000"),
            ("0 */99999999999999999999 * * *", "Every 99999999999999999999 hours at :00"),
            ("5 9007199254740993 * * *", "Every day at 8:05 PM"),
            ("1e21 0 * * *", "1e21 0 * * *"),
            ("0 9 9007199254740993 * *", "Monthly on the 9007199254740992nd at 9:00 AM"),
            ("100000000000000000000 9 * * *", "Every day at 9:100000000000000000000 AM"),
        ] {
            assert_eq!(describe_cron(cron), text, "{cron}");
        }
    }

    #[test]
    fn fields_split_on_any_run_of_ecmascript_whitespace() {
        assert_eq!(describe_cron("0\t9 \u{a0} * * *"), "Every day at 9:00 AM");
    }
}
