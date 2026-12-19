//! A small strict-object validator that mirrors how the TS daemon validates config with zod: the same checks in the same
//! order, the same issue texts, one issue per `path: message` joined by `; `, and an output built in the schema's key order.
//! Every config schema is data here, so the agent and patch variants are derived from the human one, never copied.

use serde_json::{Map, Number, Value};
use url::Url;

use crate::number::{js_length, js_trim, Infinities};

/// What a refinement may need from the daemon that a pure schema cannot know.
#[derive(Debug, Clone)]
pub struct Env {
    pub daemon_port: u16,
    /// The user's home directory (TS `os.homedir()`, always set); the route layer supplies it.
    pub home: String,
    /// Whether paths and env-var names follow Windows rules (path syntax, the case of `CLAUDE_CONFIG_DIR`).
    pub windows: bool,
}

pub type StrCheck = (fn(&Env, &str) -> bool, &'static str);
pub type NumCheck = (fn(&Env, f64) -> bool, &'static str);
pub type EnumCheck = (fn(&str) -> bool, &'static str);
pub type ArrayCheck = fn(&[Value]) -> Vec<String>;

#[derive(Clone)]
pub enum Spec {
    Bool,
    Str(Str),
    Enum(&'static [&'static str], Option<EnumCheck>),
    Num(Num),
    Array(Array),
    Object(Vec<Field>),
    /// A string-valued record that refuses a raw `__proto__` key.
    Record(Box<Spec>),
    /// Any value; the function returns the issue messages.
    Unknown(fn(&Value) -> Vec<String>),
}

#[derive(Clone, Default)]
pub struct Str {
    pub trim: bool,
    pub min: Option<usize>,
    pub max: Option<usize>,
    pub url: bool,
    pub checks: Vec<StrCheck>,
    pub transform: Option<fn(&str) -> String>,
}

#[derive(Clone, Default)]
pub struct Num {
    pub int: bool,
    pub min: Option<f64>,
    pub max: Option<f64>,
    /// `z.number().positive()`: strictly above zero.
    pub positive: bool,
    pub check: Option<NumCheck>,
}

#[derive(Clone)]
pub struct Array {
    pub item: Box<Spec>,
    pub min: Option<(usize, &'static str)>,
    pub max: Option<usize>,
    /// A zod `superRefine` on the whole array (the kanban column rules): it runs after the length checks and is skipped only when an
    /// item raised an aborting issue (a type, enum, missing-key or unknown-key issue), not for a plain check issue.
    pub extra: Option<ArrayCheck>,
}

#[derive(Clone)]
pub struct Field {
    pub key: &'static str,
    pub spec: Spec,
    pub required: bool,
    pub nullable: bool,
}

pub fn opt(key: &'static str, spec: Spec) -> Field {
    Field { key, spec, required: false, nullable: false }
}

pub fn req(key: &'static str, spec: Spec) -> Field {
    Field { key, spec, required: true, nullable: false }
}

impl Field {
    pub fn nullable(mut self) -> Self {
        self.nullable = true;
        self
    }
}

/// A string refinement; the function-argument position is what lets a closure coerce to the fn pointer.
pub fn check_str_with(ok: fn(&Env, &str) -> bool, message: &'static str) -> StrCheck {
    (ok, message)
}

pub fn string() -> Str {
    Str::default()
}

pub fn int(min: Option<f64>, max: Option<f64>) -> Spec {
    Spec::Num(Num { int: true, min, max, ..Num::default() })
}

pub fn number(min: f64, max: f64) -> Spec {
    Spec::Num(Num { min: Some(min), max: Some(max), ..Num::default() })
}

pub fn array_of(item: Spec) -> Array {
    Array { item: Box::new(item), min: None, max: None, extra: None }
}

pub fn fields_of(spec: &Spec) -> &[Field] {
    match spec {
        Spec::Object(fields) => fields,
        _ => &[],
    }
}

/// `.omit(...)`: the object without the named keys.
pub fn omit(spec: &Spec, keys: &[&str]) -> Vec<Field> {
    fields_of(spec).iter().filter(|f| !keys.contains(&f.key)).cloned().collect()
}

/// `nullableShape`: every field also accepts an explicit `null`.
pub fn all_nullable(spec: &Spec) -> Spec {
    Spec::Object(fields_of(spec).iter().cloned().map(Field::nullable).collect())
}

pub fn field_keys(fields: &[Field]) -> Vec<&'static str> {
    fields.iter().map(|f| f.key).collect()
}

struct Issue {
    path: Vec<String>,
    message: String,
    /// zod issues without `continue: true` (type, enum, missing and unknown-key issues) stop later refinements.
    aborting: bool,
}

/// The validated value, or every issue as zod's `formatZodIssues` prints them.
pub fn validate(spec: &Spec, input: &Value, env: &Env) -> Result<Value, String> {
    validate_with(spec, input, env, &Infinities::default())
}

/// `validate` for a body that held numbers too large for a double (`null` in `input`, recorded in `infinities` by path): each is an `Infinity`,
/// which zod refuses where it expects a number (`expected number, received number`) and where it expects anything else, and never takes for
/// the `null` a nullable member accepts.
pub fn validate_with(spec: &Spec, input: &Value, env: &Env, infinities: &Infinities) -> Result<Value, String> {
    let mut issues = Vec::new();
    let out = check(spec, input, env, infinities, &mut Vec::new(), &mut issues);
    match (out, issues.is_empty()) {
        (Some(value), true) => Ok(value),
        _ => Err(issues
            .iter()
            .map(|i| format!("{}: {}", if i.path.is_empty() { "(root)".to_owned() } else { i.path.join(".") }, i.message))
            .collect::<Vec<_>>()
            .join("; ")),
    }
}

fn type_name(v: &Value) -> &'static str {
    match v {
        Value::Null => "null",
        Value::Bool(_) => "boolean",
        Value::Number(_) => "number",
        Value::String(_) => "string",
        Value::Array(_) => "array",
        Value::Object(_) => "object",
    }
}

fn expected(spec: &Spec) -> &'static str {
    match spec {
        Spec::Bool => "boolean",
        Spec::Str(_) | Spec::Enum(..) => "string",
        Spec::Num(_) => "number",
        Spec::Array(_) => "array",
        Spec::Object(_) => "object",
        Spec::Record(_) => "record",
        Spec::Unknown(_) => "unknown",
    }
}

