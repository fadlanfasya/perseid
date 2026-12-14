use crate::domain::{
    HttpMethod, ResponseSummary, SequenceDefinition, WorkspaceData, create_id,
};
use crate::http_engine::{RuntimeContext, execute_http_request};
use crate::script_runner::{ScriptPhase, run_request_script};
use crate::secrets::redact_secrets;
use crate::variables::resolve_effective_request;
use std::collections::HashSet;
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::time::Instant;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtractionRule {
    pub id: String,
    pub variable: String,
    pub path: String,
    pub source: String, // "json" | "header"
    #[serde(default)]
    pub secret: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AssertionRule {
    pub id: String,
    pub source: String, // "status" | "responseTime" | "header" | "body" | "json"
    #[serde(default)]
    pub path: String,
    pub operator: String, // "equals" | "contains" | "exists" | "lessThan"
    #[serde(default)]
    pub expected: Value,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParsedSequenceStep {
    pub id: String,
    pub request_id: String,
    #[serde(default)]
    pub delay_ms: u64,
    #[serde(default)]
    pub retry_count: u32,
    #[serde(default)]
    pub retry_delay_ms: u64,
    #[serde(default)]
    pub continue_on_failure: bool,
    #[serde(default)]
    pub extractions: Vec<ExtractionRule>,
    #[serde(default)]
    pub assertions: Vec<AssertionRule>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AssertionResult {
    pub assertion_id: String,
    pub passed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub actual: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtractionResult {
    pub extraction_id: String,
    pub variable: String,
    pub success: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub value: Option<Value>,
    pub redacted: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StepReport {
    pub step_id: String,
    pub request_id: String,
    pub request_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub request_method: Option<HttpMethod>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub request_url: Option<String>,
    pub status: String, // "passed" | "failed" | "skipped" | "cancelled"
    pub duration_ms: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attempts: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delayed_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub iteration_index: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub response: Option<ResponseSummary>,
    #[serde(default)]
    pub assertions: Vec<AssertionResult>,
    #[serde(default)]
    pub extractions: Vec<ExtractionResult>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub history_error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunReport {
    pub id: String,
    pub sequence_id: String,
    pub sequence_name: String,
    pub status: String, // "passed" | "failed"
    pub started_at: String,
    pub finished_at: String,
    pub duration_ms: f64,
    #[serde(default)]
    pub steps: Vec<StepReport>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub persistence_error: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunReportsData {
    #[serde(default)]
    pub reports: Vec<RunReport>,
}

pub fn parse_step(val: &Value) -> Option<ParsedSequenceStep> {
    serde_json::from_value::<ParsedSequenceStep>(val.clone()).ok()
}

pub fn execute_sequence(sequence: &SequenceDefinition, workspace: &WorkspaceData) -> RunReport {
    let started_at = Utc::now().to_rfc3339();
    let started = Instant::now();
    let mut runtime =
        RuntimeContext::from_environment(workspace.active_environment(), &workspace.settings);
    let mut secret_values: Vec<String> = runtime.secrets_by_id.values().cloned().collect();

    let mut step_reports = Vec::new();
    let mut overall_failed = false;

    for raw_step in &sequence.steps {
        let Some(step) = parse_step(raw_step) else {
            continue;
        };

        let Some(req) = workspace.find_request(&step.request_id).cloned() else {
            overall_failed = true;
            step_reports.push(StepReport {
                step_id: step.id,
                request_id: step.request_id,
                request_name: "Missing request".to_string(),
                request_method: None,
                request_url: None,
                status: "failed".to_string(),
                duration_ms: 0.0,
                started_at: Some(Utc::now().to_rfc3339()),
                attempts: None,
                delayed_ms: None,
                iteration_index: None,
                response: None,
                assertions: Vec::new(),
                extractions: Vec::new(),
                error: Some("Referenced request no longer exists in collections.".to_string()),
                history_error: None,
            });
            if !step.continue_on_failure {
                break;
            }
            continue;
        };

        let effective = resolve_effective_request(&req, &workspace.collections);
        let mut secret_keys: HashSet<String> = workspace
            .active_environment()
            .map(|e| {
                e.variables
                    .iter()
                    .filter(|v| v.secret && !v.key.trim().is_empty())
                    .map(|v| v.key.trim().to_string())
                    .collect()
            })
            .unwrap_or_default();

        // Execute pre-request script if present
        if let Some(pre_code) = effective
            .scripts
            .as_ref()
            .and_then(|s| s.pre_request.as_deref())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let pre_out = run_request_script(
                ScriptPhase::PreRequest,
                pre_code,
                &effective,
                None,
                &runtime.variables,
                &secret_keys,
                &secret_values,
            );
            for m in pre_out.mutations {
                if m.action == "unset" {
                    runtime.variables.remove(&m.key);
                } else {
                    let val = m.value.unwrap_or_default();
                    runtime.variables.insert(m.key.clone(), val.clone());
                    if m.secret == Some(true) {
                        secret_keys.insert(m.key);
                        if !val.is_empty() {
                            secret_values.push(val);
                        }
                    }
                }
            }
        }

        let step_started_at = Utc::now().to_rfc3339();
        let delayed_ms = if step.delay_ms > 0 {
            let d = step.delay_ms.min(300_000);
            std::thread::sleep(std::time::Duration::from_millis(d));
            Some(d)
        } else {
            None
        };

        let max_attempts = step.retry_count.min(10) + 1;
        let retry_pause = if step.retry_delay_ms > 0 {
            step.retry_delay_ms.min(60_000)
        } else {
            350
        };

        let mut last_resp = None;
        let mut last_extractions = Vec::new();
        let mut last_assertions = Vec::new();
        let mut step_failed = false;
        let mut attempts_used = 0u32;

        for attempt in 1..=max_attempts {
            attempts_used = attempt;
            let mut resp = execute_http_request(&effective, &runtime);

            // Execute post-response script if present
            if let Some(post_code) = effective
                .scripts
                .as_ref()
                .and_then(|s| s.post_response.as_deref())
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                let post_out = run_request_script(
                    ScriptPhase::PostResponse,
                    post_code,
                    &effective,
                    Some(&resp),
                    &runtime.variables,
                    &secret_keys,
                    &secret_values,
                );
                for m in post_out.mutations {
                    if m.action == "unset" {
                        runtime.variables.remove(&m.key);
                    } else {
                        let val = m.value.unwrap_or_default();
                        runtime.variables.insert(m.key.clone(), val.clone());
                        if m.secret == Some(true) {
                            secret_keys.insert(m.key);
                            if !val.is_empty() {
                                secret_values.push(val);
                            }
                        }
                    }
                }
            }

            let parsed_json = serde_json::from_str::<Value>(&resp.body_preview).ok();
            let mut extraction_results = Vec::new();
            let mut attempt_failed = resp.error.is_some();

            for ext in &step.extractions {
                let extracted_val = if ext.source == "header" {
                    resp.headers
                        .get(&ext.path.trim().to_ascii_lowercase())
                        .map(|s| Value::String(s.clone()))
                } else {
                    parsed_json
                        .as_ref()
                        .and_then(|j| lookup_json_path(j, &ext.path).cloned())
                };

                match extracted_val {
                    Some(v) => {
                        let str_val = json_to_string(&v);
                        runtime.variables.insert(ext.variable.clone(), str_val.clone());
                        if ext.secret {
                            secret_values.push(str_val);
                        }
                        extraction_results.push(ExtractionResult {
                            extraction_id: ext.id.clone(),
                            variable: ext.variable.clone(),
                            success: true,
                            value: if ext.secret {
                                Some(Value::String("[REDACTED]".to_string()))
                            } else {
                                Some(v)
                            },
                            redacted: ext.secret,
                            message: None,
                        });
                    }
                    None => {
                        attempt_failed = true;
                        extraction_results.push(ExtractionResult {
                            extraction_id: ext.id.clone(),
                            variable: ext.variable.clone(),
                            success: false,
                            value: None,
                            redacted: ext.secret,
                            message: Some(format!("Path \"{}\" not found.", ext.path)),
                        });
                    }
                }
            }

            let mut assertion_results = Vec::new();
            for rule in &step.assertions {
                let (passed, actual, msg) = evaluate_assertion(rule, &resp, parsed_json.as_ref());
                if !passed {
                    attempt_failed = true;
                }
                assertion_results.push(AssertionResult {
                    assertion_id: rule.id.clone(),
                    passed,
                    actual,
                    expected: if rule.expected.is_null() {
                        None
                    } else {
                        Some(rule.expected.clone())
                    },
                    message: Some(msg),
                });
            }

            resp.body_preview = redact_secrets(&resp.body_preview, &secret_values);
            step_failed = attempt_failed;
            last_resp = Some(resp);
            last_extractions = extraction_results;
            last_assertions = assertion_results;

            if !attempt_failed || attempt == max_attempts {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(retry_pause));
        }

        let resp = last_resp.unwrap();
        let step_duration = resp.duration_ms;
        let assertion_results = last_assertions;
        let extraction_results = last_extractions;

        if step_failed {
            overall_failed = true;
        }

        step_reports.push(StepReport {
            step_id: step.id,
            request_id: req.id,
            request_name: req.name,
            request_method: Some(req.method),
            request_url: Some(req.url),
            status: if step_failed { "failed" } else { "passed" }.to_string(),
            duration_ms: step_duration,
            started_at: Some(step_started_at),
            attempts: if attempts_used > 1 {
                Some(attempts_used)
            } else {
                None
            },
            delayed_ms,
            iteration_index: None,
            response: Some(resp),
            assertions: assertion_results,
            extractions: extraction_results,
            error: None,
            history_error: None,
        });

        if step_failed && !step.continue_on_failure {
            break;
        }
    }

    RunReport {
        id: create_id(),
        sequence_id: sequence.id.clone(),
        sequence_name: sequence.name.clone(),
        status: if overall_failed { "failed" } else { "passed" }.to_string(),
        started_at,
        finished_at: Utc::now().to_rfc3339(),
        duration_ms: started.elapsed().as_secs_f64() * 1000.0,
        steps: step_reports,
        error: None,
        persistence_error: None,
    }
}

fn evaluate_assertion(
    rule: &AssertionRule,
    resp: &ResponseSummary,
    json: Option<&Value>,
) -> (bool, Option<Value>, String) {
    match rule.source.as_str() {
        "status" => {
            let expected = rule.expected.as_u64().unwrap_or(200) as u16;
            let actual = resp.status;
            let ok = actual == Some(expected);
            (
                ok,
                actual.map(Value::from),
                format!(
                    "Status {} expected {}",
                    actual
                        .map(|s| s.to_string())
                        .unwrap_or_else(|| "none".to_string()),
                    expected
                ),
            )
        }
        "responseTime" => {
            let limit = rule.expected.as_f64().unwrap_or(1000.0);
            let ok = resp.duration_ms < limit;
            (
                ok,
                Some(Value::from(resp.duration_ms.round() as u64)),
                format!("Latency {:.0}ms < {:.0}ms", resp.duration_ms, limit),
            )
        }
        "header" => {
            let actual = resp
                .headers
                .get(&rule.path.trim().to_ascii_lowercase())
                .cloned();
            let actual_str = actual.clone().unwrap_or_default();
            let exp = json_to_string(&rule.expected);
            let ok = match rule.operator.as_str() {
                "exists" => actual.is_some(),
                "contains" => actual_str.to_lowercase().contains(&exp.to_lowercase()),
                _ => actual_str == exp,
            };
            (
                ok,
                actual.map(Value::String),
                format!("Header {} {} {:?}", rule.path, rule.operator, exp),
            )
        }
        "body" => {
            let exp = json_to_string(&rule.expected);
            let ok = match rule.operator.as_str() {
                "exists" => !resp.body_preview.is_empty(),
                "equals" => resp.body_preview == exp,
                _ => resp.body_preview.contains(&exp),
            };
            let preview_snip: String = resp.body_preview.chars().take(120).collect();
            (
                ok,
                Some(Value::String(preview_snip)),
                format!("Body {} {:?}", rule.operator, exp),
            )
        }
        "json" => {
            let actual = json.and_then(|j| lookup_json_path(j, &rule.path));
            match rule.operator.as_str() {
                "exists" => (
                    actual.is_some(),
                    actual.cloned(),
                    format!("JSON {} exists", rule.path),
                ),
                "contains" => {
                    let exp = json_to_string(&rule.expected);
                    let ok = actual
                        .map(|v| json_to_string(v).contains(&exp))
                        .unwrap_or(false);
                    (
                        ok,
                        actual.cloned(),
                        format!("JSON {} contains {:?}", rule.path, exp),
                    )
                }
                _ => {
                    let ok = actual == Some(&rule.expected)
                        || actual.map(json_to_string) == Some(json_to_string(&rule.expected));
                    (
                        ok,
                        actual.cloned(),
                        format!("JSON {} == {}", rule.path, rule.expected),
                    )
                }
            }
        }
        _ => (
            false,
            None,
            format!("Unsupported assertion source: {}", rule.source),
        ),
    }
}

pub fn lookup_json_path<'a>(root: &'a Value, path: &str) -> Option<&'a Value> {
    let mut cur = root;
    for seg in path.split('.').filter(|s| !s.is_empty()) {
        match cur {
            Value::Object(map) => cur = map.get(seg)?,
            Value::Array(arr) => {
                let idx = seg.parse::<usize>().ok()?;
                cur = arr.get(idx)?;
            }
            _ => return None,
        }
    }
    Some(cur)
}

fn json_to_string(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Null => "null".to_string(),
        other => other.to_string(),
    }
}

/// Flattened JSON path entry matching `src/shared/json-paths.ts`.
#[derive(Debug, Clone)]
pub struct JsonPathEntry {
    pub path: String,
    pub value_preview: String,
    pub value_type: &'static str,
}

pub fn extract_json_paths(raw: &str, max_entries: usize) -> Vec<JsonPathEntry> {
    let Ok(parsed) = serde_json::from_str::<Value>(raw.trim()) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    walk_json(&parsed, &mut Vec::new(), &mut out, max_entries);
    out
}

fn walk_json(
    node: &Value,
    segments: &mut Vec<String>,
    out: &mut Vec<JsonPathEntry>,
    max_entries: usize,
) {
    if out.len() >= max_entries {
        return;
    }
    match node {
        Value::Object(map) => {
            for (k, v) in map {
                segments.push(k.clone());
                walk_json(v, segments, out, max_entries);
                segments.pop();
            }
        }
        Value::Array(arr) => {
            if !segments.is_empty() {
                out.push(JsonPathEntry {
                    path: segments.join("."),
                    value_preview: format!("Array({})", arr.len()),
                    value_type: "array",
                });
            }
            for (idx, v) in arr.iter().enumerate() {
                if out.len() >= max_entries {
                    break;
                }
                segments.push(idx.to_string());
                walk_json(v, segments, out, max_entries);
                segments.pop();
            }
        }
        leaf => {
            if !segments.is_empty() {
                let (ty, prev) = match leaf {
                    Value::String(s) => {
                        let clipped = if s.chars().count() > 80 {
                            let prefix: String = s.chars().take(80).collect();
                            format!("\"{prefix}…\"")
                        } else {
                            format!("\"{s}\"")
                        };
                        ("string", clipped)
                    }
                    Value::Number(n) => ("number", n.to_string()),
                    Value::Bool(b) => ("boolean", b.to_string()),
                    Value::Null => ("null", "null".to_string()),
                    _ => ("value", leaf.to_string()),
                };
                out.push(JsonPathEntry {
                    path: segments.join("."),
                    value_preview: prev,
                    value_type: ty,
                });
            }
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DiffKind {
    Equal,
    Add,
    Remove,
}

#[derive(Debug, Clone)]
pub struct DiffLine {
    pub kind: DiffKind,
    pub text: String,
    pub old_line: Option<usize>,
    pub new_line: Option<usize>,
}

/// Standard LCS line diff matching `src/shared/text-diff.ts`.
pub fn compute_line_diff(previous: &str, current: &str) -> (Vec<DiffLine>, usize, usize) {
    const MAX_LINES: usize = 500;
    let a: Vec<&str> = previous.lines().take(MAX_LINES).collect();
    let b: Vec<&str> = current.lines().take(MAX_LINES).collect();
    let n = a.len();
    let m = b.len();

    let mut dp = vec![vec![0u16; m + 1]; n + 1];
    for i in (0..n).rev() {
        for j in (0..m).rev() {
            if a[i] == b[j] {
                dp[i][j] = dp[i + 1][j + 1] + 1;
            } else {
                dp[i][j] = dp[i + 1][j].max(dp[i][j + 1]);
            }
        }
    }

    let mut lines = Vec::new();
    let (mut i, mut j, mut added, mut removed) = (0, 0, 0, 0);
    while i < n && j < m {
        if a[i] == b[j] {
            lines.push(DiffLine {
                kind: DiffKind::Equal,
                text: a[i].to_string(),
                old_line: Some(i + 1),
                new_line: Some(j + 1),
            });
            i += 1;
            j += 1;
        } else if dp[i + 1][j] >= dp[i][j + 1] {
            lines.push(DiffLine {
                kind: DiffKind::Remove,
                text: a[i].to_string(),
                old_line: Some(i + 1),
                new_line: None,
            });
            removed += 1;
            i += 1;
        } else {
            lines.push(DiffLine {
                kind: DiffKind::Add,
                text: b[j].to_string(),
                old_line: None,
                new_line: Some(j + 1),
            });
            added += 1;
            j += 1;
        }
    }
    while i < n {
        lines.push(DiffLine {
            kind: DiffKind::Remove,
            text: a[i].to_string(),
            old_line: Some(i + 1),
            new_line: None,
        });
        removed += 1;
        i += 1;
    }
    while j < m {
        lines.push(DiffLine {
            kind: DiffKind::Add,
            text: b[j].to_string(),
            old_line: None,
            new_line: Some(j + 1),
        });
        added += 1;
        j += 1;
    }
    (lines, added, removed)
}
