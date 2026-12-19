//! The next fire of a cron expression, found the way cron-parser 5.5.0's `CronExpression.#findSchedule` finds it. That walk is a state machine over
//! luxon dates: `dstStart`/`dstEnd` mark an hour the walk stepped into across a DST change, and the hour match reads them back. They (and the
//! cached DST-day check) live on the walker, so a chain of fires carries them from one fire to the next exactly as one iterator does.

use crate::cron_fields::{self, CronError, Fields, Value};
use crate::cron_zone::{days_in_month, iso_string, Instant, Local, LocalZone, HOUR_MS, MAX_DATE_MS, MINUTE_MS, SECOND_MS};

/// cron-parser's `LOOP_LIMIT`. Its guard (`while (++stepCount < LOOP_LIMIT)`, then `stepCount > LOOP_LIMIT`) never throws: a walk that finds nothing in
/// 9999 steps returns the date it stopped on, so an expression that cannot fire is accepted and answers with some date.
const LOOP_LIMIT: u32 = 10_000;

#[derive(Clone, Copy)]
struct CronDate {
    at: Instant,
    dst_start: Option<i64>,
    dst_end: Option<i64>,
}

#[derive(Clone, Copy)]
enum Step {
    Month,
    Day,
    Hour,
    Minute,
    Second,
}

struct Walker<'a, Z: LocalZone> {
    fields: &'a Fields,
    zone: &'a Z,
    current: CronDate,
    /// `#dstTransitionDayKey` and `#isDstTransitionDay`
    dst_day: Option<((i64, i64, i64), bool)>,
}

fn last_day_of_month(c: &Local) -> i64 {
    days_in_month(c.year, c.month)
}

impl<'a, Z: LocalZone> Walker<'a, Z> {
    fn new(fields: &'a Fields, zone: &'a Z, from_ms: i64) -> Self {
        Self { fields, zone, current: CronDate { at: Instant::new(from_ms, zone), dst_start: None, dst_end: None }, dst_day: None }
    }

    fn step(&self, date: &mut CronDate, unit: Step) {
        let zone = self.zone;
        date.at = match unit {
            Step::Month => date.at.plus_calendar(zone, 1, 0).start_of_month(zone),
            Step::Day => date.at.plus_calendar(zone, 0, 1).start_of_day(zone),
            Step::Hour => date.at.plus_ms(zone, HOUR_MS).start_of_hour(zone),
            Step::Minute => date.at.plus_ms(zone, MINUTE_MS).start_of_minute(zone),
            Step::Second => date.at.plus_ms(zone, SECOND_MS),
        };
    }

    /// `applyDateOperation(Add, unit, hoursLength)`: a time step also records a DST hop, unless the hour field names every hour.
    fn apply(&self, date: &mut CronDate, unit: Step) {
        if matches!(unit, Step::Month | Step::Day) {
            self.step(date, unit);
            return;
        }
        let before = date.at.local(self.zone).hour;
        self.step(date, unit);
        let after = date.at.local(self.zone);
        let every_hour = self.fields.hour.values.len() == 24;
        if after.hour - before == 2 {
            if !every_hour {
                date.dst_start = Some(after.hour);
            }
        } else if after.hour == before && after.minute == 0 && after.second == 0 && !every_hour {
            date.dst_end = Some(after.hour);
        }
    }

    fn day_matches(&self, c: &Local) -> Result<bool, CronError> {
        let Fields { day_of_month: dom, day_of_week: dow, .. } = self.fields;
        let matched_dom = dom.has(c.day) || (dom.has_last && c.day == last_day_of_month(c));
        let matched_dow = dow.has(c.weekday) || (dow.has_last && last_weekday_matches(&dow.values, c)?);
        let (restricted_dom, restricted_dow) = (!dom.wildcard, !dow.wildcard);
        Ok((restricted_dom && restricted_dow && (matched_dom || matched_dow))
            || (matched_dom && !restricted_dow)
            || (dom.wildcard && restricted_dow && matched_dow))
    }

    /// `#checkDstTransition`, cached per calendar day.
    fn is_dst_transition_day(&mut self, date: &CronDate) -> bool {
        let c = date.at.local(self.zone);
        let key = (c.year, c.month, c.day);
        if let Some((cached, answer)) = self.dst_day {
            if cached == key {
                return answer;
            }
        }
        let start = date.at.start_of_day(self.zone);
        let end = date.at.plus_calendar(self.zone, 0, 1).start_of_day(self.zone).plus_ms(self.zone, -1);
        let answer = start.offset(self.zone) != end.offset(self.zone);
        self.dst_day = Some((key, answer));
        answer
    }

    /// `#matchHour`: true when the date's hour fires; otherwise the date has been moved toward the next candidate.
    fn match_hour(&mut self, date: &mut CronDate) -> bool {
        let hours = &self.fields.hour;
        let hour = date.at.local(self.zone).hour;
        if date.dst_start == Some(hour) {
            if hours.has(hour - 1) {
                return true;
            }
            self.step(date, Step::Hour);
            return false;
        }
        if date.dst_end == Some(hour) {
            date.dst_end = None;
            self.apply(date, Step::Hour);
            return false;
        }
        if hours.has(hour) {
            return true;
        }
        date.dst_start = None;
        let Some(next) = hours.after(hour) else {
            self.apply(date, Step::Day);
            return false;
        };
        if self.is_dst_transition_day(date) {
            for _ in 0..next - hour {
                self.apply(date, Step::Hour);
            }
        } else {
            date.at = date.at.set(self.zone, |c| c.hour = next);
        }
        let (minute, second) = (self.fields.minute.first(), self.fields.second.first());
        date.at = date.at.set(self.zone, |c| c.minute = minute).set(self.zone, |c| c.second = second);
        false
    }

