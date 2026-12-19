//! Trust witnesses. A caller proves who it is by holding one, and `mint` exists only when its cargo feature is on (a fixture crate that `cargo xtask ci` builds proves it is absent otherwise).
//!
//! Cargo unifies features across one build, so the compiler alone cannot stop a crate from calling `mint` when a sibling enabled the feature. `cargo xtask ci` adds three layers, each with a limit. The feature check requires the enabling crate to be the owner (a dependency's `features` and the crate's own `[features]`); it cannot see a crate that merely inherits a feature another crate enabled. The source scan refuses every `mint` identifier token in a member's own files except `<OwnedWitness>::mint` in that witness's owner, and refuses `#[path]` and `include`, so nothing outside loom-authz may name an item `mint`; it reads text, not types, so it is the only defence downstream of an owner, where unification happens inside a build. Outside this crate it also refuses `as Human`, `as Elevated`, `as Agent` and any item named like a witness, so the owner's `Human::mint` allowance cannot be pointed at another witness. The per-crate `cargo check -p` compiles each direct dependent alone, which exposes an inherited feature only when no other enabler is in that crate's own dependency closure. The scans catch accidental use and every bypass shape found in review, each with a seeded RED; they do not read macro expansions or types, so token-pasting (`paste!`), proc macros, `RUSTFLAGS`/`RUSTC_WRAPPER` in the environment, a `#[path]` produced by a macro and a mint reached under another name through an alias or re-export chain are left to the mandatory Rust Port Reviewer (`docs/rulebook.md`, the threat-model paragraph). These checks run in each P8 card's DoD and its review; wiring them into the merge gate is pending an owner decision.

mod sealed {
    pub trait Sealed<Required> {}
}

/// What a caller must prove to reach a route.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Tier {
    /// Loopback reads that need no credential.
    Public,
    /// The loopback secret as a bearer token, from a loopback peer.
    Human,
    /// A session's own MCP bearer token.
    McpSession,
    /// A loopback peer and no credential: the caller presents a per-session token in its body.
    LoopbackHookToken,
}

/// A caller that presented the loopback secret or a session credential. Not `Clone`: a witness is passed by reference.
///
/// ```compile_fail,E0451
/// let _ = loom_authz::Human(());
/// ```
///
/// ```compile_fail,E0599
/// let human: loom_authz::Human = loom_authz::Human::default();
/// ```
#[derive(Debug)]
pub struct Human(());

/// An agent session whose surface carries the elevated tools (the Platform Lead).
///
/// ```compile_fail,E0451
/// let _ = loom_authz::Elevated(());
/// ```
#[derive(Debug)]
pub struct Elevated(());

/// An ordinary agent session, past its role check.
///
/// ```compile_fail,E0451
/// let _ = loom_authz::Agent(());
/// ```
#[derive(Debug)]
pub struct Agent(());

/// `Self` is at least as strong as `Required`. Sealed: the only implementations are the ones below, so a service function that takes `&impl Authorizes<Agent>` accepts every witness and one that takes `&Human` accepts only a human.
///
/// ```compile_fail,E0277
/// struct Stranger;
/// fn needs_agent(_: &impl loom_authz::Authorizes<loom_authz::Agent>) {}
/// needs_agent(&Stranger);
/// ```
pub trait Authorizes<Required>: sealed::Sealed<Required> {}

macro_rules! authorizes {
    ($($witness:ty => $($required:ty),+;)+) => {$($(
        impl sealed::Sealed<$required> for $witness {}
        impl Authorizes<$required> for $witness {}
    )+)+};
}

authorizes! {
    Human => Human, Elevated, Agent;
    Elevated => Elevated, Agent;
    Agent => Agent;
}

macro_rules! mint {
    ($witness:ident, $feature:literal) => {
        #[cfg(any(test, feature = $feature))]
        impl $witness {
            /// The only way to build this witness; call it after the check it stands for.
            #[must_use]
            pub fn mint() -> Self {
                Self(())
            }
        }
    };
}

mint!(Human, "mint-human");
mint!(Elevated, "mint-elevated");
mint!(Agent, "mint-agent");

#[cfg(test)]
mod tests {
    use super::*;

    fn needs_agent(_: &impl Authorizes<Agent>) {}
    fn needs_elevated(_: &impl Authorizes<Elevated>) {}
    fn needs_human(_: &impl Authorizes<Human>) {}

    #[test]
    fn a_stronger_witness_satisfies_a_weaker_requirement() {
        let (human, elevated, agent) = (Human::mint(), Elevated::mint(), Agent::mint());
        needs_agent(&human);
        needs_agent(&elevated);
        needs_agent(&agent);
        needs_elevated(&human);
        needs_elevated(&elevated);
        needs_human(&human);
    }
}