fn push(issues: &mut Vec<Issue>, path: &[String], message: impl Into<String>) {
    issues.push(Issue { path: path.to_vec(), message: message.into(), aborting: false });
}

fn push_aborting(issues: &mut Vec<Issue>, path: &[String], message: impl Into<String>) {
    issues.push(Issue { path: path.to_vec(), message: message.into(), aborting: true });
}

fn wrong_type(want: &str, got: &Value, path: &[String], issues: &mut Vec<Issue>) {
    push_aborting(issues, path, format!("Invalid input: expected {want}, received {}", type_name(got)));
}

pub use crate::js_json::js_key_order;

fn check(spec: &Spec, v: &Value, env: &Env, inf: &Infinities, path: &mut Vec<String>, issues: &mut Vec<Issue>) -> Option<Value> {
    if inf.at(path.as_slice()).is_some() && !matches!(spec, Spec::Enum(..) | Spec::Unknown(_)) {
        push_aborting(issues, path, format!("Invalid input: expected {}, received number", expected(spec)));
        return None;
    }
    match spec {
        Spec::Bool => v.as_bool().map(Value::Bool).or_else(|| {
            wrong_type("boolean", v, path, issues);
            None
        }),
        Spec::Str(s) => check_str(s, v, env, path, issues),
        Spec::Enum(options, refine) => check_enum(options, *refine, v, path, issues),
        Spec::Num(n) => check_num(n, v, env, path, issues),
        Spec::Array(a) => check_array(a, v, env, inf, path, issues),
        Spec::Object(fields) => check_object(fields, v, env, inf, path, issues),
        Spec::Record(item) => check_record(item, v, env, inf, path, issues),
        Spec::Unknown(f) => {
            f(v).into_iter().for_each(|m| push(issues, path, m));
            Some(v.clone())
        }
    }
}

