//! The one classification every crate error maps through; only the edges turn it into a status or an MCP result.

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ErrorKind {
    /// An expected domain outcome with a stable reason code.
    Refusal(&'static str),
    NotFound,
    /// The request is valid but the current state forbids it.
    Conflict,
    Forbidden,
    Invalid,
    /// Valid input the slice does not implement yet; never answered with a guess.
    Unsupported,
    Cancelled,
    Fault,
}

pub trait Classify {
    fn kind(&self) -> ErrorKind;
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Wrapped(Option<&'static str>);
    impl Classify for Wrapped {
        fn kind(&self) -> ErrorKind {
            self.0.map_or(ErrorKind::Fault, ErrorKind::Refusal)
        }
    }

    #[test]
    fn a_refusal_keeps_its_code_and_differs_from_a_fault_and_from_another_code() {
        assert_eq!(Wrapped(Some("a")).kind(), ErrorKind::Refusal("a"));
        assert_ne!(Wrapped(Some("a")).kind(), ErrorKind::Refusal("b"));
        assert_ne!(Wrapped(Some("a")).kind(), Wrapped(None).kind());
    }
}
