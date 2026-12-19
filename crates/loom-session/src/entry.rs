/// The text a drained run puts between two members (TS `DRAIN_SEPARATOR`).
pub const DRAIN_SEPARATOR: &str = "\n\n────────\n\n";
/// [`DRAIN_SEPARATOR`] in JavaScript `.length` units (2 + 8 + 2).
pub const DRAIN_SEPARATOR_LEN: usize = 12;

/// The fixed sender of the web composer; unlike the literal `"system"` it is a real identity and coalesces.
pub const HUMAN_COMPOSER_SENDER_ID: &str = "loom-human-composer";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    /// A Loom operational nudge.
    Warning,
    /// A message authored by an agent or a human to the recipient.
    Agent,
}

/// One queued message, reduced to what the drain decides on.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Entry {
    pub kind: Kind,
    /// [`route_key_of`] of the entry's route; every route-less entry shares the empty key.
    pub route_key: String,
    /// Already passed through [`sender_identity`] (build the entry with [`Entry::new`]); `None` never matches another `None`.
    pub sender_id: Option<String>,
    pub proactive: bool,
    /// Set on an entry requeued by a give-up; it never joins a coalesced run.
    pub give_up_gen: Option<u64>,
    /// Epoch ms until which a requeued entry may not drain.
    pub give_up_held_until_ms: Option<u64>,
    /// What this entry adds to the written turn: TS `projectedWrittenLength(m, live.submitGeneration)` (`pty/host.ts` 1177), which is
    /// `annotatedMessageText(m, currentGen).length` (1155, the definition) in UTF-16 code units.
    /// The caller computes it at PLAN time with the `submitGeneration` before the submit increments it (the plan's calls are at 13444, 13455 and
    /// 13457, the write is `joinSubmittedText` at 13544, the increment `++live.submitGeneration` at 13833), and again on every `plan_drain` call;
    /// it is never cached at enqueue (card f41d6617), because the annotations change as the generation advances.
    pub written_len: usize,
    /// How many times an arrival has pushed this entry back.
    pub leapfrog_count: usize,
}

impl Entry {
    /// A fresh entry on no route with no hold. The sender passes through [`sender_identity`] here (TS applies it inside `enqueueStdin`,
    /// `pty/host.ts` 11704; decision 6439c51f). The fields are `pub`, so a struct literal that sets `sender_id` directly skips the mapping: building
    /// through this constructor is the caller's obligation.
    pub fn new(kind: Kind, sender: Option<&str>, written_len: usize) -> Self {
        Self {
            kind,
            route_key: String::new(),
            sender_id: sender_identity(sender).map(str::to_string),
            proactive: false,
            give_up_gen: None,
            give_up_held_until_ms: None,
            written_len,
            leapfrog_count: 0,
        }
    }

    pub fn is_give_up_held(&self, now_ms: u64) -> bool {
        self.give_up_held_until_ms.is_some_and(|until| now_ms < until)
    }

    /// Whether `next` may share a turn with `self` as a same-sender agent run: both agent messages, from one real sender, on one route, with one
    /// `proactive` flag. The drain and the enqueue reorder both ask this, so they cannot drift apart.
    pub fn continues_run_with(&self, next: &Entry) -> bool {
        self.kind == Kind::Agent
            && next.kind == Kind::Agent
            && self.sender_id.is_some()
            && self.sender_id == next.sender_id
            && self.route_key == next.route_key
            && self.proactive == next.proactive
    }
}

/// A queue member the planners read: the actor's slot, or a bare [`Entry`]. The planners take a slice of these, so the actor lends them its one
/// queue instead of building a second one for them.
pub trait QueueSlot {
    fn entry(&self) -> &Entry;
    fn entry_mut(&mut self) -> &mut Entry;
}

impl QueueSlot for Entry {
    fn entry(&self) -> &Entry {
        self
    }

    fn entry_mut(&mut self) -> &mut Entry {
        self
    }
}

