//! An insertion-ordered string map and the order a JavaScript object lists its keys in. The sidecar and manifest are JSON objects the
//! reference built from `Map`s and wrote with `Object.fromEntries`, so a file it wrote lists integer-like keys (`"9"`, `"42"`) first, numerically.

use loom_contract::js_json::array_index;
use serde_json::{Map, Value};

#[derive(Debug, Clone, PartialEq)]
pub struct Ordered<V>(Vec<(String, V)>);

impl<V> Default for Ordered<V> {
    fn default() -> Self {
        Self(Vec::new())
    }
}

impl<V> Ordered<V> {
    pub fn get(&self, key: &str) -> Option<&V> {
        self.0.iter().find(|(k, _)| k == key).map(|(_, v)| v)
    }

    pub fn contains(&self, key: &str) -> bool {
        self.get(key).is_some()
    }

    /// `Map.set`: an existing key keeps its position.
    pub fn insert(&mut self, key: &str, value: V) {
        match self.0.iter_mut().find(|(k, _)| k == key) {
            Some(slot) => slot.1 = value,
            None => self.0.push((key.to_owned(), value)),
        }
    }

    pub fn remove(&mut self, key: &str) -> Option<V> {
        let at = self.0.iter().position(|(k, _)| k == key)?;
        Some(self.0.remove(at).1)
    }

    pub fn len(&self) -> usize {
        self.0.len()
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    pub fn iter(&self) -> impl Iterator<Item = (&str, &V)> {
        self.0.iter().map(|(k, v)| (k.as_str(), v))
    }

    pub fn keys(&self) -> Vec<String> {
        self.0.iter().map(|(k, _)| k.clone()).collect()
    }

    /// The entries in the order `Object.fromEntries` would list them.
    pub fn in_js_order(&self) -> Vec<(&str, &V)> {
        let mut entries: Vec<(&str, &V)> = self.iter().collect();
        entries.sort_by_key(|(k, _)| array_index(k).map_or((1, 0), |n| (0, n)));
        entries
    }
}

/// The entries of a parsed JSON object in the order `Object.entries` lists them.
pub fn js_entries(map: &Map<String, Value>) -> Vec<(&String, &Value)> {
    let mut entries: Vec<(&String, &Value)> = map.iter().collect();
    entries.sort_by_key(|(k, _)| array_index(k).map_or((1, 0), |n| (0, n)));
    entries
}

/// `ordered` as a JSON object, listing keys in JavaScript order.
pub fn to_json_object<V>(ordered: &Ordered<V>, value: impl Fn(&V) -> Value) -> Value {
    Value::Object(ordered.in_js_order().into_iter().map(|(k, v)| (k.to_owned(), value(v))).collect())
}

#[cfg(test)]
mod tests;
