//! Whether a start runs the explicit-role grant-carryover check, and who may vouch for skipping it. TS: `resolveAgentSpawn`'s
//! `spawnHumanAuthorized` and `skipGrantCarryoverCheck` options (sessions/service.ts:3988), decision acd3c688. The reference passes two booleans; here
//! the human authority is a token with two named constructors. That is parity with the reference's bool plus a greppable name for every place a human
//! is asserted: it does not stop a caller that calls a constructor it should not.

/// Proof that a human started this session: the human-REST session start, or a schedule whose own `createdBy` is `human`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct HumanAuthority(());

impl HumanAuthority {
    /// For the one human-REST session-start route (`session_routes::start`, TS server.ts:7129) and no other caller. `pub` only because the crate is
    /// the top layer; the private field means the token cannot be written as a literal elsewhere.
    pub fn from_human_rest() -> Self {
        HumanAuthority(())
    }

    /// A schedule's start carries the human's authority only when a human created the schedule (`scheduleCreatedByIsHuman`, scheduler.ts:15). A
    /// legacy schedule with no `createdBy` reads as an agent's (decision acd3c688), so `None` is no authority.
    pub fn from_schedule(created_by: Option<&str>) -> Option<Self> {
        (created_by == Some("human")).then_some(HumanAuthority(()))
    }
}

/// A start that re-derives an EXISTING row's already pinned role, never a fresh mint.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExistingRow {
    /// service.ts:5293.
    Resume,
    /// service.ts:17864; a recycle carries every forbidden-key field forward from the old row, never from this re-resolve.
    Recycle,
}

/// The default is to enforce: a caller has to name why it does not.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum GrantCheck {
    #[default]
    Enforce,
    ExistingRow(ExistingRow),
    HumanAuthorized(HumanAuthority),
}

impl GrantCheck {
    pub fn is_enforced(self) -> bool {
        matches!(self, GrantCheck::Enforce)
    }

    /// A fresh session mint, as opposed to a re-derivation for a row that already exists. Only a mint is refused a codex harness or the assistant
    /// role here: a resume and a worker recycle read their harness from the row (and a recycle also its `model`, service.ts:18105) and take the
    /// rest from the resolution (service.ts:5373, :18107), so the CALLER of an `ExistingRow` start refuses a row it cannot run. A manager or lead
    /// recycle re-resolves the harness (card 8d4b4433) and is safe only because those roles' transcript-root forcing keeps codex off them.
    pub fn is_fresh_mint(self) -> bool {
        !matches!(self, GrantCheck::ExistingRow(_))
    }
}