fn check_str(s: &Str, v: &Value, env: &Env, path: &[String], issues: &mut Vec<Issue>) -> Option<Value> {
    let Some(raw) = v.as_str() else {
        wrong_type("string", v, path, issues);
        // zod's length checks still read `.length` of a wrong-typed value that has one (an array), worded for what it is.
        if let Some(len) = v.as_array().map(Vec::len) {
            if let Some(min) = s.min.filter(|m| len < *m) {
                push(issues, path, format!("Too small: expected array to have >={min} items"));
            }
            if let Some(max) = s.max.filter(|m| len > *m) {
                push(issues, path, format!("Too big: expected array to have <={max} items"));
            }
        }
        return None;
    };
    let before = issues.len();
    let text = if s.trim { js_trim(raw) } else { raw };
    let len = js_length(text);
    if let Some(min) = s.min.filter(|m| len < *m) {
        push(issues, path, format!("Too small: expected string to have >={min} characters"));
    }
    if let Some(max) = s.max.filter(|m| len > *m) {
        push(issues, path, format!("Too big: expected string to have <={max} characters"));
    }
    // zod's `.url()` parses the JS-trimmed text and stores that trimmed text.
    let text = if s.url { js_trim(text) } else { text };
    if s.url && Url::parse(text).is_err() {
        push(issues, path, "Invalid URL");
    }
    for (ok, message) in &s.checks {
        if !ok(env, text) {
            push(issues, path, *message);
        }
    }
    (issues.len() == before).then(|| Value::String(s.transform.map_or_else(|| text.to_owned(), |t| t(text))))
}

fn check_enum(options: &[&str], refine: Option<EnumCheck>, v: &Value, path: &[String], issues: &mut Vec<Issue>) -> Option<Value> {
    let Some(text) = v.as_str().filter(|t| options.contains(t)) else {
        let list = options.iter().map(|o| format!("\"{o}\"")).collect::<Vec<_>>().join("|");
        push_aborting(
            issues,
            path,
            if options.len() == 1 { format!("Invalid input: expected {list}") } else { format!("Invalid option: expected one of {list}") },
        );
        return None;
    };
    match refine {
        Some((ok, message)) if !ok(text) => {
            push(issues, path, message);
            None
        }
        _ => Some(v.clone()),
    }
}

const MAX_SAFE: f64 = 9_007_199_254_740_991.0;

fn js_num(n: f64) -> String {
    if n.fract() == 0.0 && n.abs() < 1e21 {
        format!("{}", n as i128)
    } else {
        format!("{n}")
    }
}

fn number_value(n: f64) -> Value {
    if n.fract() == 0.0 && n.abs() <= MAX_SAFE {
        Value::from(n as i64)
    } else {
        Number::from_f64(n).map_or(Value::Null, Value::Number)
    }
}

fn check_num(spec: &Num, v: &Value, env: &Env, path: &[String], issues: &mut Vec<Issue>) -> Option<Value> {
    let Some(n) = v.as_f64().filter(|_| v.is_number()) else {
        wrong_type("number", v, path, issues);
        return None;
    };
    let before = issues.len();
    if spec.int {
        if n.fract() != 0.0 {
            push_aborting(issues, path, "Invalid input: expected int, received number");
            return None;
        }
        if n > MAX_SAFE {
            push(issues, path, format!("Too big: expected int to be <={}", js_num(MAX_SAFE)));
        } else if n < -MAX_SAFE {
            push(issues, path, format!("Too small: expected int to be >={}", js_num(-MAX_SAFE)));
        }
    }
    if spec.positive && n <= 0.0 {
        push(issues, path, "Too small: expected number to be >0");
    }
    if let Some(min) = spec.min.filter(|m| n < *m) {
        push(issues, path, format!("Too small: expected number to be >={}", js_num(min)));
    }
    if let Some(max) = spec.max.filter(|m| n > *m) {
        push(issues, path, format!("Too big: expected number to be <={}", js_num(max)));
    }
    if let Some((ok, message)) = spec.check {
        if !ok(env, n) {
            push(issues, path, message);
        }
    }
    (issues.len() == before).then(|| number_value(n))
}

fn array_length_issues(spec: &Array, len: usize, path: &[String], issues: &mut Vec<Issue>) {
    if let Some((_, message)) = spec.min.filter(|(m, _)| len < *m) {
        push(issues, path, message);
    }
    if let Some(max) = spec.max.filter(|m| len > *m) {
        push(issues, path, format!("Too big: expected array to have <={max} items"));
    }
}

