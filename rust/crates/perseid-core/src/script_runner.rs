use crate::domain::{RequestDefinition, ResponseSummary};
use crate::secrets::redact_secrets;
use boa_engine::{Context, Source};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::{HashMap, HashSet};
use std::time::Instant;

const MAX_PREVIEW_CHARS: usize = 120;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ScriptPhase {
    PreRequest,
    PostResponse,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvironmentMutation {
    pub action: String, // "set" | "unset"
    pub key: String,
    #[serde(default)]
    pub value: Option<String>,
    #[serde(default)]
    pub secret: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScriptVariableChange {
    pub action: String, // "set" | "unset"
    pub key: String,
    pub secret: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub value_preview: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScriptLogEntry {
    pub level: String, // "log" | "warn" | "error"
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScriptPhaseResult {
    pub phase: ScriptPhase,
    pub duration_ms: f64,
    pub changes: Vec<ScriptVariableChange>,
    pub logs: Vec<ScriptLogEntry>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScriptExecutionSummary {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pre_request: Option<ScriptPhaseResult>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub post_response: Option<ScriptPhaseResult>,
}

#[derive(Debug, Clone)]
pub struct ScriptRunOutput {
    pub result: ScriptPhaseResult,
    pub mutations: Vec<EnvironmentMutation>,
    pub secret_values: Vec<String>,
}

#[derive(Debug, Deserialize)]
struct JsBridgeOutput {
    #[serde(default)]
    mutations: Vec<EnvironmentMutation>,
    #[serde(default)]
    logs: Vec<ScriptLogEntry>,
    #[serde(default)]
    error: Option<String>,
}

pub const POST_RESPONSE_SNIPPETS: &[(&str, &str)] = &[
    (
        "Save JWT (data.jwt)",
        "const body = pm.response.json();\nconst jwt = body?.data?.jwt ?? body?.jwt;\nif (jwt) {\n  pm.environment.setSecret(\"jwt\", jwt);\n}",
    ),
    (
        "Save Bearer token",
        "const data = pm.response.json();\nconst token = data.token ?? data.access_token ?? data.accessToken ?? data.data?.token;\nif (token) {\n  pm.environment.setSecret(\"bearerToken\", token);\n}",
    ),
    (
        "Save auth header",
        "const header = pm.response.headers.get(\"authorization\");\nif (header) {\n  pm.environment.setSecret(\"bearerToken\", header.replace(/^Bearer\\s+/i, \"\"));\n}",
    ),
    (
        "Save JSON variable",
        "const data = pm.response.json();\nif (data.id !== undefined) {\n  pm.environment.set(\"itemId\", data.id);\n}",
    ),
];

pub const PRE_REQUEST_SNIPPETS: &[(&str, &str)] = &[
    (
        "Set timestamp",
        "pm.environment.set(\"timestamp\", String(Date.now()));",
    ),
    (
        "Set request ID",
        "pm.environment.set(\"requestId\", `req_${Date.now()}`);",
    ),
];

pub fn run_request_script(
    phase: ScriptPhase,
    code: &str,
    request: &RequestDefinition,
    response: Option<&ResponseSummary>,
    variables: &HashMap<String, String>,
    secret_keys: &HashSet<String>,
    existing_secret_values: &[String],
) -> ScriptRunOutput {
    let started = Instant::now();
    let mut known_secret_keys = secret_keys.clone();
    let mut secret_values: Vec<String> = existing_secret_values.to_vec();

    let resp_json = response.map(|r| {
        json!({
            "status": r.status.unwrap_or(0),
            "headers": r.headers,
            "bodyPreview": r.body_preview,
            "sizeBytes": r.size_bytes,
            "durationMs": r.duration_ms,
            "error": r.error,
        })
    });

    let input_payload = json!({
        "variables": variables,
        "secretKeys": secret_keys.iter().collect::<Vec<_>>(),
        "request": {
            "name": request.name,
            "method": request.method.as_str(),
            "url": request.url,
            "headers": request.headers.iter().map(|h| json!({"key": h.key, "value": h.value, "enabled": h.enabled})).collect::<Vec<_>>(),
            "query": request.query.iter().map(|q| json!({"key": q.key, "value": q.value, "enabled": q.enabled})).collect::<Vec<_>>(),
        },
        "response": resp_json,
    });

    let payload_literal = serde_json::to_string(&input_payload).unwrap_or_else(|_| "{}".to_string());
    let user_code_literal = serde_json::to_string(code).unwrap_or_else(|_| "\"\"".to_string());

    let harness = build_js_harness(&payload_literal, &user_code_literal);

    let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let mut ctx = Context::default();
        ctx.runtime_limits_mut().set_loop_iteration_limit(200_000);
        ctx.runtime_limits_mut().set_recursion_limit(256);
        match ctx.eval(Source::from_bytes(harness.as_bytes())) {
            Ok(val) => val
                .to_string(&mut ctx)
                .map(|s| s.to_std_string_escaped())
                .map_err(|e| format!("Failed reading script result: {e}")),
            Err(err) => Err(err.to_string()),
        }
    }));

    let bridge: JsBridgeOutput = match outcome {
        Ok(Ok(json_str)) => serde_json::from_str(&json_str).unwrap_or(JsBridgeOutput {
            mutations: Vec::new(),
            logs: Vec::new(),
            error: Some("Failed to decode script bridge output.".to_string()),
        }),
        Ok(Err(err)) => JsBridgeOutput {
            mutations: Vec::new(),
            logs: Vec::new(),
            error: Some(err),
        },
        Err(_) => JsBridgeOutput {
            mutations: Vec::new(),
            logs: Vec::new(),
            error: Some("Script engine panicked while executing script.".to_string()),
        },
    };

    for m in &bridge.mutations {
        let is_secret = m.secret == Some(true)
            || (m.secret != Some(false) && known_secret_keys.contains(&m.key));
        if is_secret {
            known_secret_keys.insert(m.key.clone());
            if let Some(val) = &m.value {
                if !val.is_empty() && !secret_values.contains(val) {
                    secret_values.push(val.clone());
                }
            }
        }
    }

    let changes: Vec<ScriptVariableChange> = bridge
        .mutations
        .iter()
        .map(|m| {
            let is_secret = m.secret == Some(true) || known_secret_keys.contains(&m.key);
            if m.action == "unset" {
                ScriptVariableChange {
                    action: "unset".to_string(),
                    key: m.key.clone(),
                    secret: is_secret,
                    value_preview: None,
                }
            } else {
                let raw = m.value.as_deref().unwrap_or("");
                let preview = if is_secret {
                    None
                } else {
                    let redacted = redact_secrets(raw, &secret_values);
                    if redacted.chars().count() > MAX_PREVIEW_CHARS {
                        let clipped: String = redacted.chars().take(MAX_PREVIEW_CHARS).collect();
                        Some(format!("{clipped}…"))
                    } else {
                        Some(redacted)
                    }
                };
                ScriptVariableChange {
                    action: "set".to_string(),
                    key: m.key.clone(),
                    secret: is_secret,
                    value_preview: preview,
                }
            }
        })
        .collect();

    let logs: Vec<ScriptLogEntry> = bridge
        .logs
        .into_iter()
        .map(|entry| ScriptLogEntry {
            level: entry.level,
            message: redact_secrets(&entry.message, &secret_values),
        })
        .collect();

    let error = bridge.error.map(|e| redact_secrets(&e, &secret_values));

    ScriptRunOutput {
        result: ScriptPhaseResult {
            phase,
            duration_ms: (started.elapsed().as_secs_f64() * 1000.0 * 100.0).round() / 100.0,
            changes,
            logs,
            error,
        },
        mutations: bridge.mutations,
        secret_values,
    }
}

fn build_js_harness(payload_json: &str, user_code_json: &str) -> String {
    format!(
        r#"(function() {{
  const __input = {payload_json};
  const __userCode = {user_code_json};
  const __vars = Object.assign({{}}, __input.variables || {{}});
  const __secretKeys = new Set(__input.secretKeys || []);
  const __mutations = new Map();
  const __logs = [];
  const MAX_LOGS = 50;

  function __toStr(v) {{
    if (typeof v === 'string') return v;
    if (v === null || v === undefined) return '';
    if (typeof v === 'number' || typeof v === 'boolean') return String(v);
    try {{ return JSON.stringify(v); }} catch (_) {{ return String(v); }}
  }}

  function __fmtLog(v) {{
    if (typeof v === 'string') return v;
    if (v === null || v === undefined || typeof v === 'number' || typeof v === 'boolean') return String(v);
    try {{ return JSON.stringify(v); }} catch (_) {{ return String(v); }}
  }}

  function __pushLog(level, args) {{
    if (__logs.length >= MAX_LOGS) return;
    __logs.push({{ level, message: Array.from(args).map(__fmtLog).join(' ') }});
  }}

  const __envApi = Object.freeze({{
    get(key) {{
      if (typeof key !== 'string') return undefined;
      const k = key.trim();
      return Object.prototype.hasOwnProperty.call(__vars, k) ? __vars[k] : undefined;
    }},
    has(key) {{
      if (typeof key !== 'string') return false;
      return Object.prototype.hasOwnProperty.call(__vars, key.trim());
    }},
    set(key, value, options) {{
      const k = typeof key === 'string' ? key.trim() : '';
      if (!k) throw new Error('Environment variable key must be a non-empty string.');
      const val = __toStr(value);
      const explicitSecret = options && typeof options === 'object' && typeof options.secret === 'boolean' ? options.secret : undefined;
      const isSec = explicitSecret === true || (explicitSecret !== false && __secretKeys.has(k));
      __vars[k] = val;
      if (isSec) __secretKeys.add(k);
      __mutations.set(k, {{ action: 'set', key: k, value: val, secret: explicitSecret }});
    }},
    setSecret(key, value) {{
      this.set(key, value, {{ secret: true }});
    }},
    unset(key) {{
      const k = typeof key === 'string' ? key.trim() : '';
      if (!k) return;
      delete __vars[k];
      __mutations.set(k, {{ action: 'unset', key: k }});
    }}
  }});

  let __responseApi = undefined;
  if (__input.response) {{
    const r = __input.response;
    const lowerHeaders = {{}};
    for (const [hk, hv] of Object.entries(r.headers || {{}})) {{
      lowerHeaders[hk.toLowerCase()] = hv;
    }}
    let jsonParsed = false;
    let jsonVal = undefined;
    let jsonErr = null;
    __responseApi = Object.freeze({{
      code: r.status || 0,
      status: r.status || 0,
      responseTime: r.durationMs || 0,
      sizeBytes: r.sizeBytes || 0,
      error: r.error || undefined,
      text() {{ return r.bodyPreview || ''; }},
      json() {{
        if (!jsonParsed) {{
          try {{ jsonVal = JSON.parse(r.bodyPreview || ''); }}
          catch (e) {{ jsonErr = new Error('Response body is not valid JSON: ' + (e && e.message ? e.message : 'parse error')); }}
          jsonParsed = true;
        }}
        if (jsonErr) throw jsonErr;
        return JSON.parse(JSON.stringify(jsonVal));
      }},
      headers: Object.freeze({{
        get(name) {{ return typeof name === 'string' ? lowerHeaders[name.toLowerCase()] : undefined; }},
        has(name) {{ return typeof name === 'string' && Object.prototype.hasOwnProperty.call(lowerHeaders, name.toLowerCase()); }},
        toObject() {{ return Object.assign({{}}, r.headers || {{}}); }}
      }})
    }});
  }}

  const __pmApi = Object.freeze({{
    environment: __envApi,
    variables: __envApi,
    request: Object.freeze(__input.request || {{}}),
    response: __responseApi
  }});

  const __console = Object.freeze({{
    log(...args) {{ __pushLog('log', args); }},
    info(...args) {{ __pushLog('log', args); }},
    warn(...args) {{ __pushLog('warn', args); }},
    error(...args) {{ __pushLog('error', args); }}
  }});

  const __b64chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  function __btoa(str) {{
    const s = String(str);
    let out = '', i = 0;
    while (i < s.length) {{
      const a = s.charCodeAt(i++) & 0xff;
      const b = i < s.length ? s.charCodeAt(i++) & 0xff : NaN;
      const c = i < s.length ? s.charCodeAt(i++) & 0xff : NaN;
      const n = (a << 16) | ((isNaN(b) ? 0 : b) << 8) | (isNaN(c) ? 0 : c);
      out += __b64chars[(n >> 18) & 63] + __b64chars[(n >> 12) & 63]
          + (isNaN(b) ? '=' : __b64chars[(n >> 6) & 63])
          + (isNaN(c) ? '=' : __b64chars[n & 63]);
    }}
    return out;
  }}
  function __atob(input) {{
    const str = String(input).replace(/=+$/, '');
    let out = '', bc = 0, bs = 0, idx = 0;
    for (let i = 0; i < str.length; i++) {{
      idx = __b64chars.indexOf(str.charAt(i));
      if (idx < 0) continue;
      bs = bc % 4 ? bs * 64 + idx : idx;
      if (bc++ % 4) out += String.fromCharCode(255 & (bs >> ((-2 * bc) & 6)));
    }}
    return out;
  }}

  let __error = null;
  try {{
    const __fn = new Function('pm', 'perseid', 'forger', 'env', 'console', 'atob', 'btoa', __userCode);
    __fn(__pmApi, __pmApi, __pmApi, __envApi, __console, __atob, __btoa);
  }} catch (err) {{
    __error = (err && typeof err.message === 'string') ? err.message : String(err);
  }}

  return JSON.stringify({{
    mutations: Array.from(__mutations.values()),
    logs: __logs,
    error: __error
  }});
}})();"#
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domain::DEFAULT_TIMEOUT_MS;
    use std::collections::BTreeMap;

    #[test]
    fn post_response_script_extracts_jwt_secret_and_redacts_logs() {
        let req = RequestDefinition::new_default(DEFAULT_TIMEOUT_MS);
        let mut headers = BTreeMap::new();
        headers.insert("authorization".to_string(), "Bearer tok-xyz".to_string());
        let resp = ResponseSummary {
            status: Some(200),
            headers,
            body_preview: r#"{"data":{"jwt":"eyJhbGciOiJIUzI1NiJ9.secret.sig","id":42}}"#.to_string(),
            body_data_url: None,
            size_bytes: 58,
            duration_ms: 12.0,
            truncated: None,
            error: None,
        };
        let code = r#"
            const body = pm.response.json();
            const jwt = body?.data?.jwt ?? body?.jwt;
            if (jwt) {
                pm.environment.setSecret("jwt", jwt);
                console.log("captured token:", jwt);
            }
            pm.environment.set("userId", body.data.id);
        "#;
        let out = run_request_script(
            ScriptPhase::PostResponse,
            code,
            &req,
            Some(&resp),
            &HashMap::new(),
            &HashSet::new(),
            &[],
        );
        assert_eq!(out.result.error, None);
        assert_eq!(out.mutations.len(), 2);
        let jwt_mut = out.mutations.iter().find(|m| m.key == "jwt").unwrap();
        assert_eq!(jwt_mut.secret, Some(true));
        assert_eq!(
            jwt_mut.value.as_deref(),
            Some("eyJhbGciOiJIUzI1NiJ9.secret.sig")
        );
        let id_mut = out.mutations.iter().find(|m| m.key == "userId").unwrap();
        assert_eq!(id_mut.value.as_deref(), Some("42"));
        // Secret must be redacted in console log output
        assert!(out.result.logs[0].message.contains("[REDACTED]"));
        assert!(!out.result.logs[0].message.contains("eyJhbGciOiJIUzI1NiJ9"));
    }

    #[test]
    fn pre_request_script_sets_timestamp_and_stops_infinite_loop() {
        let req = RequestDefinition::new_default(DEFAULT_TIMEOUT_MS);
        let ok = run_request_script(
            ScriptPhase::PreRequest,
            r#"pm.environment.set("reqId", `req_${Date.now()}`);"#,
            &req,
            None,
            &HashMap::new(),
            &HashSet::new(),
            &[],
        );
        assert_eq!(ok.result.error, None);
        assert!(ok.mutations[0].value.as_deref().unwrap().starts_with("req_"));

        let inf = run_request_script(
            ScriptPhase::PreRequest,
            "while (true) {}",
            &req,
            None,
            &HashMap::new(),
            &HashSet::new(),
            &[],
        );
        assert!(inf.result.error.is_some());
    }
}
