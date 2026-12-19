//! A string that must never reach a log: its `Debug` prints a mask. Used for the stored secret columns (a connection's
//! ciphertext, a key's salt and hash), so a derived `Debug` on a struct holding one cannot leak it.

use std::fmt;

#[derive(Clone, PartialEq, Eq, Default)]
pub struct Secret(String);

impl Secret {
    /// The only way to read it; call sites are the ones that write it to a column or compare it.
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl From<String> for Secret {
    fn from(s: String) -> Self {
        Self(s)
    }
}

impl From<&str> for Secret {
    fn from(s: &str) -> Self {
        Self(s.to_owned())
    }
}

impl fmt::Debug for Secret {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("<redacted>")
    }
}

/// The probe could not be answered.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ProbeFailed;

/// Does any stored row already hold envelope ciphertext? `encrypt_secret` asks it before it may create the key: sealing new rows under
/// a fresh key while old rows stay sealed under the lost one would strand them. Required on every encrypt call, so a new encrypt site
/// cannot compile without answering it. @decision 6ad95cfe
pub trait SealedProbe {
    fn has_sealed_secret_rows(&self) -> Result<bool, ProbeFailed>;
}

#[cfg(test)]
mod tests {
    use super::Secret;

    #[test]
    fn debug_never_shows_the_value_even_nested_in_a_derived_debug() {
        #[derive(Debug)]
        struct Holder {
            _secret: Option<Secret>,
        }
        let shown = format!("{:?} {:#?}", Holder { _secret: Some("hunter2".into()) }, Secret::from("hunter2"));
        assert!(!shown.contains("hunter2"), "{shown}");
        assert!(shown.contains("<redacted>"));
        assert_eq!(Secret::from("x").as_str(), "x");
    }
}