fn check_array(spec: &Array, v: &Value, env: &Env, inf: &Infinities, path: &mut Vec<String>, issues: &mut Vec<Issue>) -> Option<Value> {
    let Some(items) = v.as_array() else {
        wrong_type("array", v, path, issues);
        // zod's length checks still read `.length` of a wrong-typed value that has one (a string).
        if let Some(len) = v.as_str().map(js_length) {
            array_length_issues(spec, len, path, issues);
        }
        return None;
    };
    let before = issues.len();
    let mut out = Vec::with_capacity(items.len());
    for (i, item) in items.iter().enumerate() {
        path.push(i.to_string());
        let checked = check(&spec.item, item, env, inf, path, issues);
        path.pop();
        out.extend(checked);
    }
    // zod: items first, then the length checks (they run even after an aborting item issue), then refinements,
    // which only an aborting issue skips. A length issue carries `continue: true`, so it does not skip them.
    let aborted = issues[before..].iter().any(|i| i.aborting);
    array_length_issues(spec, items.len(), path, issues);
    if !aborted {
        if let Some(extra) = spec.extra {
            extra(items).into_iter().for_each(|m| push(issues, path, m));
        }
    }
    (issues.len() == before).then_some(Value::Array(out))
}

fn check_object(
    fields: &[Field],
    v: &Value,
    env: &Env,
    inf: &Infinities,
    path: &mut Vec<String>,
    issues: &mut Vec<Issue>,
) -> Option<Value> {
    let Some(map) = v.as_object() else {
        wrong_type("object", v, path, issues);
        return None;
    };
    let before = issues.len();
    let mut out = Map::new();
    for field in fields {
        path.push(field.key.to_owned());
        match map.get(field.key) {
            None if field.required => {
                push_aborting(issues, path, format!("Invalid input: expected {}, received undefined", expected(&field.spec)))
            }
            None => {}
            Some(Value::Null) if field.nullable && inf.at(path.as_slice()).is_none() => {
                out.insert(field.key.to_owned(), Value::Null);
            }
            Some(value) => {
                if let Some(checked) = check(&field.spec, value, env, inf, path, issues) {
                    out.insert(field.key.to_owned(), checked);
                }
            }
        }
        path.pop();
    }
    // zod's key loop skips an own `__proto__` key altogether, so it is never unrecognized.
    let unknown: Vec<String> = js_key_order(map.keys())
        .into_iter()
        .filter(|k| k.as_str() != "__proto__" && !fields.iter().any(|f| f.key == k.as_str()))
        .map(|k| json_quote(k))
        .collect();
    match unknown.as_slice() {
        [] => {}
        [one] => push_aborting(issues, path, format!("Unrecognized key: {one}")),
        many => push_aborting(issues, path, format!("Unrecognized keys: {}", many.join(", "))),
    }
    (issues.len() == before).then_some(Value::Object(out))
}

/// The text as a JSON string literal, which is how zod prints a key in a message.
pub fn json_quote(text: &str) -> String {
    serde_json::to_string(text).unwrap_or_else(|_| format!("\"{text}\""))
}

/// A `null` body validates as an empty one, as `raw ?? {}` does; a body that is itself a number too large for a double is not null.
pub fn empty_if_null(raw: &Value) -> Value {
    empty_if_null_with(raw, &Infinities::default())
}

pub fn empty_if_null_with(raw: &Value, infinities: &Infinities) -> Value {
    if raw.is_null() && infinities.at::<&str>(&[]).is_none() {
        Value::Object(Map::new())
    } else {
        raw.clone()
    }
}

