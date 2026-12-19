//! The open sockets a remote gateway token authenticated, keyed by token id, so a status change can cut them off. TS: `gateway/token-sockets.ts`
//! (decision 3c205fb5: a token is verified once at upgrade, so a revoke, pause, rotate or delete must close what it already opened).
//!
//! Every socket route that can be reached with a remote token registers here through `admit`. The ported ones: `/ws/fleet`. `/ws/term` and
//! `/ws/companion` are not ported yet and must register through `admit` when they are. A loopback socket carries no verified token, so it never
//! registers and no change touches it.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard};

use axum::extract::ws::{CloseFrame, Message};
use loom_contract::enums::KeyStatus;
use loom_contract::secret::Secret;
use tokio::sync::oneshot;

use crate::bearer::TokenRecords;

/// The one close code that tells a client its credential is dead and it must not reconnect.
pub const CLOSE_POLICY_VIOLATION: u16 = 1008;
const CLOSE_INTERNAL_ERROR: u16 = 1011;

/// Why a token's sockets are being closed. The reason strings are the wire contract the web client parses back (`gatewayTokenCloseReason`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TokenChange {
    Revoked,
    Paused,
    Rotated,
    Deleted,
}

impl TokenChange {
    pub fn reason(self) -> &'static str {
        match self {
            Self::Revoked => "gateway token revoked",
            Self::Paused => "gateway token paused",
            Self::Rotated => "gateway token rotated",
            Self::Deleted => "gateway token deleted",
        }
    }

    pub fn close_message(self) -> Message {
        Message::Close(Some(CloseFrame { code: CLOSE_POLICY_VIOLATION, reason: self.reason().into() }))
    }
}

/// Why a socket could not be admitted.
#[derive(Debug, PartialEq, Eq)]
pub enum Refused {
    /// The token changed between the wall's verification and the registration.
    Changed(TokenChange),
    /// The token could not be re-read; the socket is closed rather than left unchecked.
    Unchecked,
}

impl Refused {
    pub fn close_message(&self) -> Message {
        match self {
            Self::Changed(change) => change.close_message(),
            Self::Unchecked => Message::Close(Some(CloseFrame { code: CLOSE_INTERNAL_ERROR, reason: "internal error".into() })),
        }
    }
}

#[derive(Default)]
struct Registry {
    next: u64,
    by_token: HashMap<String, HashMap<u64, oneshot::Sender<TokenChange>>>,
}

#[derive(Clone, Default)]
pub struct TokenSockets {
    registry: Arc<Mutex<Registry>>,
}

/// A registered socket. `closed` resolves when its token's status changed; dropping the registration unregisters the socket.
pub struct Registration {
    id: u64,
    token_id: String,
    sockets: TokenSockets,
    pub closed: oneshot::Receiver<TokenChange>,
}

impl Drop for Registration {
    fn drop(&mut self) {
        let mut registry = self.sockets.registry();
        if let Some(sockets) = registry.by_token.get_mut(&self.token_id) {
            sockets.remove(&self.id);
            if sockets.is_empty() {
                registry.by_token.remove(&self.token_id);
            }
        }
    }
}

impl TokenSockets {
    pub fn new() -> Self {
        Self::default()
    }

    fn registry(&self) -> MutexGuard<'_, Registry> {
        self.registry.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn register(&self, token_id: &str) -> Registration {
        let (close, closed) = oneshot::channel();
        let mut registry = self.registry();
        let id = registry.next;
        registry.next += 1;
        registry.by_token.entry(token_id.to_owned()).or_default().insert(id, close);
        drop(registry);
        Registration { id, token_id: token_id.to_owned(), sockets: self.clone(), closed }
    }

    /// Registers a socket the wall authenticated with `token_id` at `generation` (the stored hash of the record the wall verified, which every
    /// rotation replaces), then re-reads the token. The registration comes FIRST: a change before it is seen by that read and one after it by
    /// `close_all`, so no change slips between the wall's check and the registry (a deliberate tightening of the reference, which only registers).
    pub async fn admit(&self, records: &dyn TokenRecords, token_id: &str, generation: &Secret) -> Result<Registration, Refused> {
        let registration = self.register(token_id);
        match records.gateway_token_record(token_id.to_owned()).await {
            Ok(None) => Err(Refused::Changed(TokenChange::Deleted)),
            Ok(Some(record)) if record.token.status == KeyStatus::Paused => Err(Refused::Changed(TokenChange::Paused)),
            Ok(Some(record)) if record.token.status != KeyStatus::Active => Err(Refused::Changed(TokenChange::Revoked)),
            Ok(Some(record)) if record.hash != *generation => Err(Refused::Changed(TokenChange::Rotated)),
            Ok(Some(_)) => Ok(registration),
            Err(error) => {
                tracing::error!(%error, "re-reading a gateway token for a socket failed");
                Err(Refused::Unchecked)
            }
        }
    }

