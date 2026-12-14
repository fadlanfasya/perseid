use crate::domain::{RequestBody, RequestDefinition};
use crate::variables::{interpolate_variables, normalize_http_url};
use std::collections::HashMap;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SnippetLanguage {
    Curl,
    JavaScriptFetch,
    PythonRequests,
    RustReqwest,
    GoHttp,
}

impl SnippetLanguage {
    pub const ALL: [SnippetLanguage; 5] = [
        SnippetLanguage::Curl,
        SnippetLanguage::JavaScriptFetch,
        SnippetLanguage::PythonRequests,
        SnippetLanguage::RustReqwest,
        SnippetLanguage::GoHttp,
    ];

    pub fn label(&self) -> &'static str {
        match self {
            SnippetLanguage::Curl => "cURL",
            SnippetLanguage::JavaScriptFetch => "JavaScript (fetch)",
            SnippetLanguage::PythonRequests => "Python (requests)",
            SnippetLanguage::RustReqwest => "Rust (reqwest)",
            SnippetLanguage::GoHttp => "Go (net/http)",
        }
    }
}

pub fn generate_snippet(
    req: &RequestDefinition,
    lang: SnippetLanguage,
    vars: Option<&HashMap<String, String>>,
) -> String {
    let resolve = |s: &str| -> String {
        if let Some(map) = vars {
            interpolate_variables(s, map).unwrap_or_else(|_| s.to_string())
        } else {
            s.to_string()
        }
    };

    let mut url = normalize_http_url(&resolve(&req.url));
    let enabled_query: Vec<(String, String)> = req
        .query
        .iter()
        .filter(|q| q.enabled && !q.key.trim().is_empty())
        .map(|q| (resolve(&q.key), resolve(&q.value)))
        .collect();
    if !enabled_query.is_empty() {
        let sep = if url.contains('?') { "&" } else { "?" };
        let qs = enabled_query
            .iter()
            .map(|(k, v)| format!("{k}={v}"))
            .collect::<Vec<_>>()
            .join("&");
        url = format!("{url}{sep}{qs}");
    }

    let headers: Vec<(String, String)> = req
        .headers
        .iter()
        .filter(|h| h.enabled && !h.key.trim().is_empty())
        .map(|h| (resolve(&h.key), resolve(&h.value)))
        .collect();

    let body: Option<String> = match &req.body {
        RequestBody::Raw { content, .. } => Some(resolve(content)),
        RequestBody::Urlencoded { fields } => {
            let pairs = fields
                .iter()
                .filter(|f| f.enabled)
                .map(|f| format!("{}={}", resolve(&f.key), resolve(&f.value)))
                .collect::<Vec<_>>()
                .join("&");
            Some(pairs)
        }
        _ => None,
    };

    match lang {
        SnippetLanguage::Curl => {
            let mut lines = vec![format!("curl -X {} \"{}\"", req.method.as_str(), url)];
            for (k, v) in &headers {
                lines.push(format!("  -H \"{k}: {v}\""));
            }
            if let Some(b) = body {
                lines.push(format!("  -d '{}'", b.replace('\'', "'\\''")));
            }
            lines.join(" \\\n")
        }
        SnippetLanguage::JavaScriptFetch => {
            let mut out = format!("const response = await fetch({:?}, {{\n", url);
            out.push_str(&format!("  method: {:?},\n", req.method.as_str()));
            if !headers.is_empty() {
                out.push_str("  headers: {\n");
                for (k, v) in &headers {
                    out.push_str(&format!("    {:?}: {:?},\n", k, v));
                }
                out.push_str("  },\n");
            }
            if let Some(b) = body {
                out.push_str(&format!("  body: {:?},\n", b));
            }
            out.push_str("});\nconst data = await response.text();\nconsole.log(response.status, data);");
            out
        }
        SnippetLanguage::PythonRequests => {
            let mut out = String::from("import requests\n\n");
            out.push_str(&format!(
                "response = requests.request(\n    {:?},\n    {:?},\n",
                req.method.as_str(),
                url
            ));
            if !headers.is_empty() {
                out.push_str("    headers={\n");
                for (k, v) in &headers {
                    out.push_str(&format!("        {:?}: {:?},\n", k, v));
                }
                out.push_str("    },\n");
            }
            if let Some(b) = body {
                out.push_str(&format!("    data={:?},\n", b));
            }
            out.push_str(")\nprint(response.status_code, response.text)");
            out
        }
        SnippetLanguage::RustReqwest => {
            let mut out = format!(
                "let client = reqwest::Client::new();\nlet res = client\n    .request(reqwest::Method::{}, {:?})\n",
                req.method.as_str(),
                url
            );
            for (k, v) in &headers {
                out.push_str(&format!("    .header({:?}, {:?})\n", k, v));
            }
            if let Some(b) = body {
                out.push_str(&format!("    .body({:?})\n", b));
            }
            out.push_str("    .send()\n    .await?;\nprintln!(\"{} {}\", res.status(), res.text().await?);");
            out
        }
        SnippetLanguage::GoHttp => {
            let mut out = String::from("req, err := http.NewRequest(");
            if let Some(b) = body {
                out.push_str(&format!(
                    "{:?}, {:?}, strings.NewReader({:?}))\n",
                    req.method.as_str(),
                    url,
                    b
                ));
            } else {
                out.push_str(&format!("{:?}, {:?}, nil)\n", req.method.as_str(), url));
            }
            for (k, v) in &headers {
                out.push_str(&format!("req.Header.Set({:?}, {:?})\n", k, v));
            }
            out.push_str("resp, err := http.DefaultClient.Do(req)\n");
            out
        }
    }
}