fn check_record(item: &Spec, v: &Value, env: &Env, inf: &Infinities, path: &mut Vec<String>, issues: &mut Vec<Issue>) -> Option<Value> {
    let Some(map) = v.as_object() else {
        wrong_type("record", v, path, issues);
        return None;
    };
    if map.contains_key("__proto__") {
        push_aborting(issues, path, "'__proto__' is not a valid key here");
        return None;
    }
    let before = issues.len();
    let mut out = Map::new();
    for key in js_key_order(map.keys()) {
        path.push(key.clone());
        let checked = check(item, &map[key], env, inf, path, issues);
        path.pop();
        out.extend(checked.map(|c| (key.clone(), c)));
    }
    (issues.len() == before).then_some(Value::Object(out))
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn run(spec: &Spec, input: Value) -> Result<Value, String> {
        validate(spec, &input, &Env { daemon_port: 0, home: "/home/u".into(), windows: false })
    }

    fn sample() -> Spec {
        Spec::Object(vec![
            opt("n", int(Some(1.0), Some(100.0))),
            opt("s", Spec::Str(Str { trim: true, min: Some(1), ..string() })),
            req("r", Spec::Bool),
        ])
    }

    #[test]
    fn output_follows_the_schema_key_order_and_trims() {
        let out = run(&sample(), json!({"s": " a ", "r": true, "n": 3.0})).unwrap();
        assert_eq!(serde_json::to_string(&out).unwrap(), r#"{"n":3,"s":"a","r":true}"#);
    }

    #[test]
    fn issues_come_in_shape_order_then_the_unknown_keys() {
        let err = run(&sample(), json!({"x": 1, "n": 0, "y": 2})).unwrap_err();
        assert_eq!(
            err,
            "n: Too small: expected number to be >=1; r: Invalid input: expected boolean, received undefined; (root): Unrecognized keys: \"x\", \"y\""
        );
    }

    #[test]
    fn a_non_integer_stops_the_number_checks_and_an_unsafe_one_reports_the_int_bound_first() {
        let spec = Spec::Object(vec![opt("n", int(Some(1.0), Some(100.0)))]);
        assert_eq!(run(&spec, json!({"n": 0.5})).unwrap_err(), "n: Invalid input: expected int, received number");
        assert_eq!(
            run(&spec, json!({"n": 1e300})).unwrap_err(),
            "n: Too big: expected int to be <=9007199254740991; n: Too big: expected number to be <=100"
        );
    }

    /// A number too large for a double is `Infinity` to zod: refused wherever a type is expected, a nullable member does not take it for `null`,
    /// and the issue sits at its own path; an enum member answers as for any non-option.
    #[test]
    fn a_number_too_large_for_a_double_is_refused_by_every_spec_and_is_never_a_null() {
        use crate::number::Sign;
        let spec = Spec::Object(vec![
            opt("n", int(None, None)).nullable(),
            opt("s", Spec::Str(string())),
            opt("b", Spec::Bool),
            opt("e", Spec::Enum(&["x", "y"], None)),
            opt("a", Spec::Array(array_of(Spec::Bool))),
            opt("o", Spec::Object(vec![opt("m", int(None, None))])),
        ]);
        let input = json!({"n": null, "s": null, "b": null, "e": null, "a": [null], "o": {"m": null}});
        let env = Env { daemon_port: 0, home: "/home/u".into(), windows: false };
        let mut found = Infinities::default();
        let paths: [&[&str]; 6] = [&["n"], &["s"], &["b"], &["e"], &["a", "0"], &["o", "m"]];
        for path in paths {
            found.record(path.iter().map(|k| (*k).to_owned()).collect(), Sign::Positive);
        }
        assert_eq!(
            validate_with(&spec, &input, &env, &found).unwrap_err(),
            "n: Invalid input: expected number, received number; s: Invalid input: expected string, received number; \
             b: Invalid input: expected boolean, received number; e: Invalid option: expected one of \"x\"|\"y\"; \
             a.0: Invalid input: expected boolean, received number; o.m: Invalid input: expected number, received number"
        );
        assert_eq!(
            validate_with(&spec, &json!({"n": null}), &env, &Infinities::default()).unwrap(),
            json!({"n": null}),
            "a real null still passes"
        );
        let mut root = Infinities::default();
        root.record(Vec::new(), Sign::Negative);
        assert_eq!(empty_if_null_with(&Value::Null, &Infinities::default()), json!({}), "a null body is the empty one");
        assert_eq!(empty_if_null_with(&Value::Null, &root), Value::Null, "a body that is an overflow is not null");
        assert_eq!(validate_with(&spec, &Value::Null, &env, &root).unwrap_err(), "(root): Invalid input: expected object, received number");
    }

    #[test]
    fn null_is_a_type_error_unless_the_field_is_nullable() {
        let plain = Spec::Object(vec![opt("n", int(None, None))]);
        assert_eq!(run(&plain, json!({"n": null})).unwrap_err(), "n: Invalid input: expected number, received null");
        let nullable = Spec::Object(vec![opt("n", int(None, None)).nullable()]);
        assert_eq!(run(&nullable, json!({"n": null})).unwrap(), json!({"n": null}));
    }

    #[test]
    fn the_root_is_named_and_a_record_refuses_a_raw_proto_key() {
        assert_eq!(run(&sample(), json!([])).unwrap_err(), "(root): Invalid input: expected object, received array");
        let rec = Spec::Record(Box::new(Spec::Str(string())));
        let raw: Value = serde_json::from_str(r#"{"__proto__":"x"}"#).unwrap();
        assert_eq!(run(&rec, raw).unwrap_err(), "(root): '__proto__' is not a valid key here");
        assert_eq!(run(&rec, json!({"a": 1})).unwrap_err(), "a: Invalid input: expected string, received number");
    }

    #[test]
    fn a_proto_key_is_skipped_by_a_strict_object_and_keys_follow_js_order() {
        let raw: Value = serde_json::from_str(r#"{"__proto__":{"x":1},"b":1}"#).unwrap();
        assert_eq!(
            run(&sample(), raw).unwrap_err(),
            "r: Invalid input: expected boolean, received undefined; (root): Unrecognized key: \"b\""
        );
        let raw: Value = serde_json::from_str(r#"{"r":true,"__proto__":1}"#).unwrap();
        assert_eq!(run(&sample(), raw).unwrap(), json!({"r": true}));
        let err = run(&sample(), serde_json::from_str(r#"{"r":true,"b":1,"2":1,"1":1}"#).unwrap()).unwrap_err();
        assert_eq!(err, "(root): Unrecognized keys: \"1\", \"2\", \"b\"");
        let rec = Spec::Record(Box::new(Spec::Str(string())));
        let out = run(&rec, serde_json::from_str(r#"{"b":"x","1":"y"}"#).unwrap()).unwrap();
        assert_eq!(serde_json::to_string(&out).unwrap(), r#"{"1":"y","b":"x"}"#);
    }

    #[test]
    fn url_is_trimmed_before_parsing_and_stored_trimmed() {
        let spec = Spec::Str(Str { url: true, ..string() });
        assert_eq!(run(&spec, json!(" \u{feff}https://a.b/x\u{2028}")).unwrap(), json!("https://a.b/x"));
        assert_eq!(run(&spec, json!(" nope ")).unwrap_err(), "(root): Invalid URL");
    }

    #[test]
    fn array_length_issues_follow_the_items_and_survive_an_aborting_item() {
        let array = Spec::Array(Array { max: Some(1), extra: Some(|_| vec!["extra".to_owned()]), ..array_of(Spec::Bool) });
        assert_eq!(
            run(&array, json!([1, true])).unwrap_err(),
            "0: Invalid input: expected boolean, received number; (root): Too big: expected array to have <=1 items"
        );
        assert_eq!(run(&array, json!([true, true])).unwrap_err(), "(root): Too big: expected array to have <=1 items; (root): extra");
    }

    #[test]
    fn a_non_integer_item_aborts_the_array_refinement() {
        let array = Spec::Array(Array { extra: Some(|_| vec!["extra".to_owned()]), ..array_of(int(None, None)) });
        assert_eq!(run(&array, json!([0.5])).unwrap_err(), "0: Invalid input: expected int, received number");
        assert_eq!(run(&array, json!([1e300])).unwrap_err(), "0: Too big: expected int to be <=9007199254740991; (root): extra");
    }

    #[test]
    fn a_plain_item_check_issue_does_not_skip_the_array_refinement() {
        let item = Spec::Str(Str { min: Some(2), ..string() });
        let array = Spec::Array(Array { extra: Some(|_| vec!["extra".to_owned()]), ..array_of(item) });
        assert_eq!(run(&array, json!(["a"])).unwrap_err(), "0: Too small: expected string to have >=2 characters; (root): extra");
    }

    #[test]
    fn an_array_extra_check_waits_for_clean_items() {
        let array = Spec::Array(Array { extra: Some(|items| vec![format!("{} items", items.len())]), ..array_of(Spec::Bool) });
        assert_eq!(run(&array, json!([true])).unwrap_err(), "(root): 1 items");
        assert_eq!(run(&array, json!([1])).unwrap_err(), "0: Invalid input: expected boolean, received number");
    }
}
