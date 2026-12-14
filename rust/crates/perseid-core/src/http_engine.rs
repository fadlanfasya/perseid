use crate::domain::{
    ApiKeyPlacement, AuthConfig, Environment, FileEncodingMode, HttpMethod, MultipartField,
    RawFormat, RequestBody, RequestDefinition, ResponseSummary, WorkspaceSettings,
};
use crate::variables::{interpolate_variables, normalize_http_url};
use base64::Engine;
use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::io::Read;
use std::path::Path;
use std::time::{Duration, Instant};
use url::Url;
use uuid::Uuid;

pub const MAX_RESPONSE_BYTES: usize = 5 * 1024 * 1024;

#[derive(Debug, Clone, Default)]
pub struct RuntimeContext {
    pub variables: HashMap<String, String>,
    pub secrets_by_id: HashMap<String, String>,
    pub allow_insecure_tls: bool,
    pub proxy_url: Option<String>,
}

impl RuntimeContext {
    pub fn from_environment(
        env: Option<&Environment>,
        settings: &WorkspaceSettings,
    ) -> Self {
        let mut variables = HashMap::new();
        let mut secrets_by_id = HashMap::new();

        if let Some(environment) = env {
            for var in &environment.variables {
                if !var.enabled || var.key.trim().is_empty() {
                    continue;
                }
                let key = var.key.trim().to_string();
                // Allow PERSEID_VAR_<KEY> runtime override for secrets/variables.
                let env_override = std::env::var(format!("PERSEID_VAR_{}", key)).ok();
                if var.secret {
                    if let Some(val) = env_override {
                        variables.insert(key, val.clone());
                        secrets_by_id.insert(var.id.clone(), val);
                    } else if !var.value.is_empty() {
                        variables.insert(key, var.value.clone());
                        secrets_by_id.insert(var.id.clone(), var.value.clone());
                    }
                } else {
                    let val = env_override.unwrap_or_else(|| var.value.clone());
                    variables.insert(key, val);
                }
            }
        }

        Self {
            variables,
            secrets_by_id,
            allow_insecure_tls: settings.allow_insecure_tls.unwrap_or(false),
            proxy_url: settings.proxy_url.clone().filter(|s| !s.trim().is_empty()),
        }
    }
}

pub fn execute_http_request(
    request: &RequestDefinition,
    runtime: &RuntimeContext,
) -> ResponseSummary {
    let started = Instant::now();
    let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        execute_inner(request, runtime, started)
    }));
    match outcome {
        Ok(Ok(summary)) => summary,
        Ok(Err(err)) => ResponseSummary {
            status: None,
            headers: BTreeMap::new(),
            body_preview: String::new(),
            body_data_url: None,
            size_bytes: 0,
            duration_ms: started.elapsed().as_secs_f64() * 1000.0,
            truncated: None,
            error: Some(err),
        },
        Err(payload) => {
            let msg = payload
                .downcast_ref::<&str>()
                .map(|s| (*s).to_string())
                .or_else(|| payload.downcast_ref::<String>().cloned())
                .unwrap_or_else(|| "Unexpected panic during HTTP execution.".to_string());
            ResponseSummary {
                status: None,
                headers: BTreeMap::new(),
                body_preview: String::new(),
                body_data_url: None,
                size_bytes: 0,
                duration_ms: started.elapsed().as_secs_f64() * 1000.0,
                truncated: None,
                error: Some(format!("HTTP engine panic: {msg}")),
            }
        }
    }
}

