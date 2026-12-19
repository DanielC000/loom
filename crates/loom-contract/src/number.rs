//! A number that prints like JavaScript: `Number.prototype.toString`.

use std::collections::HashMap;

use serde::{Deserialize, Deserializer, Serialize, Serializer};

/// `Number.prototype.toString`: the shortest digits that read back, in fixed notation for decimal exponents -7 < e < 21 and in exponential
/// notation (`1e+21`, `1e-7`) outside it; an integral value has no fraction and `-0` is `0`.
pub fn js_number_text(v: f64) -> String {
    if v.is_nan() {
        return "NaN".into();
    }
    if v.is_infinite() {
        return if v > 0.0 { "Infinity".into() } else { "-Infinity".into() };
    }
    if v == 0.0 {
        return "0".into();
    }
    let sci = format!("{:e}", v.abs());
    let (mantissa, exponent) = sci.split_once('e').unwrap_or((sci.as_str(), "0"));
    let digits: String = mantissa.chars().filter(char::is_ascii_digit).collect();
    let k = i32::try_from(digits.len()).unwrap_or(i32::MAX);
    let n = exponent.parse::<i32>().unwrap_or(0) + 1;
    let body = if k <= n && n <= 21 {
        format!("{digits}{}", "0".repeat(usize::try_from(n - k).unwrap_or(0)))
    } else if 0 < n && n <= 21 {
        let (whole, fraction) = digits.split_at(usize::try_from(n).unwrap_or(0));
        format!("{whole}.{fraction}")
    } else if -6 < n && n <= 0 {
        format!("0.{}{digits}", "0".repeat(usize::try_from(-n).unwrap_or(0)))
    } else {
        let e = n - 1;
        let sign = if e < 0 { '-' } else { '+' };
        let (first, rest) = digits.split_at(1);
        let mantissa = if rest.is_empty() { first.to_owned() } else { format!("{first}.{rest}") };
        format!("{mantissa}e{sign}{}", e.abs())
    };
    if v < 0.0 {
        format!("-{body}")
    } else {
        body
    }
}

/// A number that serializes as JavaScript's `JSON.stringify` would: an integral value is written with its `toString` digits (up to the 64-bit
/// range of `i64` and `u64`, the widest a `serde_json::Value` can hold), so `1e16` is `10000000000000000`. Anything else is written by
/// `serde_json`, which reads back as the same double; its text differs from JavaScript's only for a fraction of magnitude in `[1e-6, 1e-5)`
/// (`1e-6` where JavaScript writes `0.000001`) and for an integral value written `1e+20` where JavaScript writes the digits: a positive one
/// above `u64::MAX` and below `1e21`, a negative one from `-2^63` (its digits do not fit an `i64`, and a negative never parses as a `u64`)
/// down to just above `-1e21`. `1e21` and above, in either sign, print as in JavaScript.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct JsNumber(pub f64);

impl Serialize for JsNumber {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        let v = self.0;
        if !v.is_finite() {
            return s.serialize_f64(v);
        }
        let text = js_number_text(v);
        if let Ok(whole) = text.parse::<i64>() {
            s.serialize_i64(whole)
        } else if let Ok(whole) = text.parse::<u64>() {
            s.serialize_u64(whole)
        } else {
            s.serialize_f64(v)
        }
    }
}

impl<'de> Deserialize<'de> for JsNumber {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        f64::deserialize(d).map(JsNumber)
    }
}

/// Which side of zero a number too large for a double lies on.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Sign {
    Positive,
    Negative,
}

/// The members of a parsed JSON body that were numbers too large for a double (`1e400`). `JSON.parse` reads them as `±Infinity`, which a
/// validator tells apart from every finite number; a `serde_json::Value` cannot hold one, so the body holds `null` there and this records
/// where. A path names each key or array index from the body's root, an index in decimal. Each path appears once: the record follows the parsed
/// value, in which a duplicate key keeps its last member, as in JavaScript.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Infinities(HashMap<Vec<String>, Sign>);

