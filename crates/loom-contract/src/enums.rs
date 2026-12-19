//! The string sets the wire carries. Each is open: a stored value outside the TS literals is kept verbatim as `Other`, because TS reads
//! such a value without validating it and a typed read must not fail on a database TS wrote.

use serde::{Deserialize, Deserializer, Serialize, Serializer};

macro_rules! open_enum {
    ($name:ident { $($variant:ident = $literal:literal),* $(,)? }) => {
        #[derive(Debug, Clone, PartialEq, Eq, Hash)]
        pub enum $name {
            $($variant,)*
            Other(String),
        }

        impl $name {
            /// Every literal TS knows, in declaration order.
            pub const VALUES: &'static [&'static str] = &[$($literal),*];

            pub fn as_str(&self) -> &str {
                match self {
                    $(Self::$variant => $literal,)*
                    Self::Other(s) => s,
                }
            }
        }

        impl From<&str> for $name {
            fn from(s: &str) -> Self {
                match s {
                    $($literal => Self::$variant,)*
                    other => Self::Other(other.to_owned()),
                }
            }
        }

        impl Serialize for $name {
            fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
                s.serialize_str(self.as_str())
            }
        }

        impl<'de> Deserialize<'de> for $name {
            fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
                String::deserialize(d).map(|s| Self::from(s.as_str()))
            }
        }
    };
}

open_enum!(ProcessState { None = "none", Starting = "starting", Live = "live", Exited = "exited" });
open_enum!(Resumability { Unknown = "unknown", Resumable = "resumable", Dead = "dead" });
open_enum!(SessionRole {
    Manager = "manager",
    Worker = "worker",
    Platform = "platform",
    Auditor = "auditor",
    Setup = "setup",
    WorkspaceAuditor = "workspace-auditor",
    Run = "run",
    Assistant = "assistant",
});
open_enum!(ColumnRole {
    Intake = "intake",
    DefaultLanding = "defaultLanding",
    WorkReady = "workReady",
    Active = "active",
    Review = "review",
    Parked = "parked",
    Terminal = "terminal",
    MergeLanding = "mergeLanding",
});
open_enum!(ConnectionAuthScheme { ApiKey = "api-key", Bearer = "bearer", Oauth2 = "oauth2", Ssh = "ssh" });
open_enum!(KeyStatus { Active = "active", Paused = "paused", Revoked = "revoked" });
open_enum!(SuggestionStatus { Pending = "pending", Adopted = "adopted", Dismissed = "dismissed" });
open_enum!(Harness { Claude = "claude", Codex = "codex" });
open_enum!(HarnessScope { Workers = "workers", Fleet = "fleet" });
open_enum!(OnOff { On = "on", Off = "off" });
open_enum!(ChatScope { Dm = "dm", Group = "group" });
open_enum!(MessageAuthor { User = "user", Companion = "companion" });
open_enum!(PermissionMode { Default = "default", AcceptEdits = "acceptEdits", Plan = "plan", BypassPermissions = "bypassPermissions" });

impl SessionRole {
    /// Whether a session of this role mounts the task tools: every role but `run`, and a session with no role (`mountsTaskMcp`, shared types.ts:559).
    /// The one predicate: the spawn's mount list and the store's per-session identity read both ask it (decision c2ccc4b0).
    pub fn mounts_task_mcp(role: Option<&SessionRole>) -> bool {
        role != Some(&SessionRole::Run)
    }

    /// A role whose stdin its manager owns, so a human-prompt tool could only ever hang it. An unknown role is not driven.
    pub fn is_loom_driven(&self) -> bool {
        matches!(self, Self::Worker | Self::Setup | Self::Auditor | Self::WorkspaceAuditor | Self::Run | Self::Assistant)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn wire<T: Serialize>(v: &T) -> String {
        serde_json::to_string(v).unwrap_or_default().trim_matches('"').to_owned()
    }

    fn read<T: for<'de> Deserialize<'de>>(literal: &str) -> Option<T> {
        serde_json::from_str(&format!("\"{literal}\"")).ok()
    }

    #[test]
    fn every_variant_serializes_to_its_ts_literal_and_reads_back() {
        let roles = [
            (SessionRole::Manager, "manager"),
            (SessionRole::Worker, "worker"),
            (SessionRole::Platform, "platform"),
            (SessionRole::Auditor, "auditor"),
            (SessionRole::Setup, "setup"),
            (SessionRole::WorkspaceAuditor, "workspace-auditor"),
            (SessionRole::Run, "run"),
            (SessionRole::Assistant, "assistant"),
        ];
        for (role, literal) in roles {
            assert_eq!(wire(&role), literal);
            assert_eq!(read::<SessionRole>(literal), Some(role));
        }
        let columns = ["intake", "defaultLanding", "workReady", "active", "review", "parked", "terminal", "mergeLanding"];
        for literal in columns {
            assert!(!matches!(read::<ColumnRole>(literal), Some(ColumnRole::Other(_)) | None), "{literal}");
        }
        let states = ["none", "starting", "live", "exited"];
        assert!(states.iter().all(|l| !matches!(read::<ProcessState>(l), Some(ProcessState::Other(_)) | None)));
        assert_eq!(wire(&PermissionMode::AcceptEdits), "acceptEdits");
        assert_eq!(wire(&PermissionMode::BypassPermissions), "bypassPermissions");
        assert_eq!(wire(&OnOff::Off), "off");
        assert_eq!(wire(&Harness::Codex), "codex");
        assert_eq!(wire(&HarnessScope::Fleet), "fleet");
        assert_eq!(wire(&Resumability::Resumable), "resumable");
    }

    #[test]
    fn only_a_run_session_mounts_no_task_tools() {
        assert!(!SessionRole::mounts_task_mcp(Some(&SessionRole::Run)));
        assert!(!SessionRole::mounts_task_mcp(Some(&SessionRole::from("run"))));
        assert!(SessionRole::mounts_task_mcp(None));
        for literal in SessionRole::VALUES.iter().filter(|literal| **literal != "run") {
            assert!(SessionRole::mounts_task_mcp(Some(&SessionRole::from(*literal))), "{literal}");
        }
        assert!(SessionRole::mounts_task_mcp(Some(&SessionRole::Other("operator".into()))));
    }

    #[test]
    fn an_unknown_literal_is_kept_verbatim_and_never_a_known_variant() {
        assert_eq!(read::<SessionRole>("operator"), Some(SessionRole::Other("operator".into())));
        assert_eq!(wire(&SessionRole::Other("operator".into())), "operator");
        assert_eq!(read::<ProcessState>("Live"), Some(ProcessState::Other("Live".into())));
        assert_eq!(read::<OnOff>("maybe"), Some(OnOff::Other("maybe".into())));
    }

    #[test]
    fn a_non_string_is_refused() {
        assert!(serde_json::from_str::<OnOff>("1").is_err());
        assert!(serde_json::from_str::<OnOff>("null").is_err());
    }

    #[test]
    fn the_loom_driven_roles_are_the_ts_list() {
        let driven = [
            SessionRole::Worker,
            SessionRole::Setup,
            SessionRole::Auditor,
            SessionRole::WorkspaceAuditor,
            SessionRole::Run,
            SessionRole::Assistant,
        ];
        assert!(driven.iter().all(SessionRole::is_loom_driven));
        assert!(!SessionRole::Manager.is_loom_driven());
        assert!(!SessionRole::Platform.is_loom_driven());
        assert!(!SessionRole::Other("operator".into()).is_loom_driven());
    }
}
