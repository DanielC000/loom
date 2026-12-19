//! A JSON field that is absent, `null` or a value, three states a plain `Option` cannot tell apart.
//!
//! Declare the field `#[serde(default, skip_serializing_if = "Maybe::is_absent")]`; without `default` an absent key fails to read.

use serde::{Deserialize, Deserializer, Serialize, Serializer};

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub enum Maybe<T> {
    #[default]
    Absent,
    Null,
    Value(T),
}

impl<T> Maybe<T> {
    pub fn is_absent(&self) -> bool {
        matches!(self, Maybe::Absent)
    }

    pub fn map<U>(self, f: impl FnOnce(T) -> U) -> Maybe<U> {
        match self {
            Maybe::Absent => Maybe::Absent,
            Maybe::Null => Maybe::Null,
            Maybe::Value(v) => Maybe::Value(f(v)),
        }
    }

    /// A patch field over the stored value: absent keeps it, `null` clears it, a value replaces it.
    pub fn apply(self, current: Option<T>) -> Option<T> {
        match self {
            Maybe::Absent => current,
            Maybe::Null => None,
            Maybe::Value(v) => Some(v),
        }
    }

    /// `null` and absent both read as no value.
    pub fn into_option(self) -> Option<T> {
        match self {
            Maybe::Value(v) => Some(v),
            Maybe::Absent | Maybe::Null => None,
        }
    }
}

impl<'de, T: Deserialize<'de>> Deserialize<'de> for Maybe<T> {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        Ok(match Option::<T>::deserialize(d)? {
            Some(v) => Maybe::Value(v),
            None => Maybe::Null,
        })
    }
}

impl<T: Serialize> Serialize for Maybe<T> {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        match self {
            Maybe::Value(v) => v.serialize(s),
            Maybe::Absent | Maybe::Null => s.serialize_none(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::Maybe;
    use serde::{Deserialize, Serialize};

    #[derive(Debug, Default, PartialEq, Serialize, Deserialize)]
    struct Body {
        #[serde(default, skip_serializing_if = "Maybe::is_absent")]
        title: Maybe<String>,
    }

    fn read(json: &str) -> Body {
        serde_json::from_str(json).unwrap_or_default()
    }

    #[test]
    fn the_three_states_read_apart() {
        assert_eq!(read("{}").title, Maybe::Absent);
        assert_eq!(read(r#"{"title":null}"#).title, Maybe::Null);
        assert_eq!(read(r#"{"title":"x"}"#).title, Maybe::Value("x".into()));
    }

    #[test]
    fn the_three_states_write_apart() {
        let write = |m| serde_json::to_string(&Body { title: m }).unwrap_or_default();
        assert_eq!(write(Maybe::Absent), "{}");
        assert_eq!(write(Maybe::Null), r#"{"title":null}"#);
        assert_eq!(write(Maybe::Value("x".into())), r#"{"title":"x"}"#);
    }

    #[test]
    fn map_keeps_the_state_and_changes_only_a_value() {
        assert_eq!(Maybe::Value(2).map(|n| n * 2), Maybe::Value(4));
        assert_eq!(Maybe::<i64>::Null.map(|n| n * 2), Maybe::Null);
        assert_eq!(Maybe::<i64>::Absent.map(|n| n * 2), Maybe::Absent);
    }

    #[test]
    fn null_and_absent_both_collapse_to_no_value() {
        assert_eq!(Maybe::<i64>::Null.into_option(), None);
        assert_eq!(Maybe::<i64>::Absent.into_option(), None);
        assert_eq!(Maybe::Value(3).into_option(), Some(3));
    }
}