impl Infinities {
    pub fn record(&mut self, path: Vec<String>, sign: Sign) {
        self.0.insert(path, sign);
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    /// The sign of the infinity at `path`, or `None` when the member there is not one.
    pub fn at<S: AsRef<str>>(&self, path: &[S]) -> Option<Sign> {
        if self.0.is_empty() {
            return None;
        }
        let key: Vec<String> = path.iter().map(|s| s.as_ref().to_owned()).collect();
        self.0.get(&key).copied()
    }

    /// Writes into `root`, at each recorded path, the finite number of the largest magnitude and the same sign, in place of the `null` the parser
    /// left. A validator that only needs to know "a number, not null, not zero, not text" (`typeof`, truthiness, `?? default`) then reads an
    /// infinity as the reference does, with no code of its own; one that must tell it from a finite number asks `at` or `JsNum::of`.
    ///
    /// Never store the result: a route that keeps caller JSON (an agent's `ioSchema`) must call `null_out` first, since `JSON.stringify` writes
    /// an infinity as `null`.
    pub fn stand_in(&self, root: &mut serde_json::Value) {
        self.write(root, |sign| serde_json::Value::from(if sign == Sign::Positive { f64::MAX } else { f64::MIN }));
    }

    /// Writes `null` at each recorded path: what `JSON.stringify` makes of an infinity, for JSON a route stores or echoes as it came.
    pub fn null_out(&self, root: &mut serde_json::Value) {
        self.write(root, |_| serde_json::Value::Null);
    }

    fn write(&self, root: &mut serde_json::Value, with: impl Fn(Sign) -> serde_json::Value) {
        use serde_json::Value;
        'recorded: for (path, sign) in &self.0 {
            let mut at = &mut *root;
            for key in path {
                let next = match at {
                    Value::Object(members) => members.get_mut(key),
                    Value::Array(items) => key.parse::<usize>().ok().and_then(|i| items.get_mut(i)),
                    _ => None,
                };
                match next {
                    Some(inner) => at = inner,
                    None => continue 'recorded,
                }
            }
            *at = with(*sign);
        }
    }

    /// The infinities inside the member `key`, with paths relative to it (for a body read from one of its members, such as `config`).
    pub fn under(&self, key: &str) -> Infinities {
        Infinities(self.0.iter().filter(|(p, _)| p.first().is_some_and(|k| k == key)).map(|(p, s)| (p[1..].to_vec(), *s)).collect())
    }
}

/// A JSON number as JavaScript holds it: a finite double or an infinity.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum JsNum {
    Finite(f64),
    Infinite(Sign),
}

impl JsNum {
    /// The number at `path` in a body: an infinity when `infinities` records one there, else the finite number `value` (the member at that path)
    /// holds, else `None` for a member that is not a number. The one question every validator asks.
    pub fn of<S: AsRef<str>>(value: &serde_json::Value, infinities: &Infinities, path: &[S]) -> Option<JsNum> {
        match infinities.at(path) {
            Some(sign) => Some(JsNum::Infinite(sign)),
            None => value.as_f64().filter(|_| value.is_number()).map(JsNum::Finite),
        }
    }

    pub fn is_finite(self) -> bool {
        matches!(self, JsNum::Finite(_))
    }

    /// `String(n)`.
    pub fn text(self) -> String {
        match self {
            JsNum::Finite(v) => js_number_text(v),
            JsNum::Infinite(Sign::Positive) => js_number_text(f64::INFINITY),
            JsNum::Infinite(Sign::Negative) => js_number_text(f64::NEG_INFINITY),
        }
    }
}

