use crate::domain::{
    Collection, CollectionFolder, DEFAULT_TIMEOUT_MS, HttpMethod, KeyValue, RawFormat, RequestBody,
    RequestDefinition,
};
use serde_json::Value;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ImportFormat {
    Postman,
    OpenApi,
    Perseid,
    Curl,
}

impl ImportFormat {
    pub fn label(&self) -> &'static str {
        match self {
            ImportFormat::Postman => "Postman Collection",
            ImportFormat::OpenApi => "OpenAPI 3.x",
            ImportFormat::Perseid => "Perseid Collection",
            ImportFormat::Curl => "cURL Command",
        }
    }
}

#[derive(Debug, Clone)]
pub struct ImportResult {
    pub format: ImportFormat,
    pub collections: Vec<Collection>,
    pub folder_count: usize,
    pub request_count: usize,
    pub warnings: Vec<String>,
}

pub fn is_curl_command(input: &str) -> bool {
    let trimmed = input.trim_start();
    trimmed.starts_with("curl ") || trimmed.starts_with("curl\t") || trimmed.starts_with("curl\n")
}

pub fn import_content(raw: &str, name_override: Option<&str>) -> Result<ImportResult, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Paste Postman JSON, OpenAPI 3.x JSON, Perseid JSON, or a cURL command.".to_string());
    }

    if is_curl_command(trimmed) {
        let req = parse_curl_command(trimmed)?;
        let mut col = Collection::new(
            name_override
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("Imported cURL"),
        );
        col.requests.push(req);
        return Ok(ImportResult {
            format: ImportFormat::Curl,
            collections: vec![col],
            folder_count: 0,
            request_count: 1,
            warnings: Vec::new(),
        });
    }

    let val: Value =
        serde_json::from_str(trimmed).map_err(|e| format!("Invalid JSON (or cURL): {e}"))?;

    // 1. OpenAPI 3.x
    if val.get("openapi").is_some() && val.get("paths").is_some() {
        let mut col = parse_openapi(&val)?;
        if let Some(override_name) = name_override.map(str::trim).filter(|s| !s.is_empty()) {
            col.name = override_name.to_string();
        }
        let (fc, rc) = count_collection(&col);
        return Ok(ImportResult {
            format: ImportFormat::OpenApi,
            collections: vec![col],
            folder_count: fc,
            request_count: rc,
            warnings: Vec::new(),
        });
    }

    // 2. Postman v2.0 / v2.1
    if val.get("info").is_some() && val.get("item").is_some() {
        let mut col = parse_postman(&val)?;
        if let Some(override_name) = name_override.map(str::trim).filter(|s| !s.is_empty()) {
            col.name = override_name.to_string();
        }
        let (fc, rc) = count_collection(&col);
        return Ok(ImportResult {
            format: ImportFormat::Postman,
            collections: vec![col],
            folder_count: fc,
            request_count: rc,
            warnings: Vec::new(),
        });
    }

    // 3. Perseid Collection or Workspace JSON
    if let Ok(mut col) = serde_json::from_value::<Collection>(val.clone()) {
        if let Some(override_name) = name_override.map(str::trim).filter(|s| !s.is_empty()) {
            col.name = override_name.to_string();
        }
        let (fc, rc) = count_collection(&col);
        return Ok(ImportResult {
            format: ImportFormat::Perseid,
            collections: vec![col],
            folder_count: fc,
            request_count: rc,
            warnings: Vec::new(),
        });
    }

    Err("Unrecognized format. Supported: Postman Collection JSON, OpenAPI 3.x JSON, Perseid Collection JSON, or cURL.".to_string())
}

pub fn parse_curl_command(input: &str) -> Result<RequestDefinition, String> {
    let cleaned = input.replace("\\\r\n", " ").replace("\\\n", " ");
    let tokens = shell_split(&cleaned);
    if tokens.is_empty() || !tokens[0].eq_ignore_ascii_case("curl") {
        return Err("Not a valid curl command.".to_string());
    }

    let mut method: Option<HttpMethod> = None;
    let mut url: Option<String> = None;
    let mut headers: Vec<KeyValue> = Vec::new();
    let mut body_parts: Vec<String> = Vec::new();

    let mut i = 1;
    while i < tokens.len() {
        let tok = tokens[i].as_str();
        match tok {
            "-X" | "--request" => {
                i += 1;
                if let Some(m) = tokens.get(i) {
                    method = parse_method(m);
                }
            }
            "-H" | "--header" => {
                i += 1;
                if let Some(h) = tokens.get(i) {
                    if let Some((k, v)) = h.split_once(':') {
                        headers.push(KeyValue::new(k.trim(), v.trim()));
                    }
                }
            }
            "-d" | "--data" | "--data-raw" | "--data-binary" | "--data-ascii" => {
                i += 1;
                if let Some(d) = tokens.get(i) {
                    body_parts.push(d.clone());
                }
            }
            "--url" => {
                i += 1;
                if let Some(u) = tokens.get(i) {
                    url = Some(u.clone());
                }
            }
            other if !other.starts_with('-') => {
                if url.is_none() {
                    url = Some(other.to_string());
                }
            }
            _ => {}
        }
        i += 1;
    }

    let final_url = url.ok_or_else(|| "No URL found in curl command.".to_string())?;
    let body = if body_parts.is_empty() {
        RequestBody::None
    } else {
        let joined = body_parts.join("&");
        let is_json = joined.trim_start().starts_with('{') || joined.trim_start().starts_with('[');
        RequestBody::Raw {
            format: if is_json { RawFormat::Json } else { RawFormat::Text },
            content: joined,
        }
    };
    let final_method = method.unwrap_or(if matches!(body, RequestBody::None) {
        HttpMethod::Get
    } else {
        HttpMethod::Post
    });

    let mut req = RequestDefinition::new_default(DEFAULT_TIMEOUT_MS);
    req.name = final_url
        .split('?')
        .next()
        .and_then(|s| s.rsplit('/').find(|seg| !seg.is_empty()))
        .map(|seg| format!("{} /{}", final_method.as_str(), seg))
        .unwrap_or_else(|| format!("{} Request", final_method.as_str()));
    req.method = final_method;
    req.url = final_url;
    req.headers = headers;
    req.body = body;
    Ok(req)
}

