//! Local-time arithmetic as luxon 3.7 does it (`datetime.js`: `fixOffset`, `adjustTime`, `set`, `startOf`), over an injected zone. cron-parser's DST
//! behaviour is whatever luxon's calendar math does at a gap or an overlap, so the same steps are repeated here rather than a cleaner rule.

use chrono::{DateTime, Local as HostLocal, Offset, TimeZone, Utc};

pub(crate) const SECOND_MS: i64 = 1000;
pub(crate) const MINUTE_MS: i64 = 60_000;
pub(crate) const HOUR_MS: i64 = 3_600_000;
const DAY_MS: i64 = 86_400_000;

/// The one primitive luxon asks of a zone: the UTC offset, in minutes, at an instant.
pub trait LocalZone {
    fn offset_minutes(&self, utc_ms: i64) -> i32;
}

/// The host's zone: `TZ` and the system database on Linux, the system time-zone settings on Windows.
#[derive(Debug, Clone, Copy, Default)]
pub struct OsLocalZone;

impl LocalZone for OsLocalZone {
    fn offset_minutes(&self, utc_ms: i64) -> i32 {
        // chrono spans about 262,000 years each way and a JS `Date` about 275,000: an instant beyond chrono's range takes the offset at its edge, so the
        // Date-range check still sees the zone's far-past or far-future offset instead of 0
        let edge = DateTime::<Utc>::MAX_UTC.timestamp_millis().min(-DateTime::<Utc>::MIN_UTC.timestamp_millis()) - DAY_MS;
        HostLocal.timestamp_millis_opt(utc_ms.clamp(-edge, edge)).single().map_or(0, |t| t.offset().fix().local_minus_utc() / 60)
    }
}

/// A zone pinned to a table: `initial` before the first transition, then each `(utc_ms, offset_minutes)` from its instant on.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct FixedOffsetTable {
    initial: i32,
    transitions: Vec<(i64, i32)>,
}

impl FixedOffsetTable {
    pub fn new(initial: i32, mut transitions: Vec<(i64, i32)>) -> Self {
        transitions.sort_by_key(|(at, _)| *at);
        Self { initial, transitions }
    }
}

impl LocalZone for FixedOffsetTable {
    fn offset_minutes(&self, utc_ms: i64) -> i32 {
        let after = self.transitions.partition_point(|(at, _)| *at <= utc_ms);
        after.checked_sub(1).map_or(self.initial, |i| self.transitions[i].1)
    }
}

/// A calendar reading of an instant in a zone.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Local {
    pub(crate) year: i64,
    pub(crate) month: i64,
    pub(crate) day: i64,
    pub(crate) hour: i64,
    pub(crate) minute: i64,
    pub(crate) second: i64,
    pub(crate) millisecond: i64,
    /// 0 is Sunday.
    pub(crate) weekday: i64,
}

fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = (month + 9) % 12;
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

fn civil_from_days(days: i64) -> (i64, i64, i64) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    (yoe + era * 400 + i64::from(month <= 2), month, day)
}

pub(crate) fn is_leap_year(year: i64) -> bool {
    year % 4 == 0 && (year % 100 != 0 || year % 400 == 0)
}

/// `daysInMonth(year, month)` for a month that may lie outside 1 to 12.
pub(crate) fn days_in_month(year: i64, month: i64) -> i64 {
    let mod_month = (month - 1).rem_euclid(12) + 1;
    let mod_year = year + (month - mod_month) / 12;
    match mod_month {
        2 if is_leap_year(mod_year) => 29,
        2 => 28,
        4 | 6 | 9 | 11 => 30,
        _ => 31,
    }
}

impl Local {
    /// `objToLocalTS`: the fields read as if the zone were UTC; a month, day or time field out of range carries over, as `Date.UTC` does.
    fn local_ts(&self) -> i64 {
        let year = self.year + (self.month - 1).div_euclid(12);
        let month = (self.month - 1).rem_euclid(12) + 1;
        let days = days_from_civil(year, month, 1) + self.day - 1;
        days * DAY_MS + self.hour * HOUR_MS + self.minute * MINUTE_MS + self.second * SECOND_MS + self.millisecond
    }
}

/// `tsToObj`: the calendar reading of `ts` at `offset` minutes.
fn to_local(ts: i64, offset: i32) -> Local {
    let shifted = ts + i64::from(offset) * MINUTE_MS;
    let days = shifted.div_euclid(DAY_MS);
    let in_day = shifted.rem_euclid(DAY_MS);
    let (year, month, day) = civil_from_days(days);
    Local {
        year,
        month,
        day,
        hour: in_day / HOUR_MS,
        minute: in_day / MINUTE_MS % 60,
        second: in_day / SECOND_MS % 60,
        millisecond: in_day % 1000,
        weekday: (days + 4).rem_euclid(7),
    }
}

/// luxon `fixOffset`: the instant whose local reading is `local_ts`, with `offset` as the guess that picks a side of an overlap and the later offset
/// taken across a gap.
fn fix_offset(local_ts: i64, offset: i32, zone: &impl LocalZone) -> i64 {
    let mut guess = local_ts - i64::from(offset) * MINUTE_MS;
    let o2 = zone.offset_minutes(guess);
    if o2 == offset {
        return guess;
    }
    guess -= i64::from(o2 - offset) * MINUTE_MS;
    let o3 = zone.offset_minutes(guess);
    if o2 == o3 {
        return guess;
    }
    local_ts - i64::from(o2.min(o3)) * MINUTE_MS
}

