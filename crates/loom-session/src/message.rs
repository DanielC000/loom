//! A queued message and the queue slot the actor keeps it in.

use std::cell::OnceCell;
use std::panic::{catch_unwind, AssertUnwindSafe};

use crate::entry::{route_key_of, Entry, Kind, QueueSlot};
use crate::text::annotated_message_text;

type TailFn = Box<dyn Fn() -> Option<String> + Send>;
type OnDeliver = Box<dyn FnOnce() + Send>;

/// The delivery tail and its once-only resolution (decision ea77f71d): the first touch resolves it, a resolver that fails resolves to nothing.
struct Tail {
    resolve: TailFn,
    resolved: OnceCell<Option<String>>,
}

/// One message to deliver as (part of) a turn. The fields a later card needs are public so it builds the message it requeues.
pub struct Queued {
    pub text: String,
    pub kind: Kind,
    /// The sender as the caller names it; [`Entry::new`] maps the literal `"system"` to no identity when the message is queued.
    pub sender: Option<String>,
    pub route: Option<(String, String)>,
    pub proactive: bool,
    /// Stable across re-deliveries of the same message; the root of the possible-duplicate label.
    pub logical_id: String,
    pub minted_at_gen: Option<u64>,
    pub minted_at_wall_ms: Option<i64>,
    /// A message typed by the human into the web composer; refused while a modal holds the screen.
    pub from_human: bool,
    tail: Option<Tail>,
    on_deliver: Option<OnDeliver>,
}

/// The closures (a delivery marker, a tail) have no `Debug`: they show only that they are there. The text is agent and human content and is never
/// printed: only its length.
impl std::fmt::Debug for Queued {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Queued")
            .field("text_len", &self.text.len())
            .field("kind", &self.kind)
            .field("sender", &self.sender)
            .field("route", &self.route)
            .field("logical_id", &self.logical_id)
            .field("durable", &self.is_durable())
            .finish_non_exhaustive()
    }
}

impl Queued {
    pub fn new(text: impl Into<String>, kind: Kind) -> Self {
        Self {
            text: text.into(),
            kind,
            sender: None,
            route: None,
            proactive: false,
            logical_id: String::new(),
            minted_at_gen: None,
            minted_at_wall_ms: None,
            from_human: false,
            tail: None,
            on_deliver: None,
        }
    }

    pub fn from_sender(mut self, sender: &str) -> Self {
        self.sender = Some(sender.to_owned());
        self
    }

    pub fn on_route(mut self, channel: &str, chat_id: &str) -> Self {
        self.route = Some((channel.to_owned(), chat_id.to_owned()));
        self
    }

    /// A durable message carries a delivery marker (its record is resolved when it is handed over); a nudge or a raw human turn has none.
    pub fn is_durable(&self) -> bool {
        self.on_deliver.is_some()
    }

    pub fn on_deliver(mut self, f: impl FnOnce() + Send + 'static) -> Self {
        self.on_deliver = Some(Box::new(f));
        self
    }

    /// `resolveTailAtDelivery`: text appended at the write, resolved once.
    pub fn set_tail(&mut self, resolve: impl Fn() -> Option<String> + Send + 'static) {
        self.tail = Some(Tail { resolve: Box::new(resolve), resolved: OnceCell::new() });
    }

    /// TS `withDeliveryTail`: the text plus its tail, resolving the tail on first touch. It takes `&self` (the resolution is memoised in a cell) so
    /// the drain can ask a queued message for its length while the planner holds the whole queue.
    pub(crate) fn text_with_delivery_tail(&self) -> String {
        let Some(tail) = self.tail.as_ref() else {
            return self.text.clone();
        };
        let resolved = tail.resolved.get_or_init(|| catch_unwind(AssertUnwindSafe(|| (tail.resolve)())).unwrap_or(None));
        match resolved {
            Some(extra) if !extra.is_empty() => format!("{}{extra}", self.text),
            _ => self.text.clone(),
        }
    }

    /// Runs the delivery marker; a marker that fails never breaks the drain (TS swallows it).
    pub(crate) fn fire_on_deliver(&mut self) {
        if let Some(f) = self.on_deliver.take() {
            let _ = catch_unwind(AssertUnwindSafe(f));
        }
    }
}

/// The give-up state a message arrives with (a requeue after a give-up). It is only an input to [`Slot::new`]: once queued, the slot's entry is
/// the one place it lives.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct GiveUp {
    pub(crate) gen: Option<u64>,
    pub(crate) held_until_ms: Option<u64>,
}

/// One queued message: what the actor writes ([`Queued`]) with what the planner reads ([`Entry`]), in one queue so the two cannot drift apart.
/// The entry is built once, here; `written_len` stays 0 because the actor asks for it per plan (`plan_drain_with`), never stores it.
pub(crate) struct Slot {
    entry: Entry,
    pub(crate) message: Queued,
    /// The actor's arrival number, so it can find its own message again after a drain.
    pub(crate) seq: u64,
}

impl Slot {
    pub(crate) fn new(message: Queued, give_up: GiveUp, seq: u64) -> Self {
        let mut entry = Entry::new(message.kind, message.sender.as_deref(), 0);
        entry.route_key = route_key_of(message.route.as_ref().map(|(channel, chat)| (channel.as_str(), chat.as_str())));
        entry.proactive = message.proactive;
        entry.give_up_gen = give_up.gen;
        entry.give_up_held_until_ms = give_up.held_until_ms;
        Self { entry, message, seq }
    }

    /// What this message writes at submit generation `current_gen`; the give-up frame is read from the entry.
    pub(crate) fn written_text(&self, current_gen: u64) -> String {
        annotated_message_text(&self.message, self.entry.give_up_gen, current_gen)
    }
}

impl QueueSlot for Slot {
    fn entry(&self) -> &Entry {
        &self.entry
    }

    fn entry_mut(&mut self) -> &mut Entry {
        &mut self.entry
    }
}
