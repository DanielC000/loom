//! The public names card 8d661ee4 round 2 adds, used from outside the crate: each is reachable where its signature needs it, so a caller can name them.

use loom::crash_watch::{record_undelivered_report, TellOnStake, WakeImpact};
use loom::recycle::Lifecycle;
use loom::wake::PauseControl;
use loom_mcp::{McpSeen, NoMcpSeen, MCP_ROUTER};
use loom_store::{CrashFiling, CrashRead, ExitFiled, CRASH_TRIGGERS};
use tokio_util::sync::CancellationToken;

struct Unpaused;

impl PauseControl for Unpaused {
    fn is_paused(&self, _manager_id: &str) -> bool {
        false
    }

    fn is_globally_paused(&self) -> bool {
        false
    }

    fn kill_epoch(&self) -> loom::wake::KillEpoch {
        loom::wake::KillEpoch::default()
    }
}

fn names<T>() -> &'static str {
    std::any::type_name::<T>()
}

#[test]
fn the_types_a_public_signature_carries_can_be_named_outside_the_crate() {
    assert!(names::<CrashFiling>().ends_with("CrashFiling"));
    assert!(names::<CrashRead>().ends_with("CrashRead"));
    assert_eq!(ExitFiled::Died, ExitFiled::Died);
    let life = Lifecycle { draining: CancellationToken::new(), boot_seq: 7, pause: std::sync::Arc::new(Unpaused) };
    assert_eq!(life.boot_seq, 7);
    let _: &dyn WakeImpact = &TellOnStake;
    let _ = record_undelivered_report;
}

#[test]
fn the_orchestration_router_has_one_name_and_a_fixture_notes_nothing() {
    assert_eq!(MCP_ROUTER, "mcp-orch");
    NoMcpSeen.note_mcp_request("s1", MCP_ROUTER);
    assert_eq!(CRASH_TRIGGERS, ["session_died", "worker_report_undelivered"]);
}