/// The instant of a luxon `DateTime`. Its offset is always the zone's offset at that instant, so the instant is the whole state. A `DateTime` whose
/// LOCAL reading (instant plus offset) leaves the range of a JS `Date` is invalid in luxon (`datetime.js` constructor, `tsToObj`), and every later step
/// on it stays invalid; `INVALID` stands for that.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Instant(pub(crate) i64);

const INVALID: i64 = i64::MAX;

impl Instant {
    pub(crate) fn new(ts: i64, zone: &impl LocalZone) -> Self {
        let local = ts.saturating_add(i64::from(zone.offset_minutes(ts)) * MINUTE_MS);
        Self(if local.abs() > MAX_DATE_MS { INVALID } else { ts })
    }

    pub(crate) fn is_valid(self) -> bool {
        self.0 != INVALID
    }

    pub(crate) fn local(self, zone: &impl LocalZone) -> Local {
        if !self.is_valid() {
            return to_local(0, 0);
        }
        to_local(self.0, zone.offset_minutes(self.0))
    }

    pub(crate) fn offset(self, zone: &impl LocalZone) -> i32 {
        if self.is_valid() {
            zone.offset_minutes(self.0)
        } else {
            0
        }
    }

    /// `set({...})`: change fields of the local reading and re-resolve it.
    pub(crate) fn set(self, zone: &impl LocalZone, change: impl FnOnce(&mut Local)) -> Self {
        if !self.is_valid() {
            return self;
        }
        let offset = zone.offset_minutes(self.0);
        let mut fields = to_local(self.0, offset);
        change(&mut fields);
        Self::new(fix_offset(fields.local_ts(), offset, zone), zone)
    }

    /// `plus({ months, days })`: calendar steps, the day clamped to the target month first.
    pub(crate) fn plus_calendar(self, zone: &impl LocalZone, months: i64, days: i64) -> Self {
        if !self.is_valid() {
            return self;
        }
        let offset = zone.offset_minutes(self.0);
        let mut fields = to_local(self.0, offset);
        fields.month += months;
        fields.day = fields.day.min(days_in_month(fields.year, fields.month)) + days;
        Self::new(fix_offset(fields.local_ts(), offset, zone), zone)
    }

    /// `plus({ hours|minutes|seconds })`: an exact number of milliseconds.
    pub(crate) fn plus_ms(self, zone: &impl LocalZone, ms: i64) -> Self {
        if self.is_valid() {
            Self::new(self.0 + ms, zone)
        } else {
            self
        }
    }

    pub(crate) fn start_of_hour(self, zone: &impl LocalZone) -> Self {
        self.set(zone, |c| {
            c.minute = 0;
            c.second = 0;
            c.millisecond = 0;
        })
    }

    pub(crate) fn start_of_minute(self, zone: &impl LocalZone) -> Self {
        self.set(zone, |c| {
            c.second = 0;
            c.millisecond = 0;
        })
    }

    pub(crate) fn start_of_day(self, zone: &impl LocalZone) -> Self {
        self.set(zone, |c| {
            c.hour = 0;
            c.minute = 0;
            c.second = 0;
            c.millisecond = 0;
        })
    }

    pub(crate) fn start_of_month(self, zone: &impl LocalZone) -> Self {
        self.set(zone, |c| {
            c.day = 1;
            c.hour = 0;
            c.minute = 0;
            c.second = 0;
            c.millisecond = 0;
        })
    }
}

/// `Date.prototype.toISOString` for an instant: four digits for years 0 to 9999, a signed six-digit year outside it.
pub(crate) fn iso_string(ts: i64) -> String {
    let fields = to_local(ts, 0);
    let year = if (0..=9999).contains(&fields.year) {
        format!("{:04}", fields.year)
    } else {
        format!("{}{:06}", if fields.year < 0 { '-' } else { '+' }, fields.year.abs())
    };
    format!(
        "{year}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        fields.month, fields.day, fields.hour, fields.minute, fields.second, fields.millisecond
    )
}

/// The ms range of a JS `Date`.
pub(crate) const MAX_DATE_MS: i64 = 8_640_000_000_000_000;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn civil_days_round_trip_and_weekday_of_the_epoch_is_thursday() {
        for days in [-800_000, -1, 0, 1, 11_016, 19_000, 2_000_000] {
            let (y, m, d) = civil_from_days(days);
            assert_eq!(days_from_civil(y, m, d), days);
        }
        assert_eq!(to_local(0, 0).weekday, 4);
    }

    #[test]
    fn iso_strings_follow_date_to_iso_string() {
        assert_eq!(iso_string(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(iso_string(-1), "1969-12-31T23:59:59.999Z");
        assert_eq!(iso_string(MAX_DATE_MS), "+275760-09-13T00:00:00.000Z");
        assert_eq!(iso_string(-MAX_DATE_MS), "-271821-04-20T00:00:00.000Z");
    }
}