fn shell_split(input: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut in_single = false;
    let mut in_double = false;
    let mut escaped = false;

    for ch in input.chars() {
        if escaped {
            cur.push(ch);
            escaped = false;
            continue;
        }
        if ch == '\\' && !in_single {
            escaped = true;
            continue;
        }
        if ch == '\'' && !in_double {
            in_single = !in_single;
            continue;
        }
        if ch == '"' && !in_single {
            in_double = !in_double;
            continue;
        }
        if ch.is_whitespace() && !in_single && !in_double {
            if !cur.is_empty() {
                out.push(std::mem::take(&mut cur));
            }
        } else {
            cur.push(ch);
        }
    }
    if !cur.is_empty() {
        out.push(cur);
    }
    out
}

fn parse_method(s: &str) -> Option<HttpMethod> {
    match s.trim().to_ascii_uppercase().as_str() {
        "GET" => Some(HttpMethod::Get),
        "POST" => Some(HttpMethod::Post),
        "PUT" => Some(HttpMethod::Put),
        "PATCH" => Some(HttpMethod::Patch),
        "DELETE" => Some(HttpMethod::Delete),
        "HEAD" => Some(HttpMethod::Head),
        "OPTIONS" => Some(HttpMethod::Options),
        _ => None,
    }
}

fn parse_postman(val: &Value) -> Result<Collection, String> {
    let name = val
        .get("info")
        .and_then(|i| i.get("name"))
        .and_then(Value::as_str)
        .unwrap_or("Imported Postman Collection");
    let mut col = Collection::new(name);
    if let Some(items) = val.get("item").and_then(Value::as_array) {
        for item in items {
            if item.get("item").is_some() {
                col.folders.push(parse_postman_folder(item));
            } else if let Some(req) = parse_postman_request(item) {
                col.requests.push(req);
            }
        }
    }
    Ok(col)
}

fn parse_postman_folder(item: &Value) -> CollectionFolder {
    let name = item.get("name").and_then(Value::as_str).unwrap_or("Folder");
    let mut folder = CollectionFolder::new(name);
    if let Some(children) = item.get("item").and_then(Value::as_array) {
        for child in children {
            if child.get("item").is_some() {
                folder.folders.push(parse_postman_folder(child));
            } else if let Some(req) = parse_postman_request(child) {
                folder.requests.push(req);
            }
        }
    }
    folder
}