    /// Tells every socket of `token_id` to close with this change, and forgets them all at once. Returns how many were told.
    pub fn close_all(&self, token_id: &str, change: TokenChange) -> usize {
        let Some(sockets) = self.registry().by_token.remove(token_id) else { return 0 };
        sockets.into_values().filter_map(|close| close.send(change).ok()).count()
    }

    #[cfg(test)]
    pub fn count_for(&self, token_id: &str) -> usize {
        self.registry().by_token.get(token_id).map_or(0, HashMap::len)
    }
}

#[cfg(test)]
mod tests {
    use loom_keys::{mint_credential, TokenKind};
    use loom_store::Store;

    use super::*;

    async fn store_with_token() -> (std::path::PathBuf, Store, String) {
        static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let n = NEXT.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        let dir = std::env::temp_dir().join(format!("loom-tsock-{}-{n}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::copy(std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../judge/fixtures/slice/loom.db"), dir.join("loom.db"))
            .unwrap();
        let store = Store::boot(&dir).await.unwrap();
        let minted = mint_credential(TokenKind::Gateway, None).unwrap();
        store.gateway_token_create(minted.id.clone(), minted.salt.as_str().to_owned(), minted.hash, "t".into()).await.unwrap();
        (dir, store, minted.id)
    }

    /// The stored hash of the token's record now: what the wall would have verified against.
    async fn generation(store: &Store, id: &str) -> Secret {
        store.gateway_token_record(id.to_owned()).await.unwrap().unwrap().hash
    }

    /// Rotates the token and returns the `rotated_at` it was stamped with.
    async fn rotate(store: &Store, id: &str) -> Option<String> {
        let minted = mint_credential(TokenKind::Gateway, Some(id)).unwrap();
        store.gateway_token_rotate(id.to_owned(), minted.salt.as_str().to_owned(), minted.hash).await.unwrap().unwrap().rotated_at
    }