fn execute_inner(
    request: &RequestDefinition,
    runtime: &RuntimeContext,
    started: Instant,
) -> Result<ResponseSummary, String> {
    let normalized = normalize_http_url(&request.url);
    if normalized.is_empty() {
        return Err("Request URL is empty.".to_string());
    }
    let resolved_url_raw = interpolate_variables(&normalized, &runtime.variables)
        .map_err(|e| e.to_string())?;
    let resolved_url = normalize_http_url(&resolved_url_raw);
    let mut parsed_url = Url::parse(&resolved_url)
        .map_err(|e| format!("Invalid URL \"{resolved_url}\": {e}"))?;

    if parsed_url.scheme() != "http" && parsed_url.scheme() != "https" {
        return Err("Only http:// and https:// URLs are supported.".to_string());
    }

    // Append enabled query parameters
    {
        let mut pairs = parsed_url.query_pairs_mut();
        for param in &request.query {
            if !param.enabled || param.key.trim().is_empty() {
                continue;
            }
            let k = interpolate_variables(&param.key, &runtime.variables)
                .map_err(|e| e.to_string())?;
            let v = interpolate_variables(&param.value, &runtime.variables)
                .map_err(|e| e.to_string())?;
            pairs.append_pair(&k, &v);
        }
    }

    // Collect headers
    let mut headers: Vec<(String, String)> = Vec::new();
    for h in &request.headers {
        if !h.enabled || h.key.trim().is_empty() {
            continue;
        }
        let k = interpolate_variables(h.key.trim(), &runtime.variables)
            .map_err(|e| e.to_string())?;
        let v = interpolate_variables(&h.value, &runtime.variables)
            .map_err(|e| e.to_string())?;
        headers.push((k, v));
    }

    // Apply authentication
    match &request.auth {
        AuthConfig::None | AuthConfig::Inherit => {}
        AuthConfig::Basic {
            username,
            password_secret_id,
        } => {
            let user = interpolate_variables(username, &runtime.variables)
                .map_err(|e| e.to_string())?;
            let pass = runtime
                .secrets_by_id
                .get(password_secret_id)
                .cloned()
                .ok_or_else(|| "Selected Basic Auth secret is missing or empty.".to_string())?;
            let token = base64::engine::general_purpose::STANDARD
                .encode(format!("{user}:{pass}").as_bytes());
            set_header_if_absent(&mut headers, "Authorization", format!("Basic {token}"));
        }
        AuthConfig::Bearer { token_secret_id } => {
            let token = runtime
                .secrets_by_id
                .get(token_secret_id)
                .cloned()
                .ok_or_else(|| "Selected Bearer token secret is missing or empty.".to_string())?;
            set_header_if_absent(&mut headers, "Authorization", format!("Bearer {token}"));
        }
        AuthConfig::ApiKey {
            key,
            placement,
            value_secret_id,
        } => {
            let k = interpolate_variables(key, &runtime.variables).map_err(|e| e.to_string())?;
            let val = runtime
                .secrets_by_id
                .get(value_secret_id)
                .cloned()
                .ok_or_else(|| "Selected API key secret is missing or empty.".to_string())?;
            match placement {
                ApiKeyPlacement::Header => set_header_if_absent(&mut headers, &k, val),
                ApiKeyPlacement::Query => {
                    parsed_url.query_pairs_mut().append_pair(&k, &val);
                }
            }
        }
    }

    // Build body bytes
    let body_bytes = build_body(&request.body, &runtime.variables, &mut headers)?;

    // Configure ureq agent with Windows native SChannel TLS + platform root certs explicitly enabled.
    let tls = ureq::tls::TlsConfig::builder()
        .provider(ureq::tls::TlsProvider::NativeTls)
        .root_certs(ureq::tls::RootCerts::PlatformVerifier)
        .disable_verification(runtime.allow_insecure_tls)
        .build();

    let mut cfg_builder = ureq::Agent::config_builder()
        .http_status_as_error(false)
        .tls_config(tls)
        .timeout_global(Some(Duration::from_millis(request.timeout_ms.max(100))));

    if let Some(proxy_str) = &runtime.proxy_url {
        let proxy = ureq::Proxy::new(proxy_str)
            .map_err(|e| format!("Invalid proxy URL \"{proxy_str}\": {e}"))?;
        cfg_builder = cfg_builder.proxy(Some(proxy));
    }

    let agent: ureq::Agent = cfg_builder.build().into();
    let url_str = parsed_url.as_str();

    let response = match request.method {
        HttpMethod::Get => {
            let mut req = agent.get(url_str);
            for (k, v) in &headers {
                req = req.header(k.as_str(), v.as_str());
            }
            req.call()
        }
        HttpMethod::Head => {
            let mut req = agent.head(url_str);
            for (k, v) in &headers {
                req = req.header(k.as_str(), v.as_str());
            }
            req.call()
        }
        HttpMethod::Delete => {
            if let Some(bytes) = body_bytes {
                let mut req = agent.delete(url_str).force_send_body();
                for (k, v) in &headers {
                    req = req.header(k.as_str(), v.as_str());
                }
                req.send(&bytes[..])
            } else {
                let mut req = agent.delete(url_str);
                for (k, v) in &headers {
                    req = req.header(k.as_str(), v.as_str());
                }
                req.call()
            }
        }
        HttpMethod::Options => {
            let mut req = agent.options(url_str);
            for (k, v) in &headers {
                req = req.header(k.as_str(), v.as_str());
            }
            req.call()
        }
        HttpMethod::Post => {
            let mut req = agent.post(url_str);
            for (k, v) in &headers {
                req = req.header(k.as_str(), v.as_str());
            }
            match body_bytes {
                Some(bytes) => req.send(&bytes[..]),
                None => req.send_empty(),
            }
        }
        HttpMethod::Put => {
            let mut req = agent.put(url_str);
            for (k, v) in &headers {
                req = req.header(k.as_str(), v.as_str());
            }
            match body_bytes {
                Some(bytes) => req.send(&bytes[..]),
                None => req.send_empty(),
            }
        }
        HttpMethod::Patch => {
            let mut req = agent.patch(url_str);
            for (k, v) in &headers {
                req = req.header(k.as_str(), v.as_str());
            }
            match body_bytes {
                Some(bytes) => req.send(&bytes[..]),
                None => req.send_empty(),
            }
        }
    }
    .map_err(|e| format!("Network error: {e}"))?;

    let status = response.status().as_u16();
    let mut resp_headers = BTreeMap::new();
    for (name, value) in response.headers() {
        let key = name.as_str().to_ascii_lowercase();
        let val = value.to_str().unwrap_or("").to_string();
        resp_headers
            .entry(key)
            .and_modify(|existing: &mut String| {
                existing.push_str(", ");
                existing.push_str(&val);
            })
            .or_insert(val);
    }

    let declared_len = resp_headers
        .get("content-length")
        .and_then(|v| v.parse::<usize>().ok());

    let mut body = response.into_body();
    let mut reader = body.as_reader();
    let mut buffer = Vec::new();
    let mut chunk = [0u8; 16 * 1024];
    let mut truncated = false;

    loop {
        let n = reader
            .read(&mut chunk)
            .map_err(|e| format!("Failed reading response body: {e}"))?;
        if n == 0 {
            break;
        }
        let remaining = MAX_RESPONSE_BYTES.saturating_sub(buffer.len());
        if n > remaining {
            buffer.extend_from_slice(&chunk[..remaining]);
            truncated = true;
            break;
        }
        buffer.extend_from_slice(&chunk[..n]);
    }

    let size_bytes = declared_len.unwrap_or(buffer.len());
    let body_preview = String::from_utf8_lossy(&buffer).into_owned();

    Ok(ResponseSummary {
        status: Some(status),
        headers: resp_headers,
        body_preview,
        body_data_url: None,
        size_bytes,
        duration_ms: started.elapsed().as_secs_f64() * 1000.0,
        truncated: if truncated { Some(true) } else { None },
        error: None,
    })
}

