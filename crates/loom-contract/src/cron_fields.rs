//! A cron expression parsed the way cron-parser 5.5.0 parses it (`CronExpressionParser.js`, `fields/*.js`, `CronFieldCollection.js`), quirks
//! included: the error boundary is what a schedule write is judged on, so every rule below mirrors a throw (or a silent accept) of that source.

use std::fmt;

use crate::number::{is_js_space, js_number_text, js_trim, parse_js_number};

/// An expression cron-parser throws on, or one this port refuses on purpose (`H`). Only whether it is an error is contract; the text is for logs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CronError(String);

impl CronError {
    pub(crate) fn new(message: impl Into<String>) -> Self {
        Self(message.into())
    }
}

impl fmt::Display for CronError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for CronError {}

type Parsed<T> = Result<T, CronError>;

fn fail<T>(message: impl Into<String>) -> Parsed<T> {
    Err(CronError::new(message))
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Unit {
    Second,
    Minute,
    Hour,
    DayOfMonth,
    Month,
    DayOfWeek,
}

impl Unit {
    fn range(self) -> (f64, f64) {
        match self {
            Unit::Second | Unit::Minute => (0.0, 59.0),
            Unit::Hour => (0.0, 23.0),
            Unit::DayOfMonth => (1.0, 31.0),
            Unit::Month => (1.0, 12.0),
            Unit::DayOfWeek => (0.0, 7.0),
        }
    }

    /// The fields whose `chars` list holds `L`.
    fn takes_last(self) -> bool {
        matches!(self, Unit::DayOfMonth | Unit::DayOfWeek)
    }
}

/// A parsed field value: a number, or an `L` spelling (`L`, `5L`) kept as the string cron-parser keeps.
#[derive(Debug, Clone, PartialEq)]
pub(crate) enum Value {
    Num(f64),
    Last(String),
}

#[derive(Debug, Clone)]
pub(crate) struct Field {
    pub(crate) values: Vec<Value>,
    pub(crate) wildcard: bool,
    pub(crate) has_last: bool,
}

impl Field {
    pub(crate) fn has(&self, n: i64) -> bool {
        self.values.iter().any(|v| matches!(v, Value::Num(x) if *x == n as f64))
    }

    /// `findNearestValue(current, false)`: the first value above `current`.
    pub(crate) fn after(&self, current: i64) -> Option<i64> {
        self.values.iter().find_map(|v| match v {
            Value::Num(x) if *x > current as f64 => Some(*x as i64),
            _ => None,
        })
    }

    /// `values[0]`, the smallest value of a time field (those hold numbers only).
    pub(crate) fn first(&self) -> i64 {
        match self.values.first() {
            Some(Value::Num(x)) => *x as i64,
            _ => 0,
        }
    }
}

#[derive(Debug, Clone)]
pub(crate) struct Fields {
    pub(crate) second: Field,
    pub(crate) minute: Field,
    pub(crate) hour: Field,
    pub(crate) day_of_month: Field,
    pub(crate) month: Field,
    pub(crate) day_of_week: Field,
    /// The `#n` of a day-of-week field; 0 when there is none.
    pub(crate) nth: f64,
}

/// The table cron-parser checks an explicit day against (`DAYS_IN_MONTH`, `CronFieldCollection.js:111`): February is 29 whatever the year, so this is
/// NOT `cron_zone::days_in_month` (which knows leap years); `0 0 29 2 *` must parse.
const DAYS_IN_MONTH: [i64; 12] = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

const MONTH_ALIASES: [&str; 12] = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const WEEKDAY_ALIASES: [&str; 7] = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

const PREDEFINED: [(&str, &str); 10] = [
    ("@yearly", "0 0 0 1 1 *"),
    ("@annually", "0 0 0 1 1 *"),
    ("@monthly", "0 0 0 1 * *"),
    ("@weekly", "0 0 0 * * 0"),
    ("@daily", "0 0 0 * * *"),
    ("@hourly", "0 0 * * * *"),
    ("@minutely", "0 * * * * *"),
    ("@secondly", "* * * * * *"),
    ("@weekdays", "0 0 0 * * 1-5"),
    ("@weekends", "0 0 0 * * 0,6"),
];

/// `parseInt(text, 10)`; a text with no leading digit is NaN, here `None`.
fn leading_int(text: &str) -> Option<f64> {
    let digits: String = text.chars().take_while(char::is_ascii_digit).collect();
    if digits.is_empty() {
        None
    } else {
        digits.parse().ok()
    }
}

pub(crate) fn parse(expression: &str) -> Parsed<Fields> {
    let expression = PREDEFINED.iter().find(|(name, _)| *name == expression).map_or(expression, |(_, expanded)| *expanded);
    let atoms = raw_fields(expression)?;
    let [second, minute, hour, day_of_month, month, day_of_week] = atoms;

    let second_field = parse_field(Unit::Second, &second, &second)?;
    let minute_field = parse_field(Unit::Minute, &minute, &minute)?;
    let hour_field = parse_field(Unit::Hour, &hour, &hour)?;
    let month_field = parse_field(Unit::Month, &month, &month)?;
    let dom_field = parse_field(Unit::DayOfMonth, &day_of_month, &day_of_month)?;
    let (weekday, nth) = split_nth(&day_of_week)?;
    let dow_field = parse_field(Unit::DayOfWeek, weekday, &day_of_week)?;

    if month_field.values.len() == 1 && !dom_field.has_last {
        let day = dom_field.values.first().and_then(|v| match v {
            Value::Num(n) => leading_int(&js_number_text(*n)),
            Value::Last(_) => None,
        });
        let month_index = match month_field.values.first() {
            Some(Value::Num(m)) => *m as usize - 1,
            _ => 0,
        };
        let fits = day.is_some_and(|d| d <= DAYS_IN_MONTH[month_index] as f64);
        if !fits {
            return fail("Invalid explicit day of month definition");
        }
    }
    Ok(Fields {
        second: second_field,
        minute: minute_field,
        hour: hour_field,
        day_of_month: dom_field,
        month: month_field,
        day_of_week: dow_field,
        nth,
    })
}

/// `#getRawFields`: an empty expression is `0 * * * * *`; fewer than 6 atoms are padded on the left with the defaults, so 5 fields means second 0.
fn raw_fields(expression: &str) -> Parsed<[String; 6]> {
    let expression = if expression.is_empty() { "0 * * * * *" } else { expression };
    let trimmed = js_trim(expression);
    let mut atoms: Vec<String> = if trimmed.is_empty() {
        vec![String::new()]
    } else {
        trimmed.split(is_js_space).filter(|a| !a.is_empty()).map(str::to_owned).collect()
    };
    if atoms.len() > 6 {
        return fail("Invalid cron expression, too many fields");
    }
    let defaults = ["*", "*", "*", "*", "*", "0"];
    let missing: Vec<String> = defaults[atoms.len()..].iter().map(|s| (*s).to_owned()).collect();
    atoms.splice(0..0, missing);
    atoms.try_into().map_err(|_| CronError::new("Invalid cron expression"))
}

/// `#parseNthDay`: `5#2` is weekday 5, the 2nd occurrence. `#` cannot combine with `,` `-` `.` `/` (the range `[,-/]`), and the number is a JS `Number()`.
fn split_nth(raw: &str) -> Parsed<(&str, f64)> {
    let atoms: Vec<&str> = raw.split('#').collect();
    if atoms.len() <= 1 {
        return Ok((raw, 0.0));
    }
    let nth = parse_js_number(atoms[atoms.len() - 1]);
    if raw.chars().any(|c| ('\u{2c}'..='\u{2f}').contains(&c)) {
        return fail("Constraint error, invalid dayOfWeek `#` and a special character are incompatible");
    }
    if !(atoms.len() <= 2 && (1.0..=5.0).contains(&nth)) {
        return fail("Constraint error, invalid dayOfWeek occurrence number (#)");
    }
    Ok((atoms[0], nth))
}

fn parse_field(unit: Unit, value: &str, raw: &str) -> Parsed<Field> {
    let mut value = value.to_owned();
    if matches!(unit, Unit::Month | Unit::DayOfWeek) {
        value = replace_aliases(&value)?;
    }
    check_chars(unit, &value)?;
    let (min, max) = unit.range();
    let value = value.replace(['*', '?'], &format!("{min}-{max}"));
    let values = parse_sequence(unit, &value)?;
    build_field(unit, raw, values)
}

/// `value.replace(/[a-z]{3}/gi, ...)`: each run of three ASCII letters is a month or weekday name; the month table is tried first, as `Months[m] || DayOfWeek[m]`.
fn replace_aliases(value: &str) -> Parsed<String> {
    let chars: Vec<char> = value.chars().collect();
    let mut out = String::new();
    let mut i = 0;
    while i < chars.len() {
        if i + 3 <= chars.len() && chars[i..i + 3].iter().all(char::is_ascii_alphabetic) {
            let name: String = chars[i..i + 3].iter().collect::<String>().to_ascii_lowercase();
            let number =
                MONTH_ALIASES.iter().position(|m| *m == name).map(|p| p + 1).or_else(|| WEEKDAY_ALIASES.iter().position(|d| *d == name));
            match number {
                Some(n) => out.push_str(&n.to_string()),
                None => return fail(format!("Validation error, cannot resolve alias \"{name}\"")),
            }
            i += 3;
        } else {
            out.push(chars[i]);
            i += 1;
        }
    }
    Ok(out)
}

/// The field's `validChars`. `H` (a hashed, randomly seeded slot) is valid in cron-parser but refused here: TS seeds it with an undefined `hashSeed`
/// (`CronExpressionParser.js:73-74`), so every compute picks a fresh slot and there is no value to match.
fn check_chars(unit: Unit, value: &str) -> Parsed<()> {
    let allowed = |c: char| {
        c.is_ascii_digit()
            || matches!(c, '?' | ',' | '*' | '/' | '-')
            || (c == 'L' && unit.takes_last())
            || (c == '#' && unit == Unit::DayOfWeek)
    };
    if value.is_empty() || !value.chars().all(allowed) {
        return fail(format!("Invalid characters, got value: {value}"));
    }
    Ok(())
}

/// What `parseRepeat` yields for one list atom: a scalar (a number, or the text that is not one) or a range expanded to its numbers.
enum Atom {
    Num(f64),
    Text(String),
    List(Vec<f64>),
}

fn parse_sequence(unit: Unit, value: &str) -> Parsed<Vec<Value>> {
    let (min, max) = unit.range();
    let mut stack = Vec::new();
    for atom in value.split(',') {
        if atom.is_empty() {
            return fail("Invalid list value format");
        }
        match parse_repeat(unit, atom)? {
            Atom::List(list) => stack.extend(list.into_iter().map(Value::Num)),
            Atom::Text(text) => {
                if unit.takes_last() && text.contains('L') {
                    stack.push(Value::Last(text));
                } else {
                    return fail(format!("Constraint error, got value {text} expected range {min}-{max}"));
                }
            }
            Atom::Num(n) => {
                let v = leading_int(&js_number_text(n)).unwrap_or(f64::NAN);
                if !(v >= min && v <= max) {
                    return fail(format!("Constraint error, got value {n} expected range {min}-{max}"));
                }
                stack.push(Value::Num(if unit == Unit::DayOfWeek { v % 7.0 } else { n }));
            }
        }
    }
    Ok(stack)
}

fn parse_repeat(unit: Unit, atom: &str) -> Parsed<Atom> {
    let parts: Vec<&str> = atom.split('/').collect();
    match parts.len() {
        1 => parse_range(unit, atom, Some(1.0)),
        2 => {
            let (_, max) = unit.range();
            let start = if leading_int(parts[0]).is_some() { format!("{}-{max}", parts[0]) } else { parts[0].to_owned() };
            parse_range(unit, &start, leading_int(parts[1]))
        }
        _ => fail(format!("Invalid repeat: {atom}")),
    }
}

fn parse_range(unit: Unit, value: &str, step: Option<f64>) -> Parsed<Atom> {
    let parts: Vec<&str> = value.split('-').collect();
    if parts.len() <= 1 {
        // `isNaN(+val) ? val : +val`; what is left of a field here is digits or an `L` spelling, and "" is 0
        return Ok(if value.is_empty() {
            Atom::Num(0.0)
        } else if value.chars().all(|c| c.is_ascii_digit()) {
            Atom::Num(value.parse().unwrap_or(f64::NAN))
        } else {
            Atom::Text(value.to_owned())
        });
    }
    let (lo, hi) = (leading_int(parts[0]), leading_int(parts[1]));
    let (min, max) = unit.range();
    let (Some(lo), Some(hi)) = (lo, hi) else {
        return fail(format!("Constraint error, got range {value} expected range {min}-{max}"));
    };
    if !(lo >= min && hi <= max) {
        return fail(format!("Constraint error, got range {lo}-{hi} expected range {min}-{max}"));
    }
    if lo > hi {
        return fail(format!("Invalid range: {lo}-{hi}, min({lo}) > max({hi})"));
    }
    let Some(step) = step.filter(|s| *s > 0.0) else {
        return fail("Constraint error, cannot repeat at every NaN time.");
    };
    let mut stack = Vec::new();
    if unit == Unit::DayOfWeek && hi % 7.0 == 0.0 {
        stack.push(0.0);
    }
    let mut index = lo;
    while index <= hi {
        if !stack.contains(&index) {
            stack.push(index);
        }
        index += step;
    }
    Ok(Atom::List(stack))
}

/// `new CronField(values, { rawValue })` plus `validate()`: sort (numbers first), then range and duplicate checks.
fn build_field(unit: Unit, raw: &str, mut values: Vec<Value>) -> Parsed<Field> {
    values.sort_by(|a, b| match (a, b) {
        (Value::Num(x), Value::Num(y)) => x.total_cmp(y),
        (Value::Last(x), Value::Last(y)) => x.cmp(y),
        (Value::Num(_), Value::Last(_)) => std::cmp::Ordering::Less,
        (Value::Last(_), Value::Num(_)) => std::cmp::Ordering::Greater,
    });
    let (min, max) = unit.range();
    for v in &values {
        let ok = match v {
            Value::Num(n) => *n >= min && *n <= max,
            Value::Last(text) => unit.takes_last() && is_last_spelling(text),
        };
        if !ok {
            return fail(format!("Validation error, got value {v:?} expected range {min}-{max}"));
        }
    }
    // `find` returns the first repeat, and `if (duplicate)` is false for a repeated 0: that ends the check without an error
    for (i, v) in values.iter().enumerate() {
        if values.iter().position(|w| w == v) != Some(i) {
            if *v == Value::Num(0.0) {
                break;
            }
            return fail(format!("Validation error, duplicate values found: {v:?}"));
        }
    }
    let wildcard = raw == "*" || raw == "?";
    let has_last = raw.contains('L') || values.contains(&Value::Last("L".to_owned()));
    Ok(Field { values, wildcard, has_last })
}

/// `/^\d{0,2}L$/`
fn is_last_spelling(text: &str) -> bool {
    text.strip_suffix('L').is_some_and(|digits| digits.len() <= 2 && digits.chars().all(|c| c.is_ascii_digit()))
}