/// `JSON.parse(JSON.stringify(value))`: every number in `value` as JavaScript writes it, so `1.0`, `1e2` and `-0` read back as `1`, `100`
/// and `0`, and every object's integer-like keys come first, in ascending order.
pub fn js_json_round_trip(value: &serde_json::Value) -> serde_json::Value {
    use serde_json::Value;
    match value {
        Value::Number(n) => n.as_f64().and_then(|f| serde_json::to_value(JsNumber(f)).ok()).unwrap_or_else(|| value.clone()),
        Value::Array(items) => Value::Array(items.iter().map(js_json_round_trip).collect()),
        Value::Object(members) => Value::Object(
            crate::js_json::js_key_order(members.keys()).into_iter().map(|k| (k.clone(), js_json_round_trip(&members[k]))).collect(),
        ),
        other => other.clone(),
    }
}

/// ECMAScript WhiteSpace and LineTerminator: what `String.prototype.trim` and `Number()` strip. Rust's `is_whitespace` differs
/// (it adds U+0085 and lacks U+FEFF).
pub fn is_js_space(c: char) -> bool {
    matches!(
        c,
        '\t' | '\n' | '\u{b}' | '\u{c}' | '\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'
            ..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}'
    )
}

/// `String.prototype.length`: the length in UTF-16 code units.
pub fn js_length(text: &str) -> usize {
    text.encode_utf16().count()
}

/// `String(value ?? "")` for a JSON value, as JavaScript prints it.
pub fn js_string(value: &serde_json::Value) -> String {
    js_string_at(value, &Infinities::default(), &mut Vec::new())
}

/// `js_string` for the member of a body at `path`, where `infinities` records the numbers too large for a double: they print as `Infinity`.
pub fn js_string_at(value: &serde_json::Value, infinities: &Infinities, path: &mut Vec<String>) -> String {
    use serde_json::Value;
    if let Some(sign) = infinities.at(path.as_slice()) {
        return JsNum::Infinite(sign).text();
    }
    match value {
        Value::Null => String::new(),
        Value::String(s) => s.clone(),
        Value::Array(items) => items
            .iter()
            .enumerate()
            .map(|(i, item)| {
                path.push(i.to_string());
                let text = js_string_at(item, infinities, path);
                path.pop();
                text
            })
            .collect::<Vec<_>>()
            .join(","),
        Value::Object(_) => "[object Object]".into(),
        Value::Number(n) => n.as_f64().map_or_else(|| n.to_string(), js_number_text),
        other => other.to_string(),
    }
}

/// `String.prototype.trim`.
pub fn js_trim(text: &str) -> &str {
    text.trim_matches(is_js_space)
}

/// JavaScript `Number(text)`: blank is 0, `Infinity` and a signed `Infinity` parse, `0x`/`0o`/`0b` take unsigned digits,
/// decimal and exponent forms parse, and anything else (including Rust-only spellings such as `inf`, `nan` or `1_0`) is NaN.
pub fn parse_js_number(text: &str) -> f64 {
    let t = js_trim(text);
    if t.is_empty() {
        return 0.0;
    }
    match t {
        "Infinity" | "+Infinity" => return f64::INFINITY,
        "-Infinity" => return f64::NEG_INFINITY,
        _ => {}
    }
    let radix = [("0x", 16), ("0X", 16), ("0o", 8), ("0O", 8), ("0b", 2), ("0B", 2)];
    if let Some((digits, base)) = radix.iter().find_map(|(p, base)| t.strip_prefix(p).map(|d| (d, *base))) {
        if digits.is_empty() || !digits.chars().all(|c| c.is_digit(base)) {
            return f64::NAN;
        }
        // Exact while the literal fits 128 bits, then one conversion, as JS rounds the mathematical value once. A longer
        // literal rounds at each step.
        let exact = digits.chars().try_fold(0u128, |acc, c| acc.checked_mul(u128::from(base))?.checked_add(u128::from(c.to_digit(base)?)));
        return exact.map_or_else(
            || digits.chars().fold(0.0, |acc, c| acc * f64::from(base) + f64::from(c.to_digit(base).unwrap_or(0))),
            |n| n as f64,
        );
    }
    let unsigned = t.trim_start_matches(['+', '-']);
    let shaped = t.len() - unsigned.len() <= 1
        && unsigned.starts_with(|c: char| c.is_ascii_digit() || c == '.')
        && unsigned.chars().all(|c| c.is_ascii_digit() || matches!(c, '.' | 'e' | 'E' | '+' | '-'));
    if shaped {
        t.parse::<f64>().unwrap_or(f64::NAN)
    } else {
        f64::NAN
    }
}