fn has_header(headers: &[(String, String)], name: &str) -> bool {
    headers
        .iter()
        .any(|(k, _)| k.eq_ignore_ascii_case(name))
}

fn set_header_if_absent(headers: &mut Vec<(String, String)>, name: &str, value: String) {
    if !has_header(headers, name) {
        headers.push((name.to_string(), value));
    }
}

fn build_body(
    body: &RequestBody,
    variables: &HashMap<String, String>,
    headers: &mut Vec<(String, String)>,
) -> Result<Option<Vec<u8>>, String> {
    match body {
        RequestBody::None => Ok(None),
        RequestBody::Raw { format, content } => {
            let resolved = interpolate_variables(content, variables).map_err(|e| e.to_string())?;
            let ct = match format {
                RawFormat::Json => "application/json; charset=utf-8",
                RawFormat::Xml => "application/xml; charset=utf-8",
                RawFormat::Text => "text/plain; charset=utf-8",
            };
            set_header_if_absent(headers, "Content-Type", ct.to_string());
            Ok(Some(resolved.into_bytes()))
        }
        RequestBody::Graphql { query, variables: vars } => {
            let resolved_q = interpolate_variables(query, variables).map_err(|e| e.to_string())?;
            let resolved_v = interpolate_variables(vars, variables)
                .map_err(|e| e.to_string())?;
            let trimmed_v = resolved_v.trim();
            let payload = if trimmed_v.is_empty() {
                serde_json::json!({ "query": resolved_q })
            } else {
                let parsed: serde_json::Value = serde_json::from_str(trimmed_v)
                    .map_err(|e| format!("GraphQL variables must be valid JSON: {e}"))?;
                serde_json::json!({ "query": resolved_q, "variables": parsed })
            };
            set_header_if_absent(headers, "Content-Type", "application/json; charset=utf-8".to_string());
            Ok(Some(payload.to_string().into_bytes()))
        }
        RequestBody::Urlencoded { fields } => {
            let mut serializer = url::form_urlencoded::Serializer::new(String::new());
            for field in fields {
                if !field.enabled {
                    continue;
                }
                let k = interpolate_variables(&field.key, variables).map_err(|e| e.to_string())?;
                let v = interpolate_variables(&field.value, variables).map_err(|e| e.to_string())?;
                serializer.append_pair(&k, &v);
            }
            set_header_if_absent(
                headers,
                "Content-Type",
                "application/x-www-form-urlencoded; charset=utf-8".to_string(),
            );
            Ok(Some(serializer.finish().into_bytes()))
        }
        RequestBody::Multipart { fields } => {
            let boundary = format!("----PerseidBoundary{}", Uuid::new_v4().simple());
            let mut out = Vec::new();
            for field in fields {
                match field {
                    MultipartField::Text {
                        key,
                        value,
                        enabled,
                        ..
                    } => {
                        if !enabled {
                            continue;
                        }
                        let k = interpolate_variables(key, variables).map_err(|e| e.to_string())?;
                        let v = interpolate_variables(value, variables).map_err(|e| e.to_string())?;
                        out.extend_from_slice(format!("--{boundary}\r\n").as_bytes());
                        out.extend_from_slice(
                            format!("Content-Disposition: form-data; name=\"{k}\"\r\n\r\n")
                                .as_bytes(),
                        );
                        out.extend_from_slice(v.as_bytes());
                        out.extend_from_slice(b"\r\n");
                    }
                    MultipartField::File {
                        key,
                        file_path,
                        encoding,
                        enabled,
                        ..
                    } => {
                        if !enabled {
                            continue;
                        }
                        let k = interpolate_variables(key, variables).map_err(|e| e.to_string())?;
                        let path_str = interpolate_variables(file_path, variables)
                            .map_err(|e| e.to_string())?;
                        let bytes = fs::read(&path_str)
                            .map_err(|e| format!("Failed reading file \"{path_str}\": {e}"))?;
                        let mode = encoding.unwrap_or(FileEncodingMode::File);
                        out.extend_from_slice(format!("--{boundary}\r\n").as_bytes());
                        match mode {
                            FileEncodingMode::File => {
                                let file_name = Path::new(&path_str)
                                    .file_name()
                                    .and_then(|s| s.to_str())
                                    .unwrap_or("upload.bin");
                                out.extend_from_slice(
                                    format!(
                                        "Content-Disposition: form-data; name=\"{k}\"; filename=\"{file_name}\"\r\nContent-Type: application/octet-stream\r\n\r\n"
                                    )
                                    .as_bytes(),
                                );
                                out.extend_from_slice(&bytes);
                            }
                            FileEncodingMode::Base64 => {
                                let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
                                out.extend_from_slice(
                                    format!("Content-Disposition: form-data; name=\"{k}\"\r\n\r\n")
                                        .as_bytes(),
                                );
                                out.extend_from_slice(b64.as_bytes());
                            }
                            FileEncodingMode::DataUrl => {
                                let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
                                out.extend_from_slice(
                                    format!("Content-Disposition: form-data; name=\"{k}\"\r\n\r\n")
                                        .as_bytes(),
                                );
                                out.extend_from_slice(
                                    format!("data:application/octet-stream;base64,{b64}").as_bytes(),
                                );
                            }
                        }
                        out.extend_from_slice(b"\r\n");
                    }
                }
            }
            out.extend_from_slice(format!("--{boundary}--\r\n").as_bytes());
            headers.retain(|(k, _)| !k.eq_ignore_ascii_case("content-type"));
            headers.push((
                "Content-Type".to_string(),
                format!("multipart/form-data; boundary={boundary}"),
            ));
            Ok(Some(out))
        }
    }
}