fn parse_postman_request(item: &Value) -> Option<RequestDefinition> {
    let req_obj = item.get("request")?;
    let name = item
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or("Untitled Request");
    let method = req_obj
        .get("method")
        .and_then(Value::as_str)
        .and_then(parse_method)
        .unwrap_or(HttpMethod::Get);

    let (url, query) = match req_obj.get("url") {
        Some(Value::String(s)) => (s.clone(), Vec::new()),
        Some(Value::Object(map)) => {
            let raw = map
                .get("raw")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let base = raw.split('?').next().unwrap_or(&raw).to_string();
            let mut q = Vec::new();
            if let Some(arr) = map.get("query").and_then(Value::as_array) {
                for entry in arr {
                    let k = entry.get("key").and_then(Value::as_str).unwrap_or("");
                    let v = entry.get("value").and_then(Value::as_str).unwrap_or("");
                    let disabled = entry.get("disabled").and_then(Value::as_bool).unwrap_or(false);
                    let mut kv = KeyValue::new(k, v);
                    kv.enabled = !disabled;
                    q.push(kv);
                }
            }
            (base, q)
        }
        _ => (String::new(), Vec::new()),
    };

    let mut headers = Vec::new();
    if let Some(arr) = req_obj.get("header").and_then(Value::as_array) {
        for h in arr {
            let k = h.get("key").and_then(Value::as_str).unwrap_or("");
            let v = h.get("value").and_then(Value::as_str).unwrap_or("");
            let disabled = h.get("disabled").and_then(Value::as_bool).unwrap_or(false);
            let mut kv = KeyValue::new(k, v);
            kv.enabled = !disabled;
            headers.push(kv);
        }
    }

    let body = match req_obj.get("body") {
        Some(b) => match b.get("mode").and_then(Value::as_str) {
            Some("raw") => {
                let content = b.get("raw").and_then(Value::as_str).unwrap_or("").to_string();
                let lang = b
                    .get("options")
                    .and_then(|o| o.get("raw"))
                    .and_then(|r| r.get("language"))
                    .and_then(Value::as_str)
                    .unwrap_or("json");
                let format = match lang {
                    "xml" => RawFormat::Xml,
                    "text" => RawFormat::Text,
                    _ => RawFormat::Json,
                };
                RequestBody::Raw { format, content }
            }
            Some("urlencoded") => {
                let mut fields = Vec::new();
                if let Some(arr) = b.get("urlencoded").and_then(Value::as_array) {
                    for f in arr {
                        let k = f.get("key").and_then(Value::as_str).unwrap_or("");
                        let v = f.get("value").and_then(Value::as_str).unwrap_or("");
                        fields.push(KeyValue::new(k, v));
                    }
                }
                RequestBody::Urlencoded { fields }
            }
            _ => RequestBody::None,
        },
        None => RequestBody::None,
    };

    let mut req = RequestDefinition::new_default(DEFAULT_TIMEOUT_MS);
    req.name = name.to_string();
    req.method = method;
    req.url = url;
    req.query = query;
    req.headers = headers;
    req.body = body;
    Some(req)
}

fn parse_openapi(val: &Value) -> Result<Collection, String> {
    let title = val
        .get("info")
        .and_then(|i| i.get("title"))
        .and_then(Value::as_str)
        .unwrap_or("OpenAPI Specification");
    let server_url = val
        .get("servers")
        .and_then(Value::as_array)
        .and_then(|s| s.first())
        .and_then(|s| s.get("url"))
        .and_then(Value::as_str)
        .unwrap_or("{{baseUrl}}")
        .trim_end_matches('/');

    let mut col = Collection::new(title);
    let paths = val
        .get("paths")
        .and_then(Value::as_object)
        .ok_or_else(|| "OpenAPI spec is missing paths.".to_string())?;

    for (path_key, path_item) in paths {
        let Some(methods) = path_item.as_object() else {
            continue;
        };
        for (method_name, op) in methods {
            let Some(method) = parse_method(method_name) else {
                continue;
            };
            let mut req = RequestDefinition::new_default(DEFAULT_TIMEOUT_MS);
            req.name = op
                .get("summary")
                .or_else(|| op.get("operationId"))
                .and_then(Value::as_str)
                .map(str::to_string)
                .unwrap_or_else(|| format!("{} {}", method.as_str(), path_key));
            req.description = op
                .get("description")
                .and_then(Value::as_str)
                .map(str::to_string);
            req.method = method;
            req.url = format!("{server_url}{path_key}");

            if let Some(params) = op.get("parameters").and_then(Value::as_array) {
                for param in params {
                    let pname = param.get("name").and_then(Value::as_str).unwrap_or("");
                    match param.get("in").and_then(Value::as_str) {
                        Some("query") => req.query.push(KeyValue::new(pname, "")),
                        Some("header") => req.headers.push(KeyValue::new(pname, "")),
                        _ => {}
                    }
                }
            }
            if op.get("requestBody").is_some() {
                req.body = RequestBody::Raw {
                    format: RawFormat::Json,
                    content: "{\n  \n}".to_string(),
                };
            }
            col.requests.push(req);
        }
    }
    Ok(col)
}

fn count_collection(col: &Collection) -> (usize, usize) {
    let mut folders = col.folders.len();
    let mut requests = col.requests.len();
    for f in &col.folders {
        let (fc, rc) = count_folder(f);
        folders += fc;
        requests += rc;
    }
    (folders, requests)
}

fn count_folder(f: &CollectionFolder) -> (usize, usize) {
    let mut folders = f.folders.len();
    let mut requests = f.requests.len();
    for sub in &f.folders {
        let (fc, rc) = count_folder(sub);
        folders += fc;
        requests += rc;
    }
    (folders, requests)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_curl_post_with_headers_and_json() {
        let res = import_content(
            r#"curl -X POST https://api.example.com/users -H "Content-Type: application/json" -d '{"name":"Ada"}'"#,
            None,
        )
        .unwrap();
        assert_eq!(res.format, ImportFormat::Curl);
        assert_eq!(res.request_count, 1);
        let req = &res.collections[0].requests[0];
        assert_eq!(req.method, HttpMethod::Post);
        assert_eq!(req.url, "https://api.example.com/users");
        assert_eq!(req.headers.len(), 1);
    }
}
