//! Usage telemetry, as the store reads, writes and aggregates it (TS shared/protocol.ts: `UsageSample`, `UsageHistory*`,
//! `SessionUsage*`, `cacheHitRatio`). A sum is a [`JsNumber`] so an integral total prints `42`, as `JSON.stringify` does, not `42.0`.

use serde::Serialize;

use crate::number::JsNumber;

#[derive(Debug, Clone, PartialEq)]
pub struct UsageSample {
    pub id: String,
    pub session_id: String,
    pub project_id: String,
    pub agent_id: Option<String>,
    pub model: Option<String>,
    pub ts: String,
    pub input_tokens: i64,
    pub output_tokens: i64,
    pub cache_creation_tokens: i64,
    pub cache_read_tokens: i64,
    pub cost_usd: f64,
    pub task_id: Option<String>,
}

/// `cacheHitRatio` (protocol.ts:273): `cacheRead / (cacheRead + cacheCreation + input)`, `None` (JSON `null`) when that denominator is not
/// positive, which includes a NaN one.
pub fn cache_hit_ratio(cache_read: f64, cache_creation: f64, input: f64) -> Option<f64> {
    let denominator = cache_read + cache_creation + input;
    (denominator > 0.0).then(|| cache_read / denominator)
}

/// The measures of a run-usage row (`UsageHistoryTotals`, protocol.ts:175).
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunUsageTotals {
    pub runs: i64,
    pub input_tokens: JsNumber,
    pub output_tokens: JsNumber,
    pub cache_creation_tokens: JsNumber,
    pub cache_read_tokens: JsNumber,
    pub cost_usd: JsNumber,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunUsageProject {
    pub project_id: String,
    pub project_name: Option<String>,
    #[serde(flatten)]
    pub totals: RunUsageTotals,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunUsageAgent {
    pub agent_id: String,
    pub agent_name: Option<String>,
    pub project_id: Option<String>,
    pub project_name: Option<String>,
    #[serde(flatten)]
    pub totals: RunUsageTotals,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunUsage {
    pub totals: RunUsageTotals,
    pub by_project: Vec<RunUsageProject>,
    pub by_agent: Vec<RunUsageAgent>,
}

/// The measures of an interactive-session usage row (`SessionUsageTotals`, protocol.ts:250), each with its own `cacheHitRatio`.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionUsageTotals {
    pub samples: i64,
    pub input_tokens: JsNumber,
    pub output_tokens: JsNumber,
    pub cache_creation_tokens: JsNumber,
    pub cache_read_tokens: JsNumber,
    pub cost_usd: JsNumber,
    pub cache_hit_ratio: Option<JsNumber>,
}

impl SessionUsageTotals {
    pub fn new(samples: i64, input: f64, output: f64, cache_creation: f64, cache_read: f64, cost_usd: f64) -> Self {
        Self {
            samples,
            input_tokens: JsNumber(input),
            output_tokens: JsNumber(output),
            cache_creation_tokens: JsNumber(cache_creation),
            cache_read_tokens: JsNumber(cache_read),
            cost_usd: JsNumber(cost_usd),
            cache_hit_ratio: cache_hit_ratio(cache_read, cache_creation, input).map(JsNumber),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionUsageProject {
    pub project_id: String,
    pub project_name: Option<String>,
    #[serde(flatten)]
    pub totals: SessionUsageTotals,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionUsageAgent {
    pub agent_id: Option<String>,
    pub agent_name: Option<String>,
    pub project_id: Option<String>,
    pub project_name: Option<String>,
    #[serde(flatten)]
    pub totals: SessionUsageTotals,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionUsageDay {
    pub day: String,
    #[serde(flatten)]
    pub totals: SessionUsageTotals,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionUsageSession {
    pub session_id: String,
    pub role: Option<String>,
    pub agent_id: Option<String>,
    pub agent_name: Option<String>,
    pub project_id: String,
    pub project_name: Option<String>,
    #[serde(flatten)]
    pub totals: SessionUsageTotals,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionUsageTask {
    pub task_id: String,
    pub task_title: Option<String>,
    pub task_column_key: Option<String>,
    #[serde(flatten)]
    pub totals: SessionUsageTotals,
}

/// The `byTask`, `orchestrationOverhead` and `unattributed` members exist only when the caller asked for the task breakdown.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionUsage {
    pub totals: SessionUsageTotals,
    pub by_project: Vec<SessionUsageProject>,
    pub by_agent: Vec<SessionUsageAgent>,
    pub by_day: Vec<SessionUsageDay>,
    pub by_session: Vec<SessionUsageSession>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub by_task: Option<Vec<SessionUsageTask>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub orchestration_overhead: Option<SessionUsageTotals>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unattributed: Option<SessionUsageTotals>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_ratio_is_none_unless_the_denominator_is_positive() {
        let table: [((f64, f64, f64), Option<f64>); 8] = [
            ((0.0, 0.0, 0.0), None),
            ((5.0, 0.0, 0.0), Some(1.0)),
            ((0.0, 5.0, 0.0), Some(0.0)),
            ((3.0, 1.0, 0.0), Some(0.75)),
            ((1.0, 1.0, 2.0), Some(0.25)),
            ((5.0, -5.0, 0.0), None),
            ((-1.0, 0.0, 0.0), None),
            ((f64::NAN, 1.0, 1.0), None),
        ];
        for ((read, creation, input), want) in table {
            assert_eq!(cache_hit_ratio(read, creation, input), want, "read {read} creation {creation} input {input}");
        }
    }

    #[test]
    fn a_whole_sum_prints_without_a_fraction_and_a_ratio_of_one_prints_one() {
        let totals = SessionUsageTotals::new(2, 0.0, 7.0, 0.0, 42.0, 1.5);
        let text = serde_json::to_string(&totals).unwrap();
        assert_eq!(
            text,
            r#"{"samples":2,"inputTokens":0,"outputTokens":7,"cacheCreationTokens":0,"cacheReadTokens":42,"costUsd":1.5,"cacheHitRatio":1}"#
        );
        let empty = serde_json::to_string(&SessionUsageTotals::new(0, 0.0, 0.0, 0.0, 0.0, 0.0)).unwrap();
        assert!(empty.ends_with(r#""cacheHitRatio":null}"#), "{empty}");
    }

    #[test]
    fn a_breakdown_row_lists_its_own_members_before_the_measures() {
        let row = SessionUsageDay { day: "2026-01-01".into(), totals: SessionUsageTotals::new(1, 1.0, 0.0, 0.0, 0.0, 0.0) };
        let text = serde_json::to_string(&row).unwrap();
        assert!(text.starts_with(r#"{"day":"2026-01-01","samples":1,"#), "{text}");
    }

    #[test]
    fn the_task_members_are_left_out_when_not_asked_for() {
        let totals = SessionUsageTotals::new(0, 0.0, 0.0, 0.0, 0.0, 0.0);
        let usage = SessionUsage {
            totals,
            by_project: vec![],
            by_agent: vec![],
            by_day: vec![],
            by_session: vec![],
            by_task: None,
            orchestration_overhead: None,
            unattributed: None,
        };
        let text = serde_json::to_string(&usage).unwrap();
        assert!(!text.contains("byTask") && !text.contains("orchestrationOverhead") && !text.contains("unattributed"), "{text}");
    }
}
