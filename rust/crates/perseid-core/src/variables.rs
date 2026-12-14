use crate::domain::{AuthConfig, Collection, CollectionFolder, KeyValue, RequestDefinition};
use chrono::Utc;
use std::collections::{HashMap, HashSet};
use thiserror::Error;
use uuid::Uuid;

#[derive(Debug, Error)]
pub enum VariableError {
    #[error("Unresolved environment variable \"{{{{{0}}}}}\".")]
    Unresolved(String),
}

pub fn normalize_http_url(value: &str) -> String {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("http://") || lower.starts_with("https://") {
        return trimmed.to_string();
    }
    if trimmed.starts_with("{{") && trimmed.contains("}}") {
        return trimmed.to_string();
    }
    if trimmed.starts_with("//") {
        return format!("http:{trimmed}");
    }
    format!("http://{trimmed}")
}

/// Interpolates `{{var}}` and dynamic `{{$uuid}}`, `{{$timestamp}}`, etc.
pub fn interpolate_variables(
    input: &str,
    variables: &HashMap<String, String>,
) -> Result<String, VariableError> {
    let mut output = String::with_capacity(input.len());
    let mut rest = input;

    while let Some(start) = rest.find("{{") {
        output.push_str(&rest[..start]);
        let after_open = &rest[start + 2..];
        let Some(end) = after_open.find("}}") else {
            output.push_str(&rest[start..]);
            return Ok(output);
        };
        let raw_key = after_open[..end].trim();
        if raw_key.is_empty() || raw_key.contains('{') || raw_key.contains('}') {
            output.push_str(&rest[start..start + 2 + end + 2]);
        } else if let Some(val) = variables.get(raw_key) {
            output.push_str(val);
        } else if let Some(dynamic) = resolve_dynamic_variable(raw_key) {
            output.push_str(&dynamic);
        } else {
            return Err(VariableError::Unresolved(raw_key.to_string()));
        }
        rest = &after_open[end + 2..];
    }

    output.push_str(rest);
    Ok(output)
}

/// Extracts unique `{{variable}}` names appearing in `input` in order of first appearance.
pub fn extract_variable_tokens(input: &str) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut tokens = Vec::new();
    let mut rest = input;
    while let Some(start) = rest.find("{{") {
        let after_open = &rest[start + 2..];
        let Some(end) = after_open.find("}}") else {
            break;
        };
        let raw_key = after_open[..end].trim();
        if !raw_key.is_empty() && !raw_key.contains('{') && !raw_key.contains('}') {
            if seen.insert(raw_key.to_string()) {
                tokens.push(raw_key.to_string());
            }
        }
        rest = &after_open[end + 2..];
    }
    tokens
}

pub fn resolve_dynamic_variable(raw_key: &str) -> Option<String> {
    let trimmed = raw_key.trim();
    if !trimmed.starts_with('$') {
        return None;
    }

    let (name, args): (String, Vec<&str>) = if let Some(open_paren) = trimmed.find('(') {
        if !trimmed.ends_with(')') {
            return None;
        }
        let fn_name = trimmed[..open_paren].to_ascii_lowercase();
        let inner = &trimmed[open_paren + 1..trimmed.len() - 1];
        let parsed_args = inner
            .split(',')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .collect();
        (fn_name, parsed_args)
    } else {
        (trimmed.to_ascii_lowercase(), Vec::new())
    };

    let now = Utc::now();
    match name.as_str() {
        "$uuid" | "$guid" | "$randomuuid" => Some(Uuid::new_v4().to_string()),
        "$timestamp" => Some(now.timestamp().to_string()),
        "$timestampms" => Some(now.timestamp_millis().to_string()),
        "$isodate" | "$isotimestamp" => Some(now.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)),
        "$date" => Some(now.format("%Y-%m-%d").to_string()),
        "$randomint" => {
            let (lo, hi) = parse_int_range(&args);
            let span = (hi - lo).saturating_add(1).max(1) as u64;
            let n = random_u64() % span;
            Some((lo + n as i64).to_string())
        }
        "$randomemail" => {
            let suffix = random_chars(b"abcdefghijklmnopqrstuvwxyz0123456789", 6);
            Some(format!("user.{suffix}@example.test"))
        }
        "$randomalpha" => {
            let len = args.first().and_then(|s| s.parse::<usize>().ok()).unwrap_or(8);
            Some(random_chars(
                b"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789",
                len.clamp(1, 128),
            ))
        }
        "$randomhex" => {
            let len = args.first().and_then(|s| s.parse::<usize>().ok()).unwrap_or(8);
            Some(random_chars(b"0123456789abcdef", len.clamp(1, 128)))
        }
        "$randombool" => Some(if random_u64() & 1 == 0 { "true" } else { "false" }.to_string()),
        "$randomphone" => Some(format!("+628{}", random_chars(b"0123456789", 10))),
        _ => None,
    }
}