#[cfg(test)]
mod tests {
    use super::{js_number_text, js_string, js_trim, parse_js_number, Infinities, JsNum, JsNumber, Sign};

    #[test]
    fn number_of_text_follows_javascript() {
        let n = parse_js_number;
        assert_eq!(n(""), 0.0);
        assert_eq!(n("  \u{feff}\n "), 0.0);
        assert_eq!(n(" 7 "), 7.0);
        assert_eq!(n("\u{feff}7\u{a0}"), 7.0);
        assert_eq!(n("1e3"), 1000.0);
        assert_eq!(n(".5"), 0.5);
        assert_eq!(n("5."), 5.0);
        assert_eq!(n("-2"), -2.0);
        assert_eq!(n("0x1F"), 31.0);
        assert_eq!(n("0b101"), 5.0);
        assert_eq!(n("0x20000000000001"), 9_007_199_254_740_992.0, "2^53 + 1 rounds once, to even");
        assert_eq!(n("0x1fffffffffffff8000000000000000"), 2.0f64.powi(117), "a tie above 2^53 rounds to even");
        assert_eq!(n("Infinity"), f64::INFINITY);
        assert_eq!(n("-Infinity"), f64::NEG_INFINITY);
        assert_eq!(
            n("0x1ffffffffffffe8000000000000001"),
            9_007_199_254_740_991.0 * 2.0f64.powi(64),
            "a sticky bit past the tie rounds up, which two roundings would lose"
        );
        for not in ["abc", "1_0", "inf", "nan", "infinity", "NaN", "-0x1", "0x", "1e", "--1", "+-1", "1 2", ".", "\u{85}1"] {
            assert!(n(not).is_nan(), "{not:?}");
        }
    }

    #[test]
    fn js_trim_follows_ecmascript_whitespace() {
        assert_eq!(js_trim("\u{feff} a b \u{feff}"), "a b");
        assert_eq!(js_trim("\u{85}a"), "\u{85}a");
    }

    fn render(v: f64) -> String {
        serde_json::to_string(&JsNumber(v)).unwrap_or_default()
    }

    #[test]
    fn integral_values_have_no_fraction() {
        assert_eq!(render(42.0), "42");
        assert_eq!(render(1_794_589_543_357.0), "1794589543357");
        assert_eq!(render(-3.0), "-3");
    }

    #[test]
    fn fractional_values_keep_their_fraction() {
        assert_eq!(render(2.5), "2.5");
        assert_eq!(render(0.8), "0.8");
    }

    /// Values checked against `String(n)` in node.
    #[test]
    fn number_text_is_javascripts_to_string() {
        for (v, expected) in [
            (9_007_199_254_740_992.0, "9007199254740992"),
            (12_345_678_901_234_567_890.0, "12345678901234567000"),
            (1e16, "10000000000000000"),
            (0.000_001, "0.000001"),
            (1e-7, "1e-7"),
            (1.5e-7, "1.5e-7"),
            (1e21, "1e+21"),
            (-1.5e300, "-1.5e+300"),
            (1e20, "100000000000000000000"),
            (-0.0, "0"),
            (0.0, "0"),
            (5.0, "5"),
            (-3.0, "-3"),
            (0.1 + 0.2, "0.30000000000000004"),
            (123.456, "123.456"),
            (f64::NAN, "NaN"),
            (f64::INFINITY, "Infinity"),
            (f64::NEG_INFINITY, "-Infinity"),
        ] {
            assert_eq!(js_number_text(v), expected, "{v:e}");
            assert_eq!(js_string(&serde_json::json!(v)), if v.is_finite() { expected } else { "" }, "{v:e} as a JSON value");
        }
    }