    #[tokio::test]
    async fn close_all_tells_only_that_tokens_sockets_and_forgets_them() {
        let (dir, store, id) = store_with_token().await;
        let sockets = TokenSockets::new();
        let generation = generation(&store, &id).await;
        let mut a = sockets.admit(&store, &id, &generation).await.unwrap();
        let mut b = sockets.admit(&store, &id, &generation).await.unwrap();
        let other = sockets.register("other");
        assert_eq!(sockets.close_all(&id, TokenChange::Paused), 2);
        assert_eq!((a.closed.try_recv(), b.closed.try_recv()), (Ok(TokenChange::Paused), Ok(TokenChange::Paused)));
        assert_eq!((sockets.count_for(&id), sockets.count_for("other")), (0, 1));
        assert_eq!(sockets.close_all(&id, TokenChange::Paused), 0, "a second call finds nothing");
        drop(other);
        assert_eq!(sockets.count_for("other"), 0);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn a_dropped_registration_leaves_the_registry() {
        let (dir, store, id) = store_with_token().await;
        let sockets = TokenSockets::new();
        let registration = sockets.admit(&store, &id, &generation(&store, &id).await).await.unwrap();
        assert_eq!(sockets.count_for(&id), 1);
        drop(registration);
        assert_eq!(sockets.count_for(&id), 0);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn a_token_that_changed_before_the_registration_is_refused_with_the_reason_its_route_would_have_sent() {
        let (dir, store, id) = store_with_token().await;
        let sockets = TokenSockets::new();
        let refused = |r: Result<Registration, Refused>| r.err();
        let verified = generation(&store, &id).await;

        store.gateway_token_update(id.clone(), None, Some(KeyStatus::Paused)).await.unwrap();
        assert_eq!(refused(sockets.admit(&store, &id, &verified).await), Some(Refused::Changed(TokenChange::Paused)));
        store.gateway_token_update(id.clone(), None, Some(KeyStatus::Revoked)).await.unwrap();
        assert_eq!(refused(sockets.admit(&store, &id, &verified).await), Some(Refused::Changed(TokenChange::Revoked)));
        store.gateway_token_update(id.clone(), None, Some(KeyStatus::Active)).await.unwrap();
        assert!(sockets.admit(&store, &id, &verified).await.is_ok(), "an active token at the verified generation is admitted");

        rotate(&store, &id).await;
        assert_eq!(
            refused(sockets.admit(&store, &id, &verified).await),
            Some(Refused::Changed(TokenChange::Rotated)),
            "verified before the rotation"
        );

        store.gateway_token_delete(id.clone()).await.unwrap();
        assert_eq!(refused(sockets.admit(&store, &id, &verified).await), Some(Refused::Changed(TokenChange::Deleted)));
        assert_eq!(sockets.count_for(&id), 0, "a refused socket is not left registered");
        let _ = std::fs::remove_dir_all(dir);
    }

    /// Two rotations that stamp the same `rotated_at` (it has millisecond precision) are still two different secrets. The same stamp is PLANTED:
    /// the second rotation's stamp is overwritten with the first's, since two real rotations land in one millisecond only by luck.
    #[tokio::test]
    async fn a_rotation_in_the_same_millisecond_as_the_verified_one_is_still_seen() {
        let (dir, store, id) = store_with_token().await;
        let sockets = TokenSockets::new();
        let first = rotate(&store, &id).await;
        assert!(first.is_some(), "a rotation carries a stamp");
        let verified = generation(&store, &id).await;
        assert!(rotate(&store, &id).await.is_some(), "a rotation carries a stamp");
        let planted = first.clone();
        let row = id.clone();
        store
            .call(move |conn| {
                conn.execute("UPDATE gateway_tokens SET rotated_at = ? WHERE id = ?", (planted, row))?;
                Ok(())
            })
            .await
            .unwrap();
        let now = store.gateway_tokens_list().await.unwrap().into_iter().find(|t| t.id == id).unwrap();
        assert_eq!(now.rotated_at, first, "the two rotations carry the same stamp");
        assert_ne!(generation(&store, &id).await, verified, "the two rotations carry different secrets");
        assert_eq!(
            sockets.admit(&store, &id, &verified).await.err(),
            Some(Refused::Changed(TokenChange::Rotated)),
            "the stamp did not move, the secret did"
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    /// Answers the read with an active, unchanged record, but a status change lands while the read is in flight.
    struct ChangesDuringTheRead {
        sockets: TokenSockets,
        id: String,
        record: loom_contract::keys::GatewayTokenRecord,
    }

    impl TokenRecords for ChangesDuringTheRead {
        fn api_key_record(&self, _id: String) -> crate::bearer::Lookup<'_, loom_contract::keys::ApiKeyRecord> {
            Box::pin(async { Ok(None) })
        }

        fn gateway_token_record(&self, _id: String) -> crate::bearer::Lookup<'_, loom_contract::keys::GatewayTokenRecord> {
            self.sockets.close_all(&self.id, TokenChange::Paused);
            let record = self.record.clone();
            Box::pin(async move { Ok(Some(record)) })
        }
    }

    #[tokio::test]
    async fn the_socket_is_registered_before_the_token_is_read_so_a_change_during_the_read_still_closes_it() {
        let minted = mint_credential(TokenKind::Gateway, None).unwrap();
        let token = loom_contract::keys::GatewayToken {
            id: minted.id.clone(),
            name: "t".into(),
            status: KeyStatus::Active,
            created_at: "t".into(),
            rotated_at: None,
        };
        let record = loom_contract::keys::GatewayTokenRecord { token, salt: minted.salt, hash: minted.hash.clone().into() };
        let sockets = TokenSockets::new();
        let records = ChangesDuringTheRead { sockets: sockets.clone(), id: minted.id.clone(), record };
        let mut admitted = sockets.admit(&records, &minted.id, &minted.hash.into()).await.unwrap();
        assert_eq!(admitted.closed.try_recv(), Ok(TokenChange::Paused), "the close that landed during the read reached the socket");
    }

    #[test]
    fn the_close_reasons_are_the_exact_strings_the_web_client_parses() {
        let reasons: Vec<_> =
            [TokenChange::Revoked, TokenChange::Paused, TokenChange::Rotated, TokenChange::Deleted].map(TokenChange::reason).to_vec();
        assert_eq!(reasons, ["gateway token revoked", "gateway token paused", "gateway token rotated", "gateway token deleted"]);
        assert_eq!(CLOSE_POLICY_VIOLATION, 1008);
    }
}