pub fn pretty_format_body(body: &str) -> String {
    match serde_json::from_str::<serde_json::Value>(body) {
        Ok(val) => serde_json::to_string_pretty(&val).unwrap_or_else(|_| body.to_string()),
        Err(_) => body.to_string(),
    }
}

pub fn format_bytes(bytes: usize) -> String {
    if bytes < 1024 {
        format!("{bytes} B")
    } else if bytes < 1024 * 1024 {
        format!("{:.1} KB", bytes as f64 / 1024.0)
    } else {
        format!("{:.1} MB", bytes as f64 / (1024.0 * 1024.0))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use std::net::TcpListener;

    #[test]
    fn executes_local_http_get_and_parses_headers() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let handle = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut buf = [0u8; 1024];
            let _ = stream.read(&mut buf);
            let resp = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nX-Test: ok\r\nContent-Length: 15\r\n\r\n{\"status\":\"ok\"}";
            stream.write_all(resp.as_bytes()).unwrap();
        });

        let mut req = RequestDefinition::new_default(5_000);
        req.url = format!("http://{addr}/api/health");
        let resp = execute_http_request(&req, &RuntimeContext::default());
        handle.join().unwrap();

        assert_eq!(resp.status, Some(200));
        assert_eq!(resp.error, None);
        assert_eq!(resp.body_preview, "{\"status\":\"ok\"}");
        assert_eq!(resp.headers.get("x-test").map(String::as_str), Some("ok"));
    }

    #[test]
    fn https_tls_config_initializes_without_webpki_panic() {
        let mut req = RequestDefinition::new_default(500);
        // Local closed port over HTTPS exercises full NativeTls + PlatformVerifier config without external network.
        req.url = "https://127.0.0.1:1/health".to_string();
        let resp = execute_http_request(&req, &RuntimeContext::default());
        let err = resp.error.unwrap_or_default();
        assert!(
            !err.contains("WebPki") && !err.contains("panic"),
            "unexpected TLS config panic: {err}"
        );
    }
}