    #[test]
    fn a_js_string_of_a_json_value_is_what_javascript_prints() {
        use serde_json::json;
        assert_eq!(js_string(&json!(1e21)), "1e+21");
        assert_eq!(js_string(&json!(-1.5e300)), "-1.5e+300");
        assert_eq!(js_string(&json!(1e20)), "100000000000000000000");
        assert_eq!(js_string(&json!(null)), "");
        assert_eq!(js_string(&json!([1, [2, 3], null])), "1,2,3,");
        assert_eq!(js_string(&json!({"a": 1})), "[object Object]");
        assert_eq!(js_string(&json!(true)), "true");
    }

    #[test]
    fn values_at_and_past_two_to_the_53_print_their_javascript_digits_up_to_the_64_bit_range() {
        assert_eq!(render(9_007_199_254_740_991.0), "9007199254740991");
        assert_eq!(render(9_007_199_254_740_992.0), "9007199254740992");
        assert_eq!(render(12_345_678_901_234_567_890.0), "12345678901234567000");
        assert_eq!(render(-9_000_000_000_000_000_000.0), "-9000000000000000000");
        assert_eq!(render(1e16), "10000000000000000");
        assert_eq!(render(-0.0), "0");
        let huge = serde_json::from_str::<f64>(&render(1e21)).unwrap_or_default();
        assert_eq!(huge, 1e21, "past the 64-bit range serde_json writes the exponent form, which reads back as the same double");
    }

    #[test]
    fn an_integral_value_between_u64_max_and_1e21_is_the_one_gap_with_javascript_text() {
        for (v, js) in [(1e19, "10000000000000000000"), (-9e18, "-9000000000000000000")] {
            assert_eq!(js_number_text(v), js, "{v:e}");
            assert_eq!(render(v), js, "{v:e} is inside the 64-bit ranges, so it keeps its digits");
        }
        for (v, js) in [
            (2e19, "20000000000000000000"),
            (1e20, "100000000000000000000"),
            (-9_223_372_036_854_775_808.0, "-9223372036854776000"),
            (-1e19, "-10000000000000000000"),
            (-1e20, "-100000000000000000000"),
        ] {
            assert_eq!(js_number_text(v), js, "{v:e}");
            let written = render(v);
            assert_ne!(written, js, "{v:e} is written by serde_json, in exponent form");
            assert_eq!(serde_json::from_str::<f64>(&written).unwrap_or_default(), v, "{written} reads back as the same double");
        }
        assert_eq!(render(1e20), "1e+20");
        assert_eq!(render(1e21), js_number_text(1e21));
        assert_eq!(render(-1.5e300), js_number_text(-1.5e300));
    }

