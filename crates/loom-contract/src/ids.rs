//! Typed ids: each is a string on the wire (`serde(transparent)`) and a distinct type in Rust.

use std::fmt;

use serde::{Deserialize, Serialize};

macro_rules! string_id {
    ($($name:ident),* $(,)?) => {$(
        #[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
        #[serde(transparent)]
        pub struct $name(pub String);

        impl $name {
            pub fn as_str(&self) -> &str {
                &self.0
            }
        }

        impl From<String> for $name {
            fn from(s: String) -> Self {
                Self(s)
            }
        }

        impl From<&str> for $name {
            fn from(s: &str) -> Self {
                Self(s.to_owned())
            }
        }

        impl fmt::Display for $name {
            fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str(&self.0)
            }
        }
    )*};
}

string_id!(ProjectId, AgentId, SessionId, TaskId, ProfileId, ApiKeyId, RunId);

#[cfg(test)]
mod tests {
    use super::{ProjectId, TaskId};

    #[test]
    fn an_id_is_a_bare_string_on_the_wire() {
        let id = TaskId::from("35131caa");
        assert_eq!(serde_json::to_string(&id).unwrap_or_default(), r#""35131caa""#);
        assert_eq!(serde_json::from_str::<TaskId>(r#""35131caa""#).ok(), Some(id.clone()));
        assert_eq!(id.to_string(), "35131caa");
        assert_eq!(id.as_str(), "35131caa");
    }

    #[test]
    fn a_non_string_is_not_an_id() {
        assert!(serde_json::from_str::<ProjectId>("5").is_err());
    }
}
