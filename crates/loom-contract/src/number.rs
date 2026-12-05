//! A number that prints like JavaScript: integral values without a fraction.

use serde::{Deserialize, Deserializer, Serialize, Serializer};

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct JsNumber(pub f64);

impl Serialize for JsNumber {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        let v = self.0;
        // 2^53: the largest range where every integer is exact in an f64.
        if v.is_finite() && v.fract() == 0.0 && v.abs() < 9_007_199_254_740_992.0 {
            s.serialize_i64(v as i64)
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
    use super::{js_trim, parse_js_number, JsNumber};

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

    #[test]
    fn values_at_and_past_two_to_the_53_stay_floats() {
        assert_eq!(render(9_007_199_254_740_991.0), "9007199254740991");
        assert_eq!(render(9_007_199_254_740_992.0), "9007199254740992.0");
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