/// The coalescing key of a route: NUL-joined so a channel and a chat id cannot run together; no route is the empty key.
pub fn route_key_of(route: Option<(&str, &str)>) -> String {
    route.map_or_else(String::new, |(channel, chat_id)| format!("{channel}\0{chat_id}"))
}

/// The literal `"system"` sentinel carries no identity, so two system nudges never coalesce; anything else passes through.
pub fn sender_identity(sender: Option<&str>) -> Option<&str> {
    sender.filter(|s| *s != "system")
}

/// Whether an exhausted context holds this sender's messages back: every sender except the human composer, whose submit is the recovery
/// (decision 5f825506). The enqueue gate and the drain's composer scan both ask this, so they cannot drift apart.
pub fn exhaustion_hold_applies_to(sender_id: Option<&str>) -> bool {
    sender_id != Some(HUMAN_COMPOSER_SENDER_ID)
}

/// JavaScript `String.length`: UTF-16 code units, which is what the byte bound counts.
pub fn utf16_len(text: &str) -> usize {
    text.encode_utf16().count()
}

#[cfg(test)]
pub(crate) mod testing {
    use super::{Entry, Kind};

    pub(crate) fn entry(kind: Kind, sender: Option<&str>, written_len: usize) -> Entry {
        Entry::new(kind, sender, written_len)
    }

    /// A warning that carries a real sender, so only its kind (not a missing sender) can keep it out of an agent run.
    pub(crate) fn warning_from(sender: &str) -> Entry {
        entry(Kind::Warning, Some(sender), 10)
    }

    pub(crate) fn agent(sender: &str) -> Entry {
        entry(Kind::Agent, Some(sender), 10)
    }

    pub(crate) fn warning() -> Entry {
        entry(Kind::Warning, None, 10)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// TS system-sentinel-sender-no-coalesce.mjs (A)/(C): the literal "system" sender is null-mapped; (B): a real sender id passes through.
    #[test]
    fn only_the_literal_system_sender_loses_its_identity() {
        assert_eq!(sender_identity(Some("system")), None);
        assert_eq!(sender_identity(Some("worker-1")), Some("worker-1"));
        assert_eq!(sender_identity(Some(HUMAN_COMPOSER_SENDER_ID)), Some(HUMAN_COMPOSER_SENDER_ID));
        assert_eq!(sender_identity(None), None);
    }

    /// Decision 6439c51f (TS `enqueueStdin`, host.ts:11704): building an entry applies the mapping, so a "system" sender never gets an identity.
    #[test]
    fn a_new_entry_maps_the_system_sender_to_no_identity() {
        assert_eq!(Entry::new(Kind::Agent, Some("system"), 1).sender_id, None);
        assert_eq!(Entry::new(Kind::Agent, Some("worker"), 1).sender_id.as_deref(), Some("worker"));
    }

    /// TS `routeKeyOf` (host.ts:1187): no route is the empty key, a route is channel NUL chat id.
    #[test]
    fn a_route_key_joins_channel_and_chat_with_a_nul_and_no_route_is_empty() {
        assert_eq!(route_key_of(None), "");
        assert_eq!(route_key_of(Some(("tg", "42"))), "tg\u{0}42");
        assert_ne!(route_key_of(Some(("", ""))), route_key_of(None));
    }

    /// The byte bound counts what JavaScript's `.length` counts: an astral character is two units.
    #[test]
    fn the_separator_length_is_its_utf16_length() {
        assert_eq!(utf16_len(DRAIN_SEPARATOR), DRAIN_SEPARATOR_LEN);
    }

    #[test]
    fn only_the_human_composer_escapes_the_exhaustion_hold() {
        assert!(!exhaustion_hold_applies_to(Some(HUMAN_COMPOSER_SENDER_ID)));
        assert!(exhaustion_hold_applies_to(Some("worker")));
        assert!(exhaustion_hold_applies_to(None));
    }

    #[test]
    fn the_length_is_counted_in_utf16_code_units() {
        assert_eq!(utf16_len("abc"), 3);
        assert_eq!(utf16_len("\u{1F600}"), 2);
        assert_eq!(utf16_len("\u{e9}"), 1);
    }
}