    fn move_to_next_minute(&self, date: &mut CronDate) {
        let (minutes, seconds) = (&self.fields.minute, &self.fields.second);
        let minute = date.at.local(self.zone).minute;
        if let Some(next) = minutes.after(minute) {
            date.at = date.at.set(self.zone, |c| c.minute = next).set(self.zone, |c| c.second = seconds.first());
            return;
        }
        self.apply(date, Step::Hour);
        date.at = date.at.set(self.zone, |c| c.minute = minutes.first()).set(self.zone, |c| c.second = seconds.first());
    }

    fn move_to_next_second(&self, date: &mut CronDate) {
        let seconds = &self.fields.second;
        let second = date.at.local(self.zone).second;
        if let Some(next) = seconds.after(second) {
            date.at = date.at.set(self.zone, |c| c.second = next);
            return;
        }
        self.apply(date, Step::Minute);
        date.at = date.at.set(self.zone, |c| c.second = seconds.first());
    }

    /// `#findSchedule()`: the next fire strictly after the walker's current date.
    fn next(&mut self) -> Result<CronDate, CronError> {
        let mut date = self.current;
        let start = date.at.0;
        let mut steps = 0;
        loop {
            steps += 1;
            if steps >= LOOP_LIMIT {
                break;
            }
            if !date.at.is_valid() {
                return Err(CronError::new("Invalid time value"));
            }
            let c = date.at.local(self.zone);
            if !self.day_matches(&c)? {
                self.apply(&mut date, Step::Day);
                continue;
            }
            let nth = self.fields.nth;
            if !(nth <= 0.0 || (c.day as f64 / 7.0).ceil() == nth) {
                self.apply(&mut date, Step::Day);
                continue;
            }
            if !self.fields.month.has(c.month) {
                self.apply(&mut date, Step::Month);
                continue;
            }
            if !self.match_hour(&mut date) {
                continue;
            }
            let c = date.at.local(self.zone);
            if !self.fields.minute.has(c.minute) {
                self.move_to_next_minute(&mut date);
                continue;
            }
            if !self.fields.second.has(c.second) {
                self.move_to_next_second(&mut date);
                continue;
            }
            if date.at.0 == start {
                self.apply(&mut date, Step::Second);
                continue;
            }
            break;
        }
        if date.at.local(self.zone).millisecond != 0 {
            date.at = date.at.set(self.zone, |c| c.millisecond = 0);
        }
        if !date.at.is_valid() {
            return Err(CronError::new("Invalid time value"));
        }
        self.current = date;
        Ok(date)
    }
}

/// `CronExpression.#isLastWeekdayOfMonthMatch`: every value counts by its FIRST character (so 15 reads as 1), and a bare `L` has no digit to read.
fn last_weekday_matches(values: &[Value], c: &Local) -> Result<bool, CronError> {
    let in_last_week = c.day > last_day_of_month(c) - 7;
    for value in values {
        let first = match value {
            Value::Num(n) => crate::number::js_number_text(*n).chars().next(),
            Value::Last(text) => text.chars().next(),
        };
        let Some(digit) = first.and_then(|ch| ch.to_digit(10)) else {
            return Err(CronError::new("Invalid last weekday of the month expression"));
        };
        if c.weekday == i64::from(digit) % 7 && in_last_week {
            return Ok(true);
        }
    }
    Ok(false)
}

/// Whether cron-parser accepts `cron` at parse time (the throws that precede any date walk).
pub fn validate_cron(cron: &str) -> Result<(), CronError> {
    cron_fields::parse(cron).map(|_| ())
}

fn walk_all(cron: &str, from_ms: i64, count: usize, zone: &impl LocalZone) -> Result<Vec<String>, CronError> {
    let fields = cron_fields::parse(cron)?;
    if !(-MAX_DATE_MS..=MAX_DATE_MS).contains(&from_ms) {
        return Err(CronError::new("CronDate: unhandled timestamp"));
    }
    let mut walker = Walker::new(&fields, zone, from_ms);
    if !walker.current.at.is_valid() {
        return Err(CronError::new("CronDate: unhandled timestamp"));
    }
    // a caller's count is not a size to reserve: the walk errors or runs as long as it is asked to
    let mut out = Vec::with_capacity(count.min(16));
    for _ in 0..count {
        let ts = walker.next()?.at.0;
        // luxon accepts a local reading in range whose instant is not, and `toISOString` then throws
        if ts.abs() > MAX_DATE_MS {
            return Err(CronError::new("Invalid time value"));
        }
        out.push(iso_string(ts));
    }
    Ok(out)
}

/// TS `nextFireAt`: the first fire STRICTLY AFTER `from_ms`, as the ISO string `Date.toISOString` gives, in the zone's local time. An invalid
/// expression is an error (a schedule write turns it into a 400), including an `H` slot, which cron-parser accepts but this port refuses.
pub fn next_fire_at(cron: &str, from_ms: i64, zone: &impl LocalZone) -> Result<String, CronError> {
    walk_all(cron, from_ms, 1, zone)?.pop().ok_or_else(|| CronError::new("no fire"))
}

/// TS `nextFireTimes`: `count` fires in a row from ONE walker, so the DST marks and the advanced date carry from each fire to the next.
pub fn next_fire_times(cron: &str, from_ms: i64, count: usize, zone: &impl LocalZone) -> Result<Vec<String>, CronError> {
    walk_all(cron, from_ms, count, zone)
}