fn parse_int_range(args: &[&str]) -> (i64, i64) {
    match args {
        [] => (0, 9999),
        [max_s] => {
            if let Ok(max) = max_s.parse::<i64>() {
                if max >= 0 {
                    return (0, max);
                }
            }
            (0, 9999)
        }
        [min_s, max_s, ..] => {
            if let (Ok(a), Ok(b)) = (min_s.parse::<i64>(), max_s.parse::<i64>()) {
                return (a.min(b), a.max(b));
            }
            (0, 9999)
        }
    }
}

fn random_u64() -> u64 {
    let bytes = *Uuid::new_v4().as_bytes();
    u64::from_le_bytes([
        bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5], bytes[6], bytes[7],
    ])
}

fn random_chars(alphabet: &[u8], len: usize) -> String {
    let mut out = String::with_capacity(len);
    let mut seed = random_u64();
    for i in 0..len {
        if i % 8 == 0 && i > 0 {
            seed = random_u64();
        }
        seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1);
        let idx = (seed >> 33) as usize % alphabet.len();
        out.push(alphabet[idx] as char);
    }
    out
}

#[derive(Debug, Clone)]
struct AncestorNode<'a> {
    auth: Option<&'a AuthConfig>,
    headers: Option<&'a [KeyValue]>,
}

fn find_ancestors_in_folder<'a>(
    folder: &'a CollectionFolder,
    request_id: &str,
    trail: &mut Vec<AncestorNode<'a>>,
) -> bool {
    trail.push(AncestorNode {
        auth: folder.auth.as_ref(),
        headers: folder.headers.as_deref(),
    });
    if folder.requests.iter().any(|r| r.id == request_id) {
        return true;
    }
    for child in &folder.folders {
        if find_ancestors_in_folder(child, request_id, trail) {
            return true;
        }
    }
    trail.pop();
    false
}

/// Resolves inherited auth and headers from ancestor collection/folders matching `src/shared/inheritance.ts`.
pub fn resolve_effective_request(
    request: &RequestDefinition,
    collections: &[Collection],
) -> RequestDefinition {
    let mut ancestors = Vec::new();
    let mut found = false;
    for collection in collections {
        ancestors.clear();
        ancestors.push(AncestorNode {
            auth: collection.auth.as_ref(),
            headers: collection.headers.as_deref(),
        });
        if collection.requests.iter().any(|r| r.id == request.id) {
            found = true;
            break;
        }
        for folder in &collection.folders {
            if find_ancestors_in_folder(folder, &request.id, &mut ancestors) {
                found = true;
                break;
            }
        }
        if found {
            break;
        }
    }

    if !found {
        let mut effective = request.clone();
        if matches!(effective.auth, AuthConfig::Inherit) {
            effective.auth = AuthConfig::None;
        }
        return effective;
    }

    let inherited_auth = ancestors
        .iter()
        .rev()
        .filter_map(|node| node.auth)
        .find(|auth| !matches!(auth, AuthConfig::None | AuthConfig::Inherit))
        .cloned();

    let request_keys: HashSet<String> = request
        .headers
        .iter()
        .filter(|h| h.enabled && !h.key.trim().is_empty())
        .map(|h| h.key.trim().to_ascii_lowercase())
        .collect();

    let mut ancestor_order: Vec<String> = Vec::new();
    let mut ancestor_headers: HashMap<String, KeyValue> = HashMap::new();
    for node in &ancestors {
        if let Some(headers) = node.headers {
            for header in headers {
                if !header.enabled || header.key.trim().is_empty() {
                    continue;
                }
                let lower = header.key.trim().to_ascii_lowercase();
                if !ancestor_headers.contains_key(&lower) {
                    ancestor_order.push(lower.clone());
                }
                ancestor_headers.insert(lower, header.clone());
            }
        }
    }

    let mut merged_headers = Vec::new();
    for key in ancestor_order {
        if !request_keys.contains(&key) {
            if let Some(h) = ancestor_headers.remove(&key) {
                merged_headers.push(h);
            }
        }
    }
    merged_headers.extend(request.headers.clone());

    let mut effective = request.clone();
    effective.headers = merged_headers;
    if matches!(effective.auth, AuthConfig::Inherit) {
        effective.auth = inherited_auth.unwrap_or(AuthConfig::None);
    }
    effective
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn interpolates_env_and_dynamic_variables() {
        let mut vars = HashMap::new();
        vars.insert("baseUrl".to_string(), "http://127.0.0.1:8787".to_string());
        let out = interpolate_variables("{{baseUrl}}/api/items/{{$uuid}}", &vars).unwrap();
        assert!(out.starts_with("http://127.0.0.1:8787/api/items/"));
        assert_eq!(out.len(), "http://127.0.0.1:8787/api/items/".len() + 36);
    }

    #[test]
    fn errors_on_unresolved_variable() {
        let vars = HashMap::new();
        let err = interpolate_variables("{{missing}}/test", &vars).unwrap_err();
        assert!(err.to_string().contains("{{missing}}"));
    }
}
