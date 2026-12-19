//! The production [`NextFire`]: the cron matcher of `loom_contract` over the host's local zone, as the reference's `nextFireAt` reads it.

use loom_contract::cron::{next_fire_at, OsLocalZone};

use super::NextFire;

pub struct OsCron;

impl NextFire for OsCron {
    fn next_fire_at(&self, cron: &str, from_ms: i64) -> Result<String, String> {
        next_fire_at(cron, from_ms, &OsLocalZone).map_err(|error| error.to_string())
    }
}
