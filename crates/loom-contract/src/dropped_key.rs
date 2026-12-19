//! The part of an env-var name that is safe to log.

/// The part of a dropped key that is safe to log: a name holding `=` or NUL may be a pasted `NAME=secret`, so only what precedes it is kept.
/// A caller formats the result with `{:?}`, so a newline inside a key cannot forge a log line.
pub fn loggable_dropped_key(key: &str) -> String {
    match key.find(['=', '\0']) {
        Some(at) => format!("{}=<…>", &key[..at]),
        None if key.is_empty() => "<empty name>".to_owned(),
        None => key.to_owned(),
    }
}

#[cfg(test)]
mod tests {
    use super::loggable_dropped_key;

    #[test]
    fn a_pasted_assignment_is_cut_at_its_equals_sign() {
        assert_eq!(loggable_dropped_key("NAME=secret"), "NAME=<…>");
        assert_eq!(loggable_dropped_key("NAME\0secret"), "NAME=<…>");
        assert_eq!(loggable_dropped_key("=secret"), "=<…>");
    }

    #[test]
    fn a_plain_or_empty_name_is_kept_or_labelled() {
        assert_eq!(loggable_dropped_key("API_TOKEN"), "API_TOKEN");
        assert_eq!(loggable_dropped_key(""), "<empty name>");
    }
}
