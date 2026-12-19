//! The per-agent record of grants the credential fan-out migration moved onto an agent, which keep the exemption they had before it
//! (decision afe1bc90). TS: `Db.getFanoutExemption` (db.ts:3731). Read-only; the migration is its one writer.

use serde_json::Value;

use crate::migrate::CREDENTIAL_GRANT_FANOUT_EXEMPT_KEY;
use crate::{Store, StoreError};

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct FanoutExemption {
    pub connections: Vec<String>,
    pub capabilities: Vec<String>,
}

/// An absent, unreadable or foreign-version record is no exemption, never an error: TS swallows a parse failure the same way.
fn parse(raw: &str, agent_id: &str) -> FanoutExemption {
    let Ok(record) = serde_json::from_str::<Value>(raw) else { return FanoutExemption::default() };
    if record.get("v").and_then(Value::as_f64) != Some(1.0) {
        return FanoutExemption::default();
    }
    let Some(entry) = record.get("agents").and_then(|agents| agents.get(agent_id)) else { return FanoutExemption::default() };
    let strings = |key: &str| -> Vec<String> {
        entry
            .get(key)
            .and_then(Value::as_array)
            .map(|items| items.iter().filter_map(|i| i.as_str().map(str::to_owned)).collect())
            .unwrap_or_default()
    };
    FanoutExemption { connections: strings("connections"), capabilities: strings("capabilities") }
}

impl Store {
    pub async fn fanout_exemption(&self, agent_id: String) -> Result<FanoutExemption, StoreError> {
        let raw = self.meta_get(CREDENTIAL_GRANT_FANOUT_EXEMPT_KEY.to_owned()).await?;
        Ok(raw.map(|raw| parse(&raw, &agent_id)).unwrap_or_default())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::booted;

    fn exempt(connections: &[&str], capabilities: &[&str]) -> FanoutExemption {
        FanoutExemption {
            connections: connections.iter().map(|s| (*s).to_owned()).collect(),
            capabilities: capabilities.iter().map(|s| (*s).to_owned()).collect(),
        }
    }

    #[test]
    fn the_record_of_the_named_agent_is_read_and_a_missing_or_malformed_one_is_none() {
        let raw = r#"{"v":1,"agents":{"a":{"connections":["c1","c2"],"capabilities":["k"]},"b":{"connections":"x"},"c":"text"}}"#;
        assert_eq!(parse(raw, "a"), exempt(&["c1", "c2"], &["k"]));
        assert_eq!(parse(raw, "b"), FanoutExemption::default(), "a non-array field reads as empty");
        assert_eq!(parse(raw, "c"), FanoutExemption::default());
        assert_eq!(parse(raw, "nobody"), FanoutExemption::default());
        assert_eq!(parse(r#"{"v":2,"agents":{"a":{"connections":["c1"]}}}"#, "a"), FanoutExemption::default(), "only version 1 is read");
        assert_eq!(parse(r#"{"agents":{"a":{"connections":["c1"]}}}"#, "a"), FanoutExemption::default());
        assert_eq!(parse("not json", "a"), FanoutExemption::default());
        assert_eq!(parse("", "a"), FanoutExemption::default());
    }

    #[tokio::test]
    async fn the_store_reads_the_migrations_own_key_and_an_unset_key_is_none() {
        let (store, _home) = booted("fanout-exemption").await;
        assert_eq!(store.fanout_exemption("a".into()).await.unwrap(), FanoutExemption::default());
        store
            .meta_set(
                CREDENTIAL_GRANT_FANOUT_EXEMPT_KEY.into(),
                r#"{"v":1,"agents":{"a":{"connections":["c1"],"capabilities":[]}}}"#.into(),
            )
            .await
            .unwrap();
        assert_eq!(store.fanout_exemption("a".into()).await.unwrap(), exempt(&["c1"], &[]));
        assert_eq!(store.fanout_exemption("b".into()).await.unwrap(), FanoutExemption::default());
    }
}