    #[test]
    fn infinities_are_found_by_exact_path_and_a_member_is_read_as_one_number() {
        use serde_json::json;
        let mut inf = Infinities::default();
        inf.record(vec!["caps".into(), "a".into()], Sign::Positive);
        inf.record(vec!["list".into(), "0".into()], Sign::Negative);
        assert_eq!(inf.at(&["caps", "a"]), Some(Sign::Positive));
        assert_eq!(inf.at(&["list", "0"]), Some(Sign::Negative));
        let misses: [&[&str]; 5] = [&["caps"], &["caps", "b"], &["caps", "a", "x"], &["a"], &[]];
        for miss in misses {
            assert_eq!(inf.at(miss), None, "{miss:?}");
        }
        let (null, finite) = (json!(null), json!(2.5));
        assert_eq!(JsNum::of(&null, &inf, &["caps", "a"]), Some(JsNum::Infinite(Sign::Positive)));
        assert_eq!(JsNum::of(&null, &inf, &["caps", "b"]), None, "a real null is not a number");
        assert_eq!(JsNum::of(&finite, &inf, &["caps", "b"]), Some(JsNum::Finite(2.5)));
        assert_eq!(JsNum::of(&json!("2"), &inf, &["x"]), None);
        assert!(!JsNum::Infinite(Sign::Negative).is_finite() && JsNum::Finite(1.0).is_finite());
        assert_eq!(
            (JsNum::Infinite(Sign::Positive).text(), JsNum::Infinite(Sign::Negative).text()),
            ("Infinity".into(), "-Infinity".into())
        );
        assert_eq!(JsNum::Finite(1e21).text(), "1e+21");
        let inner = inf.under("caps");
        assert_eq!((inner.at(&["a"]), inner.at(&["caps", "a"]), inf.under("none").is_empty()), (Some(Sign::Positive), None, true));
    }

    #[test]
    fn a_stand_in_is_the_largest_finite_number_of_the_same_sign_at_each_recorded_path_and_nowhere_else() {
        use serde_json::json;
        let mut inf = Infinities::default();
        inf.record(vec!["a".into()], Sign::Positive);
        inf.record(vec!["list".into(), "1".into()], Sign::Negative);
        inf.record(vec!["gone".into(), "x".into()], Sign::Positive);
        let mut body = json!({"a": null, "b": null, "list": [null, null]});
        inf.stand_in(&mut body);
        assert_eq!(body, json!({"a": f64::MAX, "b": null, "list": [null, f64::MIN]}));
    }

    #[test]
    fn null_out_writes_null_at_each_recorded_path_and_at_the_root_when_the_root_is_one() {
        use serde_json::json;
        let mut inf = Infinities::default();
        inf.record(vec!["maximum".into()], Sign::Positive);
        inf.record(vec!["list".into(), "1".into()], Sign::Negative);
        let mut body = json!({"maximum": 1, "other": 2, "list": [3, 4]});
        inf.null_out(&mut body);
        assert_eq!(body, json!({"maximum": null, "other": 2, "list": [3, null]}));
        let mut root = Infinities::default();
        root.record(vec![], Sign::Positive);
        let mut whole = json!(1);
        root.null_out(&mut whole);
        assert_eq!(whole, json!(null));
    }

    /// Characterizes `serde_json`/`zmij` output, which `JsNumber` relies on for every non-integral value.
    #[test]
    fn a_fraction_below_1e_5_prints_as_javascript_does_except_in_the_1e_6_decade() {
        for (v, js, written) in
            [(1e-6, "0.000001", "1e-6"), (2.5e-6, "0.0000025", "2.5e-6"), (1e-7, "1e-7", "1e-7"), (1.5e-7, "1.5e-7", "1.5e-7")]
        {
            assert_eq!(js_number_text(v), js, "{v:e}");
            assert_eq!(render(v), written, "{v:e}");
        }
        for v in [1e-5, 1.5e-5, 0.000_123] {
            assert_eq!(render(v), js_number_text(v), "{v:e}");
        }
    }

    #[test]
    fn a_non_finite_value_is_not_an_integer() {
        assert_eq!(render(f64::NAN), "null");
        assert_eq!(render(f64::INFINITY), "null");
    }

    #[test]
    fn every_json_number_reads_back_and_a_string_does_not() {
        let read = |s: &str| serde_json::from_str::<JsNumber>(s).map(|n| n.0).ok();
        assert_eq!(read("42"), Some(42.0));
        assert_eq!(read("2.5"), Some(2.5));
        assert_eq!(read("-1e3"), Some(-1000.0));
        assert_eq!(read("\"42\""), None);
        assert_eq!(read("null"), None);
    }
}
