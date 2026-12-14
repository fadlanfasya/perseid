//! Run Report exporters matching `src/shared/report-export.ts` 1:1:
//! - Interactive standalone HTML dashboard (`export_report_as_html`)
//! - Structured Markdown report with `<details>` sections (`export_report_as_markdown`)
//! - JUnit XML report (`export_report_as_junit_xml`)

use crate::domain::ResponseSummary;
use crate::sequence::{RunReport, StepReport};
use chrono::DateTime;
use serde_json::Value;
use std::collections::BTreeMap;

const MAX_PRETTY_JSON_CHARS: usize = 250_000;
const MAX_HIGHLIGHT_JSON_CHARS: usize = 180_000;

pub fn slugify(value: &str) -> String {
    let mut out = String::new();
    let mut last_dash = false;
    for ch in value.chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
            last_dash = false;
        } else if !last_dash && !out.is_empty() {
            out.push('-');
            last_dash = true;
        }
    }
    let trimmed = out.trim_matches('-');
    if trimmed.is_empty() {
        "report".to_string()
    } else {
        trimmed.to_string()
    }
}

fn escape_xml(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

fn escape_html(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#39;")
}

fn escape_markdown_cell(value: &str) -> String {
    value
        .replace('|', "\\|")
        .replace("\r\n", " ")
        .replace('\n', " ")
}

fn format_json_value(value: Option<&Value>) -> String {
    match value {
        None => "—".to_string(),
        Some(v) => serde_json::to_string(v).unwrap_or_else(|_| "null".to_string()),
    }
}

fn format_bytes(bytes: usize) -> String {
    if bytes == 0 {
        return "0 B".to_string();
    }
    if bytes < 1024 {
        return format!("{bytes} B");
    }
    if bytes < 1024 * 1024 {
        return format!("{:.1} KB", bytes as f64 / 1024.0);
    }
    format!("{:.2} MB", bytes as f64 / (1024.0 * 1024.0))
}

fn format_duration(ms: f64) -> String {
    if !ms.is_finite() || ms < 0.0 {
        return "0 ms".to_string();
    }
    if ms < 1000.0 {
        return format!("{} ms", ms.round() as i64);
    }
    if ms < 60_000.0 {
        return format!("{:.2} s", ms / 1000.0);
    }
    let minutes = (ms / 60_000.0).floor() as u64;
    let seconds = (ms % 60_000.0) / 1000.0;
    format!("{minutes}m {seconds:.1}s")
}

fn format_percent(part: usize, total: usize) -> String {
    if total == 0 {
        return "0.0%".to_string();
    }
    format!("{:.1}%", (part as f64 / total as f64) * 100.0)
}

fn safe_code_fence(content: &str) -> String {
    let mut longest = 0usize;
    let mut cur = 0usize;
    for ch in content.chars() {
        if ch == '`' {
            cur += 1;
            if cur > longest {
                longest = cur;
            }
        } else {
            cur = 0;
        }
    }
    "`".repeat((longest + 1).max(3))
}

fn get_header_value<'a>(headers: &'a BTreeMap<String, String>, name: &str) -> Option<&'a str> {
    let lower = name.to_ascii_lowercase();
    headers
        .iter()
        .find(|(k, _)| k.to_ascii_lowercase() == lower)
        .map(|(_, v)| v.as_str())
}

struct ParsedBodyInfo {
    lang: &'static str,
    label: &'static str,
    raw: String,
    pretty: String,
    is_json: bool,
}

fn inspect_response_body(response: &ResponseSummary) -> ParsedBodyInfo {
    let raw = response.body_preview.clone();
    let trimmed = raw.trim();
    let content_type = get_header_value(&response.headers, "content-type")
        .unwrap_or("")
        .to_ascii_lowercase();

    let looks_like_json = content_type.contains("json")
        || (trimmed.starts_with('{') && trimmed.ends_with('}'))
        || (trimmed.starts_with('[') && trimmed.ends_with(']'));

    if !trimmed.is_empty() && looks_like_json && raw.len() <= MAX_PRETTY_JSON_CHARS {
        if let Ok(parsed) = serde_json::from_str::<Value>(trimmed) {
            if let Ok(pretty) = serde_json::to_string_pretty(&parsed) {
                return ParsedBodyInfo {
                    lang: "json",
                    label: "JSON",
                    raw,
                    pretty,
                    is_json: true,
                };
            }
        }
    }

    let trimmed_lc = trimmed.to_ascii_lowercase();
    if content_type.contains("html")
        || trimmed_lc.starts_with("<!doctype html")
        || trimmed_lc.starts_with("<html")
    {
        return ParsedBodyInfo {
            lang: "html",
            label: "HTML",
            pretty: raw.clone(),
            raw,
            is_json: false,
        };
    }
    if content_type.contains("xml") || trimmed_lc.starts_with("<?xml") {
        return ParsedBodyInfo {
            lang: "xml",
            label: "XML",
            pretty: raw.clone(),
            raw,
            is_json: false,
        };
    }
    if content_type.contains("json") {
        return ParsedBodyInfo {
            lang: "json",
            label: "JSON",
            pretty: raw.clone(),
            raw,
            is_json: false,
        };
    }
    ParsedBodyInfo {
        lang: "text",
        label: "Text",
        pretty: raw.clone(),
        raw,
        is_json: false,
    }
}

/// Tokenizes pretty-printed JSON into HTML `<span class="tok-*">` spans matching `highlightJsonHtml`.
fn highlight_json_html(pretty_json: &str) -> String {
    if pretty_json.len() > MAX_HIGHLIGHT_JSON_CHARS {
        return escape_html(pretty_json);
    }
    let chars: Vec<char> = pretty_json.chars().collect();
    let len = chars.len();
    let mut out = String::with_capacity(pretty_json.len() * 2);
    let mut i = 0;

    while i < len {
        let c = chars[i];
        if c == '"' {
            let start = i;
            i += 1;
            while i < len {
                if chars[i] == '\\' && i + 1 < len {
                    i += 2;
                } else if chars[i] == '"' {
                    i += 1;
                    break;
                } else {
                    i += 1;
                }
            }
            let token: String = chars[start..i].iter().collect();
            let mut look = i;
            while look < len && chars[look].is_ascii_whitespace() {
                look += 1;
            }
            if look < len && chars[look] == ':' {
                out.push_str("<span class=\"tok-key\">");
                out.push_str(&escape_html(&token));
                out.push_str("</span>");
            } else {
                out.push_str("<span class=\"tok-str\">");
                out.push_str(&escape_html(&token));
                out.push_str("</span>");
            }
        } else if c == '-' || c.is_ascii_digit() {
            let start = i;
            if chars[i] == '-' {
                i += 1;
            }
            while i < len && (chars[i].is_ascii_digit() || matches!(chars[i], '.' | 'e' | 'E' | '+' | '-')) {
                i += 1;
            }
            let num: String = chars[start..i].iter().collect();
            out.push_str("<span class=\"tok-num\">");
            out.push_str(&escape_html(&num));
            out.push_str("</span>");
        } else if c.is_ascii_alphabetic() {
            let start = i;
            while i < len && chars[i].is_ascii_alphabetic() {
                i += 1;
            }
            let word: String = chars[start..i].iter().collect();
            match word.as_str() {
                "true" | "false" => {
                    out.push_str("<span class=\"tok-bool\">");
                    out.push_str(&word);
                    out.push_str("</span>");
                }
                "null" => {
                    out.push_str("<span class=\"tok-null\">null</span>");
                }
                _ => out.push_str(&escape_html(&word)),
            }
        } else {
            match c {
                '&' => out.push_str("&amp;"),
                '<' => out.push_str("&lt;"),
                '>' => out.push_str("&gt;"),
                '"' => out.push_str("&quot;"),
                '\'' => out.push_str("&#39;"),
                _ => out.push(c),
            }
            i += 1;
        }
    }
    out
}

fn get_http_status_class(status: Option<u16>) -> &'static str {
    match status {
        None => "http-none",
        Some(200..=299) => "http-2xx",
        Some(300..=399) => "http-3xx",
        Some(400..=499) => "http-4xx",
        Some(500..=599) => "http-5xx",
        _ => "http-none",
    }
}

fn get_method_class(method: Option<&str>) -> &'static str {
    match method.unwrap_or("").to_ascii_uppercase().as_str() {
        "GET" | "HEAD" | "OPTIONS" => "method-get",
        "POST" => "method-post",
        "PUT" => "method-put",
        "PATCH" => "method-patch",
        "DELETE" => "method-delete",
        _ => "method-other",
    }
}

fn is_safe_image_data_url(value: Option<&str>) -> bool {
    let Some(v) = value else {
        return false;
    };
    let lc = v.to_ascii_lowercase();
    lc.starts_with("data:image/") && lc.contains(";base64,")
}

struct ReportStats {
    total_steps: usize,
    passed_steps: usize,
    failed_steps: usize,
    skipped_steps: usize,
    cancelled_steps: usize,
    pass_rate: f64,
    total_assertions: usize,
    passed_assertions: usize,
    failed_assertions: usize,
    total_response_bytes: usize,
    avg_step_duration_ms: f64,
}

fn compute_report_stats(report: &RunReport) -> ReportStats {
    let mut passed_steps = 0;
    let mut failed_steps = 0;
    let mut skipped_steps = 0;
    let mut cancelled_steps = 0;
    let mut total_assertions = 0;
    let mut passed_assertions = 0;
    let mut total_response_bytes = 0;
    let mut executed_duration_sum = 0.0;
    let mut executed_count = 0usize;

    for step in &report.steps {
        match step.status.as_str() {
            "passed" => passed_steps += 1,
            "failed" => failed_steps += 1,
            "skipped" => skipped_steps += 1,
            "cancelled" => cancelled_steps += 1,
            _ => {}
        }
        for a in &step.assertions {
            total_assertions += 1;
            if a.passed {
                passed_assertions += 1;
            }
        }
        if let Some(resp) = &step.response {
            total_response_bytes += resp.size_bytes;
        }
        if step.status == "passed" || step.status == "failed" {
            executed_duration_sum += step.duration_ms;
            executed_count += 1;
        }
    }

    let total_steps = report.steps.len();
    let pass_rate = if total_steps > 0 {
        (passed_steps as f64 / total_steps as f64) * 100.0
    } else {
        0.0
    };

    ReportStats {
        total_steps,
        passed_steps,
        failed_steps,
        skipped_steps,
        cancelled_steps,
        pass_rate,
        total_assertions,
        passed_assertions,
        failed_assertions: total_assertions.saturating_sub(passed_assertions),
        total_response_bytes,
        avg_step_duration_ms: if executed_count > 0 {
            executed_duration_sum / executed_count as f64
        } else {
            0.0
        },
    }
}

/// Generates a structured Markdown run report identical in format to `exportReportAsMarkdown` in Electron.
pub fn export_report_as_markdown(report: &RunReport) -> String {
    let stats = compute_report_stats(report);
    let assertion_summary = if stats.total_assertions > 0 {
        format!(
            "{} / {} ({})",
            stats.passed_assertions,
            stats.total_assertions,
            format_percent(stats.passed_assertions, stats.total_assertions)
        )
    } else {
        "None".to_string()
    };

    let mut lines: Vec<String> = vec![
        format!("# Perseid Run Report — {}", report.sequence_name),
        String::new(),
        format!(
            "> **Status:** `{}` · **Pass Rate:** `{}` ({}/{} steps) · **Duration:** `{}` · **Assertions:** `{}/{}`",
            report.status.to_uppercase(),
            format_percent(stats.passed_steps, stats.total_steps),
            stats.passed_steps,
            stats.total_steps,
            format_duration(report.duration_ms),
            stats.passed_assertions,
            stats.total_assertions
        ),
        String::new(),
        format!("- **Run ID:** `{}`", report.id),
        format!("- **Status:** {}", report.status.to_uppercase()),
        format!("- **Started:** {}", report.started_at),
        format!("- **Finished:** {}", report.finished_at),
        format!(
            "- **Duration:** {:.0} ms ({})",
            report.duration_ms,
            format_duration(report.duration_ms)
        ),
        format!(
            "- **Steps passed:** {} / {} ({})",
            stats.passed_steps,
            stats.total_steps,
            format_percent(stats.passed_steps, stats.total_steps)
        ),
        format!("- **Assertions passed:** {assertion_summary}"),
        format!(
            "- **Total Response Size:** {}",
            format_bytes(stats.total_response_bytes)
        ),
        String::new(),
    ];

    if let Some(err) = &report.error {
        lines.push(format!("> **Run Error:** {err}"));
        lines.push(String::new());
    }
    if let Some(perr) = &report.persistence_error {
        lines.push(format!("> **Persistence Error:** {perr}"));
        lines.push(String::new());
    }

    lines.extend([
        "## Summary".to_string(),
        String::new(),
        "| Status | Count | Share |".to_string(),
        "| --- | ---: | ---: |".to_string(),
        format!(
            "| Passed | {} | {} |",
            stats.passed_steps,
            format_percent(stats.passed_steps, stats.total_steps)
        ),
        format!(
            "| Failed | {} | {} |",
            stats.failed_steps,
            format_percent(stats.failed_steps, stats.total_steps)
        ),
        format!(
            "| Skipped | {} | {} |",
            stats.skipped_steps,
            format_percent(stats.skipped_steps, stats.total_steps)
        ),
        format!(
            "| Cancelled | {} | {} |",
            stats.cancelled_steps,
            format_percent(stats.cancelled_steps, stats.total_steps)
        ),
        format!("| **Total** | **{}** | **100.0%** |", stats.total_steps),
        String::new(),
    ]);

    lines.extend([
        "## Overview".to_string(),
        String::new(),
        "| # | Step | Request | HTTP | Assertions | Duration | Size | Status |".to_string(),
        "| ---: | --- | --- | --- | ---: | ---: | ---: | --- |".to_string(),
    ]);

    for (index, step) in report.steps.iter().enumerate() {
        let iter_prefix = step
            .iteration_index
            .map(|i| format!("[Row #{}] ", i + 1))
            .unwrap_or_default();
        let req_label = if let Some(m) = step.request_method {
            let url_part = step
                .request_url
                .as_deref()
                .map(|u| format!(" `{}`", escape_markdown_cell(u)))
                .unwrap_or_default();
            format!("`{}`{url_part}", m.as_str())
        } else {
            "—".to_string()
        };
        let http_label = step
            .response
            .as_ref()
            .and_then(|r| r.status)
            .map(|s| format!("`{s}`"))
            .unwrap_or_else(|| "—".to_string());
        let step_assert_passed = step.assertions.iter().filter(|a| a.passed).count();
        let assert_label = if !step.assertions.is_empty() {
            format!("{step_assert_passed}/{}", step.assertions.len())
        } else {
            "—".to_string()
        };
        let size_label = step
            .response
            .as_ref()
            .map(|r| format_bytes(r.size_bytes))
            .unwrap_or_else(|| "—".to_string());

        lines.push(format!(
            "| {} | {} | {} | {} | {} | {:.0} ms | {} | {} |",
            index + 1,
            escape_markdown_cell(&format!("{iter_prefix}{}", step.request_name)),
            req_label,
            http_label,
            assert_label,
            step.duration_ms,
            size_label,
            step.status.to_uppercase()
        ));
    }
    lines.push(String::new());
    lines.push("## Steps".to_string());
    lines.push(String::new());

    for (index, step) in report.steps.iter().enumerate() {
        let iter_prefix = step
            .iteration_index
            .map(|i| format!("[Row #{}] ", i + 1))
            .unwrap_or_default();
        let attempt_suffix = step
            .attempts
            .filter(|&a| a > 1)
            .map(|a| format!(", {a} attempts"))
            .unwrap_or_default();

        lines.push(format!(
            "### {}. {}{} — {} ({:.0} ms{})",
            index + 1,
            iter_prefix,
            step.request_name,
            step.status.to_uppercase(),
            step.duration_ms,
            attempt_suffix
        ));
        lines.push(String::new());

        if step.request_method.is_some() || step.request_url.is_some() {
            let mut parts = Vec::new();
            if let Some(m) = step.request_method {
                parts.push(m.as_str().to_string());
            }
            if let Some(u) = &step.request_url {
                parts.push(u.clone());
            }
            lines.push(format!("- **Request:** `{}`", parts.join(" ")));
        }

        if let Some(resp) = &step.response {
            if let Some(status) = resp.status {
                let trunc_note = if resp.truncated == Some(true) {
                    " · truncated"
                } else {
                    ""
                };
                let size_display = if resp.size_bytes >= 1024 {
                    format!("{} ({} B)", format_bytes(resp.size_bytes), resp.size_bytes)
                } else {
                    format!("{} B", resp.size_bytes)
                };
                lines.push(format!(
                    "- **HTTP Status:** `{status}` ({size_display} · {:.0} ms{trunc_note})",
                    resp.duration_ms
                ));
            }
        }

        if let Some(started) = &step.started_at {
            lines.push(format!("- **Started:** {started}"));
        }
        if let Some(delayed) = step.delayed_ms.filter(|&d| d > 0) {
            lines.push(format!("- **Delay:** {delayed} ms"));
        }
        if let Some(err) = &step.error {
            lines.push(format!("- **Error:** {err}"));
        }
        if let Some(herr) = &step.history_error {
            lines.push(format!("- **History Error:** {herr}"));
        }

        if !step.assertions.is_empty() {
            lines.extend([
                String::new(),
                "#### Assertions".to_string(),
                String::new(),
                "| Result | Assertion | Actual | Expected |".to_string(),
                "| --- | --- | --- | --- |".to_string(),
            ]);
            for a in &step.assertions {
                let label = a.message.as_deref().unwrap_or(&a.assertion_id);
                lines.push(format!(
                    "| {} | {} | `{}` | `{}` |",
                    if a.passed { "PASS" } else { "FAIL" },
                    escape_markdown_cell(label),
                    escape_markdown_cell(&format_json_value(a.actual.as_ref())),
                    escape_markdown_cell(&format_json_value(a.expected.as_ref()))
                ));
            }
        }

        if !step.extractions.is_empty() {
            lines.push(String::new());
            lines.push("**Extracted variables:**".to_string());
            for e in &step.extractions {
                let display_val = if e.redacted {
                    "••••••••".to_string()
                } else {
                    format_json_value(e.value.as_ref())
                };
                let val_str = if e.success {
                    display_val
                } else {
                    format!("MISS ({})", e.message.as_deref().unwrap_or("not found"))
                };
                lines.push(format!("- `{{{{{}}}}}`: {val_str}", e.variable));
            }
        }

        if let Some(resp) = &step.response {
            let body_info = inspect_response_body(resp);
            lines.push(String::new());
            lines.push("#### Response".to_string());
            lines.push(String::new());

            if !resp.headers.is_empty() {
                lines.extend([
                    "<details>".to_string(),
                    format!("<summary>Response Headers ({})</summary>", resp.headers.len()),
                    String::new(),
                    "| Header | Value |".to_string(),
                    "| --- | --- |".to_string(),
                ]);
                for (k, v) in &resp.headers {
                    lines.push(format!(
                        "| `{}` | `{}` |",
                        escape_markdown_cell(k),
                        escape_markdown_cell(v)
                    ));
                }
                lines.push(String::new());
                lines.push("</details>".to_string());
                lines.push(String::new());
            }

            let open_attr = if step.status == "failed" { " open" } else { "" };
            let trunc_meta = if resp.truncated == Some(true) {
                " · truncated"
            } else {
                ""
            };
            let body_meta = format!(
                "{} · {}{trunc_meta}",
                body_info.label,
                format_bytes(resp.size_bytes)
            );
            lines.push(format!("<details{open_attr}>"));
            lines.push(format!("<summary>Response Body ({body_meta})</summary>"));
            lines.push(String::new());

            if resp.truncated == Some(true) {
                lines.push(format!(
                    "> _Response preview was truncated (total response size: {})._",
                    format_bytes(resp.size_bytes)
                ));
                lines.push(String::new());
            }

            if !body_info.pretty.is_empty() {
                let fence = safe_code_fence(&body_info.pretty);
                lines.push(format!("{fence}{}", body_info.lang));
                lines.push(body_info.pretty);
                lines.push(fence);
                lines.push(String::new());
            } else if is_safe_image_data_url(resp.body_data_url.as_deref()) {
                lines.push(format!(
                    "_Binary image response captured ({})._",
                    format_bytes(resp.size_bytes)
                ));
                lines.push(String::new());
            } else {
                lines.push("_Empty response body._".to_string());
                lines.push(String::new());
            }
            lines.push("</details>".to_string());
        }

        lines.push(String::new());
    }

    lines.join("\n")
}

fn build_donut_svg(stats: &ReportStats) -> String {
    let radius = 52.0f64;
    let circumference = 2.0 * std::f64::consts::PI * radius;
    let segments = [
        (stats.passed_steps, "var(--ok)"),
        (stats.failed_steps, "var(--bad)"),
        (stats.skipped_steps, "var(--warn)"),
        (stats.cancelled_steps, "var(--cancel)"),
    ];

    let mut offset = 0.0f64;
    let mut arcs = String::new();
    if stats.total_steps > 0 {
        for (count, color) in segments {
            if count == 0 {
                continue;
            }
            let len = (count as f64 / stats.total_steps as f64) * circumference;
            let gap = (circumference - len).max(0.0);
            arcs.push_str(&format!(
                "<circle cx=\"70\" cy=\"70\" r=\"52\" fill=\"none\" stroke=\"{color}\" stroke-width=\"14\" stroke-dasharray=\"{len:.2} {gap:.2}\" stroke-dashoffset=\"{:.2}\" transform=\"rotate(-90 70 70)\" />",
                -offset
            ));
            offset += len;
        }
    }

    let rate_text = if stats.total_steps > 0 {
        format!("{}%", stats.pass_rate.round() as i64)
    } else {
        "0%".to_string()
    };

    format!(
        "<svg class=\"donut-svg\" viewBox=\"0 0 140 140\" role=\"img\" aria-label=\"Step status distribution: {} passed\">\n    <circle cx=\"70\" cy=\"70\" r=\"52\" fill=\"none\" stroke=\"var(--rule)\" stroke-width=\"14\" />\n    {arcs}\n    <text x=\"70\" y=\"67\" text-anchor=\"middle\" class=\"donut-pct\">{}</text>\n    <text x=\"70\" y=\"85\" text-anchor=\"middle\" class=\"donut-sub\">PASSED</text>\n  </svg>",
        escape_html(&rate_text),
        escape_html(&rate_text)
    )
}

fn parse_rfc3339_ms(ts: &str) -> Option<i64> {
    DateTime::parse_from_rfc3339(ts)
        .ok()
        .map(|dt| dt.timestamp_millis())
}

fn build_timeline_rows(report: &RunReport) -> String {
    let report_start_ms = parse_rfc3339_ms(&report.started_at);
    let step_sum: f64 = report
        .steps
        .iter()
        .map(|s| s.duration_ms + s.delayed_ms.unwrap_or(0) as f64)
        .sum();
    let total_window_ms = report.duration_ms.max(step_sum).max(1.0);

    let mut cumulative_ms = 0.0f64;
    let mut rows = Vec::with_capacity(report.steps.len());

    for (index, step) in report.steps.iter().enumerate() {
        let mut start_offset_ms = cumulative_ms;
        if let (Some(step_ts), Some(rep_start)) = (
            step.started_at.as_deref().and_then(parse_rfc3339_ms),
            report_start_ms,
        ) {
            if step_ts >= rep_start {
                start_offset_ms = (step_ts - rep_start) as f64;
            }
        }
        cumulative_ms = (cumulative_ms + step.delayed_ms.unwrap_or(0) as f64 + step.duration_ms)
            .max(start_offset_ms + step.duration_ms);

        let left_pct = ((start_offset_ms / total_window_ms) * 100.0).clamp(0.0, 98.0);
        let width_pct = ((step.duration_ms / total_window_ms) * 100.0)
            .max(1.2)
            .min(100.0 - left_pct);
        let iter_tag = step
            .iteration_index
            .map(|i| format!("<span class=\"chip chip-muted\">Row #{}</span>", i + 1))
            .unwrap_or_default();
        let method_badge = step
            .request_method
            .map(|m| {
                format!(
                    "<span class=\"method-pill {}\">{}</span>",
                    get_method_class(Some(m.as_str())),
                    escape_html(m.as_str())
                )
            })
            .unwrap_or_default();

        rows.push(format!(
            "<button type=\"button\" class=\"timeline-row\" data-jump-step=\"{index}\">\n        <div class=\"timeline-label\">\n          <span class=\"step-idx\">{:02}</span>\n          {iter_tag}\n          {method_badge}\n          <span class=\"timeline-name\">{}</span>\n        </div>\n        <div class=\"timeline-track\">\n          <div class=\"timeline-bar status-bg-{}\" style=\"left:{left_pct:.2}%;width:{width_pct:.2}%\" title=\"{} · {}\"></div>\n        </div>\n        <div class=\"timeline-meta\">\n          <span class=\"mono\">{}</span>\n          <span class=\"badge status-{}\">{}</span>\n        </div>\n      </button>",
            index + 1,
            escape_html(&step.request_name),
            escape_html(&step.status),
            escape_html(&step.request_name),
            escape_html(&format_duration(step.duration_ms)),
            escape_html(&format_duration(step.duration_ms)),
            escape_html(&step.status),
            escape_html(&step.status.to_uppercase())
        ));
    }

    rows.join("\n")
}

fn build_step_detail_pane(step: &StepReport, index: usize, is_active: bool) -> String {
    let failed_assertions: Vec<_> = step.assertions.iter().filter(|a| !a.passed).collect();
    let passed_assertions_count = step.assertions.len().saturating_sub(failed_assertions.len());

    let method_badge = step
        .request_method
        .map(|m| {
            format!(
                "<span class=\"method-pill {}\">{}</span>",
                get_method_class(Some(m.as_str())),
                escape_html(m.as_str())
            )
        })
        .unwrap_or_default();

    let http_badge = step
        .response
        .as_ref()
        .and_then(|r| r.status)
        .map(|s| {
            format!(
                "<span class=\"http-pill {}\">HTTP {s}</span>",
                get_http_status_class(Some(s))
            )
        })
        .unwrap_or_default();

    let iter_badge = step
        .iteration_index
        .map(|i| format!("<span class=\"chip chip-muted\">Row #{}</span>", i + 1))
        .unwrap_or_default();
    let attempts_badge = step
        .attempts
        .filter(|&a| a > 1)
        .map(|a| format!("<span class=\"chip chip-info\">{a} attempts</span>"))
        .unwrap_or_default();
    let delay_badge = step
        .delayed_ms
        .filter(|&d| d > 0)
        .map(|d| format!("<span class=\"chip chip-muted\">delay {d} ms</span>"))
        .unwrap_or_default();

    let url_bar = step
        .request_url
        .as_deref()
        .map(|u| {
            format!(
                "<div class=\"url-bar\">\n        {method_badge}\n        <code class=\"url-text\">{}</code>\n        <button type=\"button\" class=\"btn-mini\" data-copy-text=\"{}\">Copy URL</button>\n      </div>",
                escape_html(u),
                escape_html(u)
            )
        })
        .unwrap_or_default();

    let mut error_lines: Vec<String> = Vec::new();
    if let Some(err) = &step.error {
        error_lines.push(err.clone());
    }
    if let Some(herr) = &step.history_error {
        error_lines.push(format!("History: {herr}"));
    }
    for a in &failed_assertions {
        let msg = a.message.as_deref().unwrap_or(&a.assertion_id);
        error_lines.push(format!(
            "{msg} (actual: {}, expected: {})",
            format_json_value(a.actual.as_ref()),
            format_json_value(a.expected.as_ref())
        ));
    }

    let error_panel = if !error_lines.is_empty() {
        format!(
            "<div class=\"error-box\">\n          <div class=\"error-box-title\">Failure Details</div>\n          <pre class=\"error-trace\">{}</pre>\n        </div>",
            escape_html(&error_lines.join("\n"))
        )
    } else {
        String::new()
    };

    let assertions_html = if !step.assertions.is_empty() {
        let rows: String = step
            .assertions
            .iter()
            .map(|a| {
                let msg = a.message.as_deref().unwrap_or(&a.assertion_id);
                format!(
                    "<tr class=\"{}\">\n                      <td><span class=\"badge {}\">{}</span></td>\n                      <td>{}</td>\n                      <td><code class=\"cell-code\">{}</code></td>\n                      <td><code class=\"cell-code\">{}</code></td>\n                    </tr>",
                    if a.passed { "" } else { "row-fail" },
                    if a.passed { "status-passed" } else { "status-failed" },
                    if a.passed { "PASS" } else { "FAIL" },
                    escape_html(msg),
                    escape_html(&format_json_value(a.actual.as_ref())),
                    escape_html(&format_json_value(a.expected.as_ref()))
                )
            })
            .collect();
        format!(
            "<div class=\"detail-section\">\n          <div class=\"section-head\">\n            <h4>Assertions</h4>\n            <span class=\"chip {}\">{passed_assertions_count} / {} passed</span>\n          </div>\n          <div class=\"table-wrap\">\n            <table class=\"data-table\">\n              <thead><tr><th>Result</th><th>Assertion</th><th>Actual</th><th>Expected</th></tr></thead>\n              <tbody>{rows}</tbody>\n            </table>\n          </div>\n        </div>",
            if !failed_assertions.is_empty() {
                "chip-bad"
            } else {
                "chip-ok"
            },
            step.assertions.len()
        )
    } else {
        String::new()
    };

    let extractions_html = if !step.extractions.is_empty() {
        let rows: String = step
            .extractions
            .iter()
            .map(|e| {
                let display_val = if e.redacted {
                    "••••••••".to_string()
                } else if e.success {
                    format_json_value(e.value.as_ref())
                } else {
                    format!("MISS ({})", e.message.as_deref().unwrap_or("not found"))
                };
                format!(
                    "<tr class=\"{}\">\n                      <td><span class=\"badge {}\">{}</span></td>\n                      <td><code>{{{{{}}}}}</code></td>\n                      <td><code class=\"cell-code\">{}</code></td>\n                    </tr>",
                    if e.success { "" } else { "row-fail" },
                    if e.success { "status-passed" } else { "status-failed" },
                    if e.success { "SET" } else { "MISS" },
                    escape_html(&e.variable),
                    escape_html(&display_val)
                )
            })
            .collect();
        format!(
            "<div class=\"detail-section\">\n          <div class=\"section-head\">\n            <h4>Extracted Variables</h4>\n            <span class=\"chip chip-muted\">{}</span>\n          </div>\n          <div class=\"table-wrap\">\n            <table class=\"data-table\">\n              <thead><tr><th>Status</th><th>Variable</th><th>Value</th></tr></thead>\n              <tbody>{rows}</tbody>\n            </table>\n          </div>\n        </div>",
            step.extractions.len()
        )
    } else {
        String::new()
    };

    let response_html = if let Some(resp) = &step.response {
        let body_info = inspect_response_body(resp);
        let has_image = is_safe_image_data_url(resp.body_data_url.as_deref());

        let body_content = if !body_info.raw.is_empty() {
            if body_info.is_json {
                format!(
                    "<pre class=\"code-viewer is-active\" data-body-view=\"pretty\"><code>{}</code></pre>\n             <pre class=\"code-viewer\" data-body-view=\"raw\"><code>{}</code></pre>",
                    highlight_json_html(&body_info.pretty),
                    escape_html(&body_info.raw)
                )
            } else {
                format!(
                    "<pre class=\"code-viewer is-active\" data-body-view=\"pretty\"><code>{}</code></pre>",
                    escape_html(&body_info.raw)
                )
            }
        } else if has_image {
            format!(
                "<div class=\"empty-box\">Binary image response captured ({}). Switch to the Image Preview tab to view it.</div>",
                escape_html(&format_bytes(resp.size_bytes))
            )
        } else {
            "<div class=\"empty-box\">Empty response body.</div>".to_string()
        };

        let headers_content = if !resp.headers.is_empty() {
            let hrows: String = resp
                .headers
                .iter()
                .map(|(k, v)| {
                    format!(
                        "<tr><td><code class=\"header-key\">{}</code></td><td><code class=\"cell-code\">{}</code></td></tr>",
                        escape_html(k),
                        escape_html(v)
                    )
                })
                .collect();
            format!(
                "<div class=\"table-wrap\">\n            <table class=\"data-table\">\n              <thead><tr><th>Header</th><th>Value</th></tr></thead>\n              <tbody>{hrows}</tbody>\n            </table>\n          </div>"
            )
        } else {
            "<div class=\"empty-box\">No response headers recorded.</div>".to_string()
        };

        let image_tab_btn = if has_image {
            "<button type=\"button\" class=\"resp-tab\" data-resp-tab=\"image\">Image Preview</button>"
        } else {
            ""
        };
        let image_panel = if has_image {
            format!(
                "<div class=\"resp-panel\" data-resp-panel=\"image\">\n          <div class=\"image-preview-wrap\">\n            <img src=\"{}\" alt=\"{} response image\" />\n          </div>\n        </div>",
                escape_html(resp.body_data_url.as_deref().unwrap_or("")),
                escape_html(&step.request_name)
            )
        } else {
            String::new()
        };

        let trunc_notice = if resp.truncated == Some(true) {
            format!(
                "<div class=\"warn-banner\">Response body preview was truncated at capture limit (total size: {}).</div>",
                escape_html(&format_bytes(resp.size_bytes))
            )
        } else {
            String::new()
        };

        let pretty_raw_toggle = if body_info.is_json {
            "<div class=\"seg-toggle\" role=\"group\" aria-label=\"Body formatting\">\n          <button type=\"button\" class=\"seg-btn is-active\" data-format-btn=\"pretty\">Pretty</button>\n          <button type=\"button\" class=\"seg-btn\" data-format-btn=\"raw\">Raw</button>\n        </div>"
        } else {
            ""
        };

        format!(
            "<div class=\"detail-section response-section\" data-response-box>\n      <div class=\"section-head\">\n        <h4>Response Attachments</h4>\n        <div class=\"section-meta\">\n          <span class=\"chip chip-muted\">{}</span>\n          <span class=\"chip chip-muted\">{}</span>\n          <span class=\"chip chip-muted\">{}</span>\n        </div>\n      </div>\n      <div class=\"resp-toolbar\">\n        <div class=\"resp-tabs\" role=\"tablist\">\n          <button type=\"button\" class=\"resp-tab is-active\" data-resp-tab=\"body\">Response Body</button>\n          <button type=\"button\" class=\"resp-tab\" data-resp-tab=\"headers\">Headers <span class=\"tab-count\">{}</span></button>\n          {image_tab_btn}\n        </div>\n        <div class=\"resp-actions\">\n          {pretty_raw_toggle}\n          <button type=\"button\" class=\"btn-mini\" data-wrap-toggle>Wrap</button>\n          <button type=\"button\" class=\"btn-mini\" data-copy-body>Copy Body</button>\n        </div>\n      </div>\n      {trunc_notice}\n      <div class=\"resp-panel is-active\" data-resp-panel=\"body\">{body_content}</div>\n      <div class=\"resp-panel\" data-resp-panel=\"headers\">{headers_content}</div>\n      {image_panel}\n    </div>",
            escape_html(body_info.label),
            escape_html(&format_bytes(resp.size_bytes)),
            escape_html(&format_duration(resp.duration_ms)),
            resp.headers.len()
        )
    } else {
        format!(
            "<div class=\"detail-section\">\n      <div class=\"section-head\"><h4>Response</h4></div>\n      <div class=\"empty-box\">No HTTP response was recorded for this step ({}).</div>\n    </div>",
            escape_html(&step.status)
        )
    };

    let size_meta = step
        .response
        .as_ref()
        .map(|r| {
            format!(
                "<span class=\"meta-item\">Size: <strong>{}</strong></span>",
                escape_html(&format_bytes(r.size_bytes))
            )
        })
        .unwrap_or_default();
    let started_meta = step
        .started_at
        .as_deref()
        .map(|s| {
            format!(
                "<span class=\"meta-item\">Started: <strong class=\"mono\">{}</strong></span>",
                escape_html(s)
            )
        })
        .unwrap_or_default();

    format!(
        "<article id=\"step-{}\" class=\"step-detail-pane {}\" data-step-pane=\"{index}\" data-status=\"{}\">\n    <header class=\"detail-header\">\n      <div class=\"detail-title-row\">\n        <span class=\"step-idx-lg\">{:02}</span>\n        <div class=\"detail-title-col\">\n          <div class=\"detail-title-line\">\n            {iter_badge}\n            <h3>{}</h3>\n          </div>\n          <div class=\"detail-meta-row\">\n            <span class=\"badge status-{}\">{}</span>\n            {http_badge}\n            <span class=\"meta-item\">Duration: <strong>{}</strong></span>\n            {size_meta}\n            {started_meta}\n            {attempts_badge}\n            {delay_badge}\n          </div>\n        </div>\n      </div>\n      {url_bar}\n    </header>\n    {error_panel}\n    {assertions_html}\n    {extractions_html}\n    {response_html}\n  </article>",
        index + 1,
        if is_active { "is-active" } else { "" },
        escape_html(&step.status),
        index + 1,
        escape_html(&step.request_name),
        escape_html(&step.status),
        escape_html(&step.status.to_uppercase()),
        escape_html(&format_duration(step.duration_ms))
    )
}

/// Generates a rich standalone interactive HTML report identical to `exportReportAsHtml` in Electron.
pub fn export_report_as_html(report: &RunReport) -> String {
    let stats = compute_report_stats(report);
    let default_selected_index = report
        .steps
        .iter()
        .position(|s| s.status == "failed")
        .unwrap_or(0);

    let donut_svg = build_donut_svg(&stats);
    let timeline_html = build_timeline_rows(report);

    let failed_steps: Vec<(usize, &StepReport)> = report
        .steps
        .iter()
        .enumerate()
        .filter(|(_, s)| s.status == "failed")
        .collect();

    let highlights_html = if !failed_steps.is_empty() {
        let items: String = failed_steps
            .iter()
            .map(|(index, step)| {
                let failed_a = step.assertions.iter().find(|a| !a.passed);
                let reason = step
                    .error
                    .as_deref()
                    .or_else(|| failed_a.and_then(|a| a.message.as_deref()))
                    .unwrap_or("Step failed");
                let http_pill = step
                    .response
                    .as_ref()
                    .and_then(|r| r.status)
                    .map(|s| {
                        format!(
                            "<span class=\"http-pill {}\">{s}</span>",
                            get_http_status_class(Some(s))
                        )
                    })
                    .unwrap_or_default();
                format!(
                    "<button type=\"button\" class=\"highlight-item is-fail\" data-jump-step=\"{index}\">\n                  <div class=\"highlight-top\">\n                    <span class=\"step-idx\">{:02}</span>\n                    <strong>{}</strong>\n                    {http_pill}\n                    <span class=\"mono highlight-dur\">{}</span>\n                  </div>\n                  <p class=\"highlight-msg\">{}</p>\n                </button>",
                    index + 1,
                    escape_html(&step.request_name),
                    escape_html(&format_duration(step.duration_ms)),
                    escape_html(reason)
                )
            })
            .collect();
        format!(
            "<div class=\"widget-card\">\n          <div class=\"widget-head\">\n            <h3>Failures ({})</h3>\n            <span class=\"chip chip-bad\">Attention needed</span>\n          </div>\n          <div class=\"highlight-list\">{items}</div>\n        </div>",
            failed_steps.len()
        )
    } else {
        let mut sorted: Vec<(usize, &StepReport)> = report.steps.iter().enumerate().collect();
        sorted.sort_by(|a, b| {
            b.1.duration_ms
                .partial_cmp(&a.1.duration_ms)
                .unwrap_or(std::cmp::Ordering::Equal)
        });
        let items: String = sorted
            .into_iter()
            .take(5)
            .map(|(index, step)| {
                let http_pill = step
                    .response
                    .as_ref()
                    .and_then(|r| r.status)
                    .map(|s| {
                        format!(
                            "<span class=\"http-pill {}\">{s}</span>",
                            get_http_status_class(Some(s))
                        )
                    })
                    .unwrap_or_default();
                format!(
                    "<button type=\"button\" class=\"highlight-item\" data-jump-step=\"{index}\">\n                  <div class=\"highlight-top\">\n                    <span class=\"step-idx\">{:02}</span>\n                    <strong>{}</strong>\n                    {http_pill}\n                    <span class=\"mono highlight-dur\">{}</span>\n                  </div>\n                </button>",
                    index + 1,
                    escape_html(&step.request_name),
                    escape_html(&format_duration(step.duration_ms))
                )
            })
            .collect();
        format!(
            "<div class=\"widget-card\">\n          <div class=\"widget-head\">\n            <h3>Slowest Steps</h3>\n            <span class=\"chip chip-ok\">All clear</span>\n          </div>\n          <div class=\"highlight-list\">{items}</div>\n        </div>"
        )
    };

    let overview_rows_html: String = report
        .steps
        .iter()
        .enumerate()
        .map(|(index, step)| {
            let iter_tag = step
                .iteration_index
                .map(|i| format!("<span class=\"chip chip-muted\">Row #{}</span> ", i + 1))
                .unwrap_or_default();
            let method_pill = step
                .request_method
                .map(|m| {
                    format!(
                        "<span class=\"method-pill {}\">{}</span>",
                        get_method_class(Some(m.as_str())),
                        escape_html(m.as_str())
                    )
                })
                .unwrap_or_default();
            let url_inline = step
                .request_url
                .as_deref()
                .map(|u| format!(" <code class=\"url-inline\">{}</code>", escape_html(u)))
                .unwrap_or_default();
            let http_pill = step
                .response
                .as_ref()
                .and_then(|r| r.status)
                .map(|s| {
                    format!(
                        "<span class=\"http-pill {}\">{s}</span>",
                        get_http_status_class(Some(s))
                    )
                })
                .unwrap_or_else(|| "<span class=\"muted\">—</span>".to_string());
            let passed_a = step.assertions.iter().filter(|a| a.passed).count();
            let assert_cell = if !step.assertions.is_empty() {
                format!(
                    "<span class=\"mono {}\">{passed_a}/{}</span>",
                    if passed_a < step.assertions.len() {
                        "text-bad"
                    } else {
                        "text-ok"
                    },
                    step.assertions.len()
                )
            } else {
                "<span class=\"muted\">—</span>".to_string()
            };
            let size_cell = step
                .response
                .as_ref()
                .map(|r| escape_html(&format_bytes(r.size_bytes)))
                .unwrap_or_else(|| "—".to_string());
            let err_sub = step
                .error
                .as_deref()
                .map(|e| format!("<div class=\"row-err-sub\">{}</div>", escape_html(e)))
                .unwrap_or_default();

            format!(
                "<tr class=\"clickable-row\" data-jump-step=\"{index}\">\n        <td class=\"mono muted\">{}</td>\n        <td>{iter_tag}<strong>{}</strong>{err_sub}</td>\n        <td>{method_pill}{url_inline}</td>\n        <td>{http_pill}</td>\n        <td>{assert_cell}</td>\n        <td class=\"mono\">{}</td>\n        <td class=\"mono muted\">{size_cell}</td>\n        <td><span class=\"badge status-{}\">{}</span></td>\n      </tr>",
                index + 1,
                escape_html(&step.request_name),
                escape_html(&format_duration(step.duration_ms)),
                escape_html(&step.status),
                escape_html(&step.status.to_uppercase())
            )
        })
        .collect::<Vec<_>>()
        .join("\n");

    let mut last_iter_seen: Option<usize> = None;
    let master_list_html: String = report
        .steps
        .iter()
        .enumerate()
        .map(|(index, step)| {
            let mut group_divider = String::new();
            if let Some(iter_idx) = step.iteration_index {
                if last_iter_seen != Some(iter_idx) {
                    last_iter_seen = Some(iter_idx);
                    group_divider =
                        format!("<div class=\"master-group-label\">Data Row #{}</div>", iter_idx + 1);
                }
            }
            let is_selected = index == default_selected_index;
            let body_clip: String = step
                .response
                .as_ref()
                .map(|r| r.body_preview.chars().take(4000).collect())
                .unwrap_or_default();
            let search_blob = format!(
                "{} {} {} {} {} {} {}",
                step.request_name,
                step.request_method.map(|m| m.as_str()).unwrap_or(""),
                step.request_url.as_deref().unwrap_or(""),
                step.status,
                step.response
                    .as_ref()
                    .and_then(|r| r.status)
                    .map(|s| s.to_string())
                    .unwrap_or_default(),
                step.error.as_deref().unwrap_or(""),
                body_clip
            )
            .to_lowercase();

            let passed_a = step.assertions.iter().filter(|a| a.passed).count();
            let assert_tag = if !step.assertions.is_empty() {
                format!(
                    "<span class=\"master-assert {}\">{passed_a}/{} checks</span>",
                    if passed_a < step.assertions.len() {
                        "text-bad"
                    } else {
                        "text-ok"
                    },
                    step.assertions.len()
                )
            } else {
                String::new()
            };
            let method_pill = step
                .request_method
                .map(|m| {
                    format!(
                        "<span class=\"method-pill {}\">{}</span>",
                        get_method_class(Some(m.as_str())),
                        escape_html(m.as_str())
                    )
                })
                .unwrap_or_default();
            let http_pill = step
                .response
                .as_ref()
                .and_then(|r| r.status)
                .map(|s| {
                    format!(
                        "<span class=\"http-pill {}\">{s}</span>",
                        get_http_status_class(Some(s))
                    )
                })
                .unwrap_or_default();

            format!(
                "{group_divider}<button type=\"button\" class=\"master-item {}\" data-select-step=\"{index}\" data-status=\"{}\" data-search=\"{}\">\n        <span class=\"status-bar status-bg-{}\"></span>\n        <div class=\"master-body\">\n          <div class=\"master-top\">\n            <span class=\"step-idx\">{:02}</span>\n            <strong class=\"master-name\">{}</strong>\n            <span class=\"mono master-dur\">{}</span>\n          </div>\n          <div class=\"master-bottom\">\n            {method_pill}\n            {http_pill}\n            {assert_tag}\n            <span class=\"badge-mini status-{}\">{}</span>\n          </div>\n        </div>\n      </button>",
                if is_selected { "is-active" } else { "" },
                escape_html(&step.status),
                escape_html(&search_blob),
                escape_html(&step.status),
                index + 1,
                escape_html(&step.request_name),
                escape_html(&format_duration(step.duration_ms)),
                escape_html(&step.status),
                escape_html(&step.status)
            )
        })
        .collect::<Vec<_>>()
        .join("\n");

    let detail_panes_html = if report.steps.is_empty() {
        "<div class=\"empty-box\">No steps in this run report.</div>".to_string()
    } else {
        report
            .steps
            .iter()
            .enumerate()
            .map(|(index, step)| build_step_detail_pane(step, index, index == default_selected_index))
            .collect::<Vec<_>>()
            .join("\n")
    };

    let run_error_html = report
        .error
        .as_deref()
        .map(|e| {
            format!(
                "<div class=\"error-box\" style=\"margin-bottom:16px\"><div class=\"error-box-title\">Run Error</div><pre class=\"error-trace\">{}</pre></div>",
                escape_html(e)
            )
        })
        .unwrap_or_default();

    let persistence_err_html = report
        .persistence_error
        .as_deref()
        .map(|e| {
            format!(
                "<div class=\"warn-banner\">Report persistence warning: {}</div>",
                escape_html(e)
            )
        })
        .unwrap_or_default();

    let timeline_section_body = if timeline_html.is_empty() {
        "<div class=\"empty-box\">No timeline entries available.</div>".to_string()
    } else {
        timeline_html
    };

    let pass_rate_pct = format_percent(stats.passed_steps, stats.total_steps);
    let assertion_sub = if stats.total_assertions > 0 {
        format!(
            "{} passed",
            format_percent(stats.passed_assertions, stats.total_assertions)
        )
    } else {
        "No assertions configured".to_string()
    };

    format!(
        r#"<!doctype html>
<html lang="en" data-theme="dark">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>Perseid Report — {seq_name_html}</title>
<style>
{css}
</style>
</head>
<body>
<div class="app-shell">
  <aside class="sidebar">
    <div class="brand">
      <div class="brand-row">
        <span class="brand-logo">Perseid</span>
        <span class="badge status-{status_html}">{status_upper}</span>
      </div>
      <h2 class="brand-title">{seq_name_html}</h2>
      <p class="brand-sub">Sequence Test Report</p>
    </div>
    <nav class="nav-list" aria-label="Report sections">
      <button type="button" class="nav-btn is-active" data-nav="overview">
        <span>Overview</span>
        <span class="nav-count">{pass_rate_html}</span>
      </button>
      <button type="button" class="nav-btn" data-nav="steps">
        <span>Steps</span>
        <span class="nav-count">{total_steps}</span>
      </button>
      <button type="button" class="nav-btn" data-nav="timeline">
        <span>Timeline</span>
        <span class="nav-count">{duration_html}</span>
      </button>
    </nav>
    <div class="sidebar-footer">
      <div class="sidebar-actions">
        <button type="button" class="btn-mini" id="theme-toggle">Light Mode</button>
        <button type="button" class="btn-mini" id="print-btn">Print / PDF</button>
      </div>
      <div class="sidebar-meta">
        <div>Run: <code>{run_id_html}</code></div>
        <div>Started: {started_html}</div>
      </div>
    </div>
  </aside>

  <main class="main-content">
    <section id="view-overview" class="view-panel is-active">
      <header class="page-header">
        <div>
          <h1>{seq_name_html}</h1>
          <div class="header-meta">
            <span>Started: <strong class="mono">{started_html}</strong></span>
            <span>Finished: <strong class="mono">{finished_html}</strong></span>
            <span>Duration: <strong class="mono">{duration_html}</strong></span>
          </div>
        </div>
        <span class="badge status-{status_html}">{status_upper}</span>
      </header>

      {run_error_html}
      {persistence_err_html}

      <div class="kpi-grid">
        <div class="kpi-card">
          <div class="kpi-label">Pass Rate</div>
          <div class="kpi-value {pass_rate_cls}">{pass_rate_html}</div>
          <div class="kpi-sub"><span>{passed_steps} of {total_steps} steps passed</span></div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">Steps Breakdown</div>
          <div class="kpi-value">{total_steps}</div>
          <div class="kpi-sub">
            <span class="text-ok">{passed_steps} passed</span>
            <span class="{failed_cls}">{failed_steps} failed</span>
            <span>{skipped_and_cancelled} skipped</span>
          </div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">Assertions</div>
          <div class="kpi-value {assert_cls}">{passed_assertions} / {total_assertions}</div>
          <div class="kpi-sub"><span>{assertion_sub}</span></div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">Total Duration</div>
          <div class="kpi-value mono">{duration_html}</div>
          <div class="kpi-sub"><span>Avg step: {avg_dur_html}</span></div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">Response Payload</div>
          <div class="kpi-value mono">{payload_html}</div>
          <div class="kpi-sub"><span>Total captured bytes</span></div>
        </div>
      </div>

      <div class="widgets-grid">
        <div class="widget-card">
          <div class="widget-head">
            <h3>Execution Summary</h3>
            <span class="chip chip-muted">{total_steps} steps</span>
          </div>
          <div class="donut-wrap">
            {donut_svg}
            <div class="legend-list">
              <button type="button" class="legend-btn" data-filter-jump="passed">
                <span class="legend-left"><span class="dot status-bg-passed"></span>Passed</span>
                <strong class="mono">{passed_steps} ({passed_pct})</strong>
              </button>
              <button type="button" class="legend-btn" data-filter-jump="failed">
                <span class="legend-left"><span class="dot status-bg-failed"></span>Failed</span>
                <strong class="mono">{failed_steps} ({failed_pct})</strong>
              </button>
              <button type="button" class="legend-btn" data-filter-jump="skipped">
                <span class="legend-left"><span class="dot status-bg-skipped"></span>Skipped</span>
                <strong class="mono">{skipped_steps} ({skipped_pct})</strong>
              </button>
              <button type="button" class="legend-btn" data-filter-jump="cancelled">
                <span class="legend-left"><span class="dot status-bg-cancelled"></span>Cancelled</span>
                <strong class="mono">{cancelled_steps} ({cancelled_pct})</strong>
              </button>
            </div>
          </div>
        </div>
        {highlights_html}
      </div>

      <div class="widget-card">
        <div class="widget-head">
          <h3>Steps Summary</h3>
          <span class="muted">Click any step to inspect full request, assertions, headers &amp; response body</span>
        </div>
        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr><th>#</th><th>Step</th><th>Request</th><th>HTTP</th><th>Assertions</th><th>Duration</th><th>Size</th><th>Status</th></tr>
            </thead>
            <tbody>
              {overview_rows_html}
            </tbody>
          </table>
        </div>
      </div>
    </section>

    <section id="view-steps" class="view-panel">
      <div class="steps-toolbar">
        <div class="filter-pills" role="group" aria-label="Filter steps by status">
          <button type="button" class="filter-btn is-active" data-status-filter="all">All ({total_steps})</button>
          <button type="button" class="filter-btn" data-status-filter="passed"><span class="dot status-bg-passed"></span>Passed ({passed_steps})</button>
          <button type="button" class="filter-btn" data-status-filter="failed"><span class="dot status-bg-failed"></span>Failed ({failed_steps})</button>
          <button type="button" class="filter-btn" data-status-filter="skipped"><span class="dot status-bg-skipped"></span>Skipped ({skipped_steps})</button>
          <button type="button" class="filter-btn" data-status-filter="cancelled"><span class="dot status-bg-cancelled"></span>Cancelled ({cancelled_steps})</button>
        </div>
        <input type="search" id="step-search" class="search-input" placeholder="Search step, URL, status, error, response…" aria-label="Search steps" />
      </div>

      <div class="master-detail">
        <div class="master-list" id="master-list">
          {master_list_html}
          <div class="master-empty" id="master-empty">No steps match the current filter.</div>
        </div>
        <div class="detail-container" id="detail-container">
          {detail_panes_html}
        </div>
      </div>
    </section>

    <section id="view-timeline" class="view-panel">
      <div class="widget-card">
        <div class="widget-head">
          <h3>Execution Timeline</h3>
          <span class="muted">Total duration: <strong class="mono">{duration_html}</strong> · Click a bar to inspect step details</span>
        </div>
        <div class="timeline-list">
          {timeline_section_body}
        </div>
      </div>
    </section>
  </main>
</div>

<script>
{js}
</script>
</body>
</html>"#,
        seq_name_html = escape_html(&report.sequence_name),
        css = REPORT_HTML_CSS,
        js = REPORT_HTML_JS,
        status_html = escape_html(&report.status),
        status_upper = escape_html(&report.status.to_uppercase()),
        pass_rate_html = escape_html(&pass_rate_pct),
        total_steps = stats.total_steps,
        duration_html = escape_html(&format_duration(report.duration_ms)),
        run_id_html = escape_html(&report.id),
        started_html = escape_html(&report.started_at),
        finished_html = escape_html(&report.finished_at),
        run_error_html = run_error_html,
        persistence_err_html = persistence_err_html,
        pass_rate_cls = if stats.failed_steps > 0 { "text-bad" } else { "text-ok" },
        passed_steps = stats.passed_steps,
        failed_cls = if stats.failed_steps > 0 { "text-bad" } else { "" },
        failed_steps = stats.failed_steps,
        skipped_and_cancelled = stats.skipped_steps + stats.cancelled_steps,
        assert_cls = if stats.failed_assertions > 0 { "text-bad" } else { "" },
        passed_assertions = stats.passed_assertions,
        total_assertions = stats.total_assertions,
        assertion_sub = escape_html(&assertion_sub),
        avg_dur_html = escape_html(&format_duration(stats.avg_step_duration_ms)),
        payload_html = escape_html(&format_bytes(stats.total_response_bytes)),
        donut_svg = donut_svg,
        passed_pct = escape_html(&format_percent(stats.passed_steps, stats.total_steps)),
        failed_pct = escape_html(&format_percent(stats.failed_steps, stats.total_steps)),
        skipped_steps = stats.skipped_steps,
        skipped_pct = escape_html(&format_percent(stats.skipped_steps, stats.total_steps)),
        cancelled_steps = stats.cancelled_steps,
        cancelled_pct = escape_html(&format_percent(stats.cancelled_steps, stats.total_steps)),
        highlights_html = highlights_html,
        overview_rows_html = overview_rows_html,
        master_list_html = master_list_html,
        detail_panes_html = detail_panes_html,
        timeline_section_body = timeline_section_body,
    )
}

/// Generates JUnit XML matching `exportReportAsJunitXml` in Electron.
pub fn export_report_as_junit_xml(report: &RunReport) -> String {
    let failures = report.steps.iter().filter(|s| s.status == "failed").count();
    let skipped = report
        .steps
        .iter()
        .filter(|s| s.status == "skipped" || s.status == "cancelled")
        .count();
    let total_sec = format!("{:.3}", report.duration_ms / 1000.0);

    let cases: String = report
        .steps
        .iter()
        .map(|step| {
            let time_sec = format!("{:.3}", step.duration_ms / 1000.0);
            let case_name = step
                .iteration_index
                .map(|i| format!("[Row {}] {}", i + 1, step.request_name))
                .unwrap_or_else(|| step.request_name.clone());
            let attrs = format!(
                "classname=\"{}\" name=\"{}\" time=\"{time_sec}\"",
                escape_xml(&report.sequence_name),
                escape_xml(&case_name)
            );
            if step.status == "passed" {
                return format!("    <testcase {attrs} />");
            }
            if step.status == "skipped" || step.status == "cancelled" {
                let msg = step
                    .error
                    .clone()
                    .unwrap_or_else(|| format!("Step {}", step.status));
                return format!(
                    "    <testcase {attrs}>\n      <skipped message=\"{}\" />\n    </testcase>",
                    escape_xml(&msg)
                );
            }
            let failed_assertions: Vec<String> = step
                .assertions
                .iter()
                .filter(|a| !a.passed)
                .map(|a| {
                    format!(
                        "{} (actual: {}, expected: {})",
                        a.message.as_deref().unwrap_or(&a.assertion_id),
                        format_json_value(a.actual.as_ref()),
                        format_json_value(a.expected.as_ref())
                    )
                })
                .collect();
            let mut detail_parts = Vec::new();
            if let Some(e) = &step.error {
                detail_parts.push(e.clone());
            }
            detail_parts.extend(failed_assertions.clone());
            let detail = if detail_parts.is_empty() {
                "Step failed".to_string()
            } else {
                detail_parts.join("\n")
            };
            let msg = step
                .error
                .as_deref()
                .or_else(|| failed_assertions.first().map(|s| s.as_str()))
                .unwrap_or("Assertion failed");
            format!(
                "    <testcase {attrs}>\n      <failure message=\"{}\">{}</failure>\n    </testcase>",
                escape_xml(msg),
                escape_xml(&detail)
            )
        })
        .collect::<Vec<_>>()
        .join("\n");

    format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<testsuites>\n  <testsuite name=\"{}\" tests=\"{}\" failures=\"{failures}\" skipped=\"{skipped}\" time=\"{total_sec}\" timestamp=\"{}\">\n{cases}\n  </testsuite>\n</testsuites>",
        escape_xml(&report.sequence_name),
        report.steps.len(),
        escape_xml(&report.started_at)
    )
}

const REPORT_HTML_CSS: &str = r#"  :root, :root[data-theme="dark"] {
    --bg: #0e1117;
    --surface: #151a23;
    --surface-2: #1c222e;
    --surface-3: #232b3a;
    --input: #0c0f15;
    --ink: #eef2f8;
    --ink-2: #c5cfdf;
    --muted: #8a97ae;
    --rule: #273041;
    --rule-2: #38445c;
    --accent: #6b8afd;
    --accent-soft: rgba(107, 138, 253, 0.16);
    --ok: #4cc38a;
    --ok-soft: rgba(76, 195, 138, 0.14);
    --bad: #f26d6d;
    --bad-soft: rgba(242, 109, 109, 0.15);
    --warn: #eab308;
    --warn-soft: rgba(234, 179, 8, 0.15);
    --info: #60a5fa;
    --info-soft: rgba(96, 165, 250, 0.15);
    --cancel: #94a3b8;
    --cancel-soft: rgba(148, 163, 184, 0.16);
    --tok-key: #93c5fd;
    --tok-str: #86efac;
    --tok-num: #fcd34d;
    --tok-bool: #f9a8d4;
    --tok-null: #94a3b8;
    --shadow: 0 6px 24px rgba(0, 0, 0, 0.3);
  }
  :root[data-theme="light"] {
    --bg: #f4f6fa;
    --surface: #ffffff;
    --surface-2: #f8fafc;
    --surface-3: #eef2f7;
    --input: #ffffff;
    --ink: #111827;
    --ink-2: #334155;
    --muted: #64748b;
    --rule: #e2e8f0;
    --rule-2: #cbd5e1;
    --accent: #4f46e5;
    --accent-soft: rgba(79, 70, 229, 0.1);
    --ok: #16a34a;
    --ok-soft: rgba(22, 163, 74, 0.12);
    --bad: #dc2626;
    --bad-soft: rgba(220, 38, 38, 0.11);
    --warn: #ca8a04;
    --warn-soft: rgba(202, 138, 4, 0.13);
    --info: #2563eb;
    --info-soft: rgba(37, 99, 235, 0.11);
    --cancel: #64748b;
    --cancel-soft: rgba(100, 116, 139, 0.13);
    --tok-key: #1d4ed8;
    --tok-str: #15803d;
    --tok-num: #b45309;
    --tok-bool: #be185d;
    --tok-null: #64748b;
    --shadow: 0 4px 16px rgba(15, 23, 42, 0.06);
  }
  * { box-sizing: border-box; }
  html, body { height: 100%; margin: 0; }
  body {
    font-family: Inter, "Plus Jakarta Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    background: var(--bg);
    color: var(--ink);
    font-size: 13px;
    line-height: 1.5;
  }
  code, pre, .mono {
    font-family: "JetBrains Mono", "Cascadia Mono", Consolas, ui-monospace, monospace;
  }
  .app-shell { display: grid; grid-template-columns: 236px minmax(0, 1fr); min-height: 100vh; }
  .sidebar {
    background: var(--surface); border-right: 1px solid var(--rule); padding: 20px 14px;
    display: flex; flex-direction: column; gap: 20px; position: sticky; top: 0; height: 100vh; overflow-y: auto;
  }
  .brand { padding: 4px 8px 12px; border-bottom: 1px solid var(--rule); }
  .brand-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 8px; }
  .brand-logo { font-weight: 800; font-size: 13px; letter-spacing: 0.06em; text-transform: uppercase; color: var(--accent); }
  .brand-title { margin: 0; font-size: 15px; font-weight: 700; line-height: 1.3; word-break: break-word; }
  .brand-sub { margin: 4px 0 0; font-size: 11px; color: var(--muted); }
  .nav-list { display: flex; flex-direction: column; gap: 4px; }
  .nav-btn {
    display: flex; align-items: center; justify-content: space-between; width: 100%; padding: 9px 11px;
    border: 1px solid transparent; border-radius: 6px; background: transparent; color: var(--ink-2);
    font: inherit; font-weight: 600; cursor: pointer; text-align: left;
  }
  .nav-btn:hover { background: var(--surface-2); color: var(--ink); }
  .nav-btn.is-active { background: var(--accent-soft); color: var(--accent); border-color: color-mix(in srgb, var(--accent) 35%, transparent); }
  .nav-count { font-size: 11px; padding: 1px 7px; border-radius: 999px; background: var(--surface-3); color: var(--muted); }
  .nav-btn.is-active .nav-count { background: var(--accent); color: #fff; }
  .sidebar-footer { margin-top: auto; padding-top: 14px; border-top: 1px solid var(--rule); display: flex; flex-direction: column; gap: 8px; }
  .sidebar-actions { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; }
  .sidebar-meta { font-size: 11px; color: var(--muted); word-break: break-all; }
  .main-content { padding: 24px 28px 40px; min-width: 0; }
  .view-panel { display: none; }
  .view-panel.is-active { display: block; }
  .page-header { display: flex; flex-wrap: wrap; align-items: flex-start; justify-content: space-between; gap: 16px; margin-bottom: 20px; }
  .page-header h1 { margin: 0 0 6px; font-size: 22px; letter-spacing: -0.02em; }
  .header-meta { display: flex; flex-wrap: wrap; gap: 12px; color: var(--muted); font-size: 12px; }
  .kpi-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 12px; margin-bottom: 18px; }
  .kpi-card { background: var(--surface); border: 1px solid var(--rule); border-radius: 8px; padding: 14px 16px; }
  .kpi-label { font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.05em; color: var(--muted); margin-bottom: 6px; }
  .kpi-value { font-size: 24px; font-weight: 700; letter-spacing: -0.02em; line-height: 1.15; }
  .kpi-sub { margin-top: 6px; font-size: 12px; color: var(--muted); display: flex; flex-wrap: wrap; gap: 8px; }
  .widgets-grid { display: grid; grid-template-columns: minmax(280px, 1fr) minmax(300px, 1.35fr); gap: 16px; margin-bottom: 18px; }
  .widget-card { background: var(--surface); border: 1px solid var(--rule); border-radius: 8px; padding: 16px 18px; margin-bottom: 16px; }
  .widgets-grid .widget-card { margin-bottom: 0; }
  .widget-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; margin-bottom: 14px; }
  .widget-head h3 { margin: 0; font-size: 14px; font-weight: 700; }
  .donut-wrap { display: flex; align-items: center; gap: 20px; flex-wrap: wrap; }
  .donut-svg { width: 140px; height: 140px; flex-shrink: 0; }
  .donut-pct { font-size: 24px; font-weight: 800; fill: var(--ink); }
  .donut-sub { font-size: 10px; font-weight: 700; letter-spacing: 0.08em; fill: var(--muted); }
  .legend-list { display: flex; flex-direction: column; gap: 6px; flex: 1; min-width: 150px; }
  .legend-btn { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 6px 8px; border-radius: 6px; border: 1px solid transparent; background: var(--surface-2); color: var(--ink); font: inherit; cursor: pointer; }
  .legend-btn:hover { border-color: var(--rule-2); }
  .legend-left { display: flex; align-items: center; gap: 8px; }
  .dot { width: 9px; height: 9px; border-radius: 999px; display: inline-block; flex-shrink: 0; }
  .status-bg-passed { background: var(--ok); }
  .status-bg-failed { background: var(--bad); }
  .status-bg-skipped { background: var(--warn); }
  .status-bg-cancelled { background: var(--cancel); }
  .highlight-list { display: flex; flex-direction: column; gap: 8px; }
  .highlight-item { width: 100%; text-align: left; background: var(--surface-2); border: 1px solid var(--rule); border-radius: 6px; padding: 10px 12px; color: var(--ink); font: inherit; cursor: pointer; }
  .highlight-item:hover { border-color: var(--accent); }
  .highlight-item.is-fail { border-left: 3px solid var(--bad); }
  .highlight-top { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .highlight-dur { margin-left: auto; color: var(--muted); font-size: 12px; }
  .highlight-msg { margin: 5px 0 0; font-size: 12px; color: var(--bad); }
  .badge, .badge-mini { display: inline-flex; align-items: center; border-radius: 999px; font-weight: 700; letter-spacing: 0.03em; white-space: nowrap; }
  .badge { padding: 3px 9px; font-size: 11px; }
  .badge-mini { padding: 1px 7px; font-size: 10px; text-transform: uppercase; }
  .status-passed { background: var(--ok-soft); color: var(--ok); }
  .status-failed { background: var(--bad-soft); color: var(--bad); }
  .status-skipped { background: var(--warn-soft); color: var(--warn); }
  .status-cancelled { background: var(--cancel-soft); color: var(--cancel); }
  .method-pill, .http-pill, .chip { display: inline-flex; align-items: center; padding: 2px 7px; border-radius: 4px; font-size: 11px; font-weight: 700; font-family: "JetBrains Mono", Consolas, monospace; white-space: nowrap; }
  .method-get { background: var(--ok-soft); color: var(--ok); }
  .method-post { background: var(--info-soft); color: var(--info); }
  .method-put { background: var(--warn-soft); color: var(--warn); }
  .method-patch { background: rgba(192, 132, 252, 0.16); color: #c084fc; }
  .method-delete { background: var(--bad-soft); color: var(--bad); }
  .method-other { background: var(--surface-3); color: var(--ink-2); }
  .http-2xx { background: var(--ok-soft); color: var(--ok); }
  .http-3xx { background: var(--info-soft); color: var(--info); }
  .http-4xx { background: var(--warn-soft); color: var(--warn); }
  .http-5xx { background: var(--bad-soft); color: var(--bad); }
  .http-none { background: var(--surface-3); color: var(--muted); }
  .chip { font-family: inherit; font-weight: 600; border-radius: 999px; }
  .chip-muted { background: var(--surface-3); color: var(--ink-2); }
  .chip-ok { background: var(--ok-soft); color: var(--ok); }
  .chip-bad { background: var(--bad-soft); color: var(--bad); }
  .chip-info { background: var(--info-soft); color: var(--info); }
  .text-ok { color: var(--ok); }
  .text-bad { color: var(--bad); }
  .muted { color: var(--muted); }
  .table-wrap { overflow-x: auto; }
  .data-table { width: 100%; border-collapse: collapse; font-size: 12.5px; }
  .data-table th, .data-table td { text-align: left; padding: 9px 10px; border-bottom: 1px solid var(--rule); vertical-align: top; }
  .data-table th { color: var(--muted); font-weight: 600; font-size: 11px; text-transform: uppercase; letter-spacing: 0.04em; background: var(--surface-2); }
  .clickable-row { cursor: pointer; }
  .clickable-row:hover td { background: var(--surface-2); }
  .row-fail td { background: color-mix(in srgb, var(--bad-soft) 45%, transparent); }
  .row-err-sub { font-size: 11.5px; color: var(--bad); margin-top: 2px; }
  .url-inline { font-size: 11.5px; color: var(--muted); word-break: break-all; }
  .cell-code { font-size: 11.5px; word-break: break-word; white-space: pre-wrap; }
  .header-key { font-size: 11.5px; color: var(--tok-key); white-space: nowrap; }
  .step-idx { font-family: "JetBrains Mono", Consolas, monospace; font-size: 11px; color: var(--muted); min-width: 22px; }
  .step-idx-lg { font-family: "JetBrains Mono", Consolas, monospace; font-size: 13px; font-weight: 700; background: var(--surface-3); color: var(--ink-2); border-radius: 6px; padding: 5px 9px; flex-shrink: 0; }
  .steps-toolbar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 14px; }
  .filter-pills { display: flex; flex-wrap: wrap; gap: 6px; }
  .filter-btn { display: inline-flex; align-items: center; gap: 6px; padding: 6px 11px; border-radius: 999px; border: 1px solid var(--rule); background: var(--surface); color: var(--ink-2); font: inherit; font-size: 12px; font-weight: 600; cursor: pointer; }
  .filter-btn:hover { border-color: var(--rule-2); color: var(--ink); }
  .filter-btn.is-active { background: var(--accent-soft); border-color: var(--accent); color: var(--accent); }
  .search-input { min-width: 240px; flex: 0 1 320px; padding: 7px 11px; border-radius: 6px; border: 1px solid var(--rule); background: var(--input); color: var(--ink); font: inherit; }
  .search-input:focus { outline: 2px solid var(--accent); outline-offset: -1px; }
  .master-detail { display: grid; grid-template-columns: 330px minmax(0, 1fr); gap: 16px; align-items: start; }
  .master-list { background: var(--surface); border: 1px solid var(--rule); border-radius: 8px; overflow: hidden; max-height: calc(100vh - 140px); overflow-y: auto; position: sticky; top: 20px; }
  .master-group-label { padding: 7px 12px; font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.05em; color: var(--muted); background: var(--surface-2); border-bottom: 1px solid var(--rule); }
  .master-item { display: flex; width: 100%; padding: 0; border: 0; border-bottom: 1px solid var(--rule); background: transparent; color: var(--ink); font: inherit; text-align: left; cursor: pointer; }
  .master-item:last-child { border-bottom: 0; }
  .master-item:hover { background: var(--surface-2); }
  .master-item.is-active { background: var(--accent-soft); }
  .master-item.is-hidden { display: none; }
  .status-bar { width: 4px; flex-shrink: 0; }
  .master-body { flex: 1; min-width: 0; padding: 10px 12px; }
  .master-top { display: flex; align-items: center; gap: 6px; margin-bottom: 5px; }
  .master-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 13px; }
  .master-dur { font-size: 11px; color: var(--muted); flex-shrink: 0; }
  .master-bottom { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
  .master-assert { font-size: 11px; font-weight: 600; }
  .master-empty { display: none; padding: 20px 14px; text-align: center; color: var(--muted); }
  .master-empty.is-visible { display: block; }
  .detail-container { min-width: 0; }
  .step-detail-pane { display: none; background: var(--surface); border: 1px solid var(--rule); border-radius: 8px; padding: 20px; box-shadow: var(--shadow); }
  .step-detail-pane.is-active { display: block; }
  .detail-header { padding-bottom: 14px; border-bottom: 1px solid var(--rule); margin-bottom: 16px; }
  .detail-title-row { display: flex; align-items: flex-start; gap: 12px; }
  .detail-title-col { flex: 1; min-width: 0; }
  .detail-title-line { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .detail-title-line h3 { margin: 0; font-size: 18px; letter-spacing: -0.01em; }
  .detail-meta-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; margin-top: 8px; font-size: 12px; color: var(--muted); }
  .meta-item strong { color: var(--ink-2); }
  .url-bar { display: flex; align-items: center; gap: 8px; margin-top: 12px; padding: 8px 10px; background: var(--surface-2); border: 1px solid var(--rule); border-radius: 6px; }
  .url-text { flex: 1; min-width: 0; font-size: 12px; color: var(--ink-2); word-break: break-all; }
  .detail-section { margin-top: 18px; }
  .section-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; margin-bottom: 10px; }
  .section-head h4 { margin: 0; font-size: 13px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.04em; color: var(--muted); }
  .section-meta { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
  .error-box { margin-top: 14px; background: var(--bad-soft); border: 1px solid color-mix(in srgb, var(--bad) 40%, transparent); border-left: 3px solid var(--bad); border-radius: 6px; padding: 12px 14px; }
  .error-box-title { font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.05em; color: var(--bad); margin-bottom: 6px; }
  .error-trace { margin: 0; white-space: pre-wrap; word-break: break-word; font-size: 12px; color: var(--ink); }
  .warn-banner { margin-bottom: 10px; padding: 8px 12px; border-radius: 6px; background: var(--warn-soft); color: var(--warn); font-size: 12px; font-weight: 600; }
  .resp-toolbar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px; border-bottom: 1px solid var(--rule); padding-bottom: 8px; margin-bottom: 10px; }
  .resp-tabs { display: flex; align-items: center; gap: 4px; }
  .resp-tab { display: inline-flex; align-items: center; gap: 6px; padding: 6px 11px; border: 1px solid transparent; border-radius: 6px; background: transparent; color: var(--muted); font: inherit; font-size: 12px; font-weight: 600; cursor: pointer; }
  .resp-tab:hover { color: var(--ink); background: var(--surface-2); }
  .resp-tab.is-active { color: var(--accent); background: var(--accent-soft); border-color: color-mix(in srgb, var(--accent) 30%, transparent); }
  .tab-count { font-size: 10.5px; padding: 0 6px; border-radius: 999px; background: var(--surface-3); color: var(--ink-2); }
  .resp-actions { display: flex; align-items: center; gap: 6px; }
  .seg-toggle { display: inline-flex; border: 1px solid var(--rule); border-radius: 5px; overflow: hidden; }
  .seg-btn { padding: 4px 9px; border: 0; background: var(--surface-2); color: var(--muted); font: inherit; font-size: 11.5px; font-weight: 600; cursor: pointer; }
  .seg-btn.is-active { background: var(--accent); color: #fff; }
  .btn-mini { padding: 5px 10px; border-radius: 5px; border: 1px solid var(--rule); background: var(--surface-2); color: var(--ink-2); font: inherit; font-size: 11.5px; font-weight: 600; cursor: pointer; white-space: nowrap; }
  .btn-mini:hover { border-color: var(--rule-2); color: var(--ink); }
  .btn-mini.is-active { border-color: var(--accent); color: var(--accent); background: var(--accent-soft); }
  .resp-panel { display: none; }
  .resp-panel.is-active { display: block; }
  .code-viewer { display: none; margin: 0; padding: 14px; background: var(--input); border: 1px solid var(--rule); border-radius: 6px; font-size: 12px; line-height: 1.55; overflow: auto; max-height: 520px; color: var(--ink-2); }
  .code-viewer.is-active { display: block; }
  .code-viewer.is-wrapped { white-space: pre-wrap; word-break: break-word; }
  .tok-key { color: var(--tok-key); }
  .tok-str { color: var(--tok-str); }
  .tok-num { color: var(--tok-num); }
  .tok-bool { color: var(--tok-bool); font-weight: 600; }
  .tok-null { color: var(--tok-null); font-style: italic; }
  .empty-box { padding: 16px; text-align: center; color: var(--muted); background: var(--surface-2); border: 1px dashed var(--rule); border-radius: 6px; font-size: 12.5px; }
  .image-preview-wrap { padding: 16px; background: var(--input); border: 1px solid var(--rule); border-radius: 6px; text-align: center; }
  .image-preview-wrap img { max-width: 100%; max-height: 440px; border-radius: 4px; }
  .timeline-list { display: flex; flex-direction: column; gap: 8px; }
  .timeline-row { display: grid; grid-template-columns: minmax(200px, 280px) minmax(160px, 1fr) 150px; align-items: center; gap: 14px; width: 100%; padding: 10px 12px; border: 1px solid var(--rule); border-radius: 6px; background: var(--surface-2); color: var(--ink); font: inherit; text-align: left; cursor: pointer; }
  .timeline-row:hover { border-color: var(--accent); }
  .timeline-label { display: flex; align-items: center; gap: 6px; min-width: 0; }
  .timeline-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 600; }
  .timeline-track { position: relative; height: 16px; border-radius: 999px; background: var(--surface-3); overflow: hidden; }
  .timeline-bar { position: absolute; top: 2px; bottom: 2px; border-radius: 999px; min-width: 6px; }
  .timeline-meta { display: flex; align-items: center; justify-content: flex-end; gap: 8px; font-size: 12px; }
  @media (max-width: 980px) {
    .app-shell { grid-template-columns: 1fr; }
    .sidebar { position: static; height: auto; border-right: 0; border-bottom: 1px solid var(--rule); }
    .nav-list { flex-direction: row; flex-wrap: wrap; }
    .nav-btn { width: auto; }
    .widgets-grid, .master-detail { grid-template-columns: 1fr; }
    .master-list { position: static; max-height: 300px; }
    .timeline-row { grid-template-columns: 1fr; gap: 8px; }
  }
  @media print {
    :root, :root[data-theme="dark"] {
      --bg: #fff; --surface: #fff; --surface-2: #f8fafc; --surface-3: #f1f5f9;
      --input: #f8fafc; --ink: #111; --ink-2: #333; --muted: #555;
      --rule: #ddd; --rule-2: #ccc; --shadow: none;
    }
    .sidebar, .steps-toolbar, .master-list, .resp-toolbar, .btn-mini { display: none !important; }
    .app-shell, .master-detail { display: block; }
    .main-content { padding: 0; }
    .view-panel { display: block !important; margin-bottom: 24px; }
    #view-timeline { display: none !important; }
    .step-detail-pane { display: block !important; break-inside: avoid; margin-bottom: 16px; box-shadow: none; }
    .resp-panel { display: block !important; margin-top: 10px; }
    .code-viewer { max-height: none; white-space: pre-wrap; word-break: break-word; }
    .code-viewer[data-body-view="raw"] { display: none !important; }
  }"#;

const REPORT_HTML_JS: &str = r#"(function () {
  var activeFilter = 'all';
  var navButtons = document.querySelectorAll('[data-nav]');
  var viewPanels = document.querySelectorAll('.view-panel');
  var masterItems = document.querySelectorAll('[data-select-step]');
  var detailPanes = document.querySelectorAll('[data-step-pane]');
  var filterButtons = document.querySelectorAll('[data-status-filter]');
  var searchInput = document.getElementById('step-search');
  var masterEmpty = document.getElementById('master-empty');

  function setView(name) {
    navButtons.forEach(function (btn) {
      btn.classList.toggle('is-active', btn.getAttribute('data-nav') === name);
    });
    viewPanels.forEach(function (panel) {
      panel.classList.toggle('is-active', panel.id === 'view-' + name);
    });
  }

  function selectStep(index) {
    var idxStr = String(index);
    masterItems.forEach(function (item) {
      item.classList.toggle('is-active', item.getAttribute('data-select-step') === idxStr);
    });
    detailPanes.forEach(function (pane) {
      pane.classList.toggle('is-active', pane.getAttribute('data-step-pane') === idxStr);
    });
  }

  function applyFilters() {
    var query = (searchInput ? searchInput.value : '').trim().toLowerCase();
    var visibleCount = 0;
    var firstVisibleIndex = null;
    var currentActiveVisible = false;

    masterItems.forEach(function (item) {
      var status = item.getAttribute('data-status') || '';
      var haystack = item.getAttribute('data-search') || '';
      var matchStatus = activeFilter === 'all' || status === activeFilter;
      var matchQuery = !query || haystack.indexOf(query) !== -1;
      var visible = matchStatus && matchQuery;
      item.classList.toggle('is-hidden', !visible);
      if (visible) {
        visibleCount += 1;
        if (firstVisibleIndex === null) firstVisibleIndex = item.getAttribute('data-select-step');
        if (item.classList.contains('is-active')) currentActiveVisible = true;
      }
    });

    if (masterEmpty) masterEmpty.classList.toggle('is-visible', visibleCount === 0);
    if (!currentActiveVisible && firstVisibleIndex !== null) {
      selectStep(firstVisibleIndex);
    }
  }

  function setStatusFilter(status) {
    activeFilter = status;
    filterButtons.forEach(function (btn) {
      btn.classList.toggle('is-active', btn.getAttribute('data-status-filter') === status);
    });
    applyFilters();
  }

  navButtons.forEach(function (btn) {
    btn.addEventListener('click', function () {
      setView(btn.getAttribute('data-nav'));
    });
  });

  masterItems.forEach(function (item) {
    item.addEventListener('click', function () {
      selectStep(item.getAttribute('data-select-step'));
    });
  });

  document.querySelectorAll('[data-jump-step]').forEach(function (el) {
    el.addEventListener('click', function () {
      var idx = el.getAttribute('data-jump-step');
      setStatusFilter('all');
      if (searchInput) searchInput.value = '';
      applyFilters();
      selectStep(idx);
      setView('steps');
      window.scrollTo({ top: 0, behavior: 'smooth' });
    });
  });

  document.querySelectorAll('[data-filter-jump]').forEach(function (el) {
    el.addEventListener('click', function () {
      var status = el.getAttribute('data-filter-jump') || 'all';
      setView('steps');
      setStatusFilter(status);
    });
  });

  filterButtons.forEach(function (btn) {
    btn.addEventListener('click', function () {
      setStatusFilter(btn.getAttribute('data-status-filter') || 'all');
    });
  });

  if (searchInput) {
    searchInput.addEventListener('input', applyFilters);
  }

  document.querySelectorAll('[data-response-box]').forEach(function (box) {
    var tabs = box.querySelectorAll('[data-resp-tab]');
    var panels = box.querySelectorAll('[data-resp-panel]');
    tabs.forEach(function (tab) {
      tab.addEventListener('click', function () {
        var target = tab.getAttribute('data-resp-tab');
        tabs.forEach(function (t) { t.classList.toggle('is-active', t === tab); });
        panels.forEach(function (p) { p.classList.toggle('is-active', p.getAttribute('data-resp-panel') === target); });
      });
    });

    var formatBtns = box.querySelectorAll('[data-format-btn]');
    var codeViews = box.querySelectorAll('[data-body-view]');
    formatBtns.forEach(function (btn) {
      btn.addEventListener('click', function () {
        var mode = btn.getAttribute('data-format-btn');
        formatBtns.forEach(function (b) { b.classList.toggle('is-active', b === btn); });
        codeViews.forEach(function (v) { v.classList.toggle('is-active', v.getAttribute('data-body-view') === mode); });
      });
    });

    var wrapBtn = box.querySelector('[data-wrap-toggle]');
    if (wrapBtn) {
      wrapBtn.addEventListener('click', function () {
        var active = wrapBtn.classList.toggle('is-active');
        codeViews.forEach(function (v) { v.classList.toggle('is-wrapped', active); });
      });
    }

    var copyBodyBtn = box.querySelector('[data-copy-body]');
    if (copyBodyBtn) {
      copyBodyBtn.addEventListener('click', function () {
        var activeView = box.querySelector('[data-body-view].is-active') || box.querySelector('[data-body-view]');
        var text = activeView ? (activeView.textContent || '') : '';
        copyText(text, copyBodyBtn, 'Copy Body');
      });
    }
  });

  document.querySelectorAll('[data-copy-text]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      copyText(btn.getAttribute('data-copy-text') || '', btn, 'Copy URL');
    });
  });

  function copyText(text, btn, originalLabel) {
    function flash() {
      btn.textContent = 'Copied!';
      setTimeout(function () { btn.textContent = originalLabel; }, 1400);
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(flash).catch(fallbackCopy);
    } else {
      fallbackCopy();
    }
    function fallbackCopy() {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand('copy'); } catch (e) {}
      document.body.removeChild(ta);
      flash();
    }
  }

  var themeBtn = document.getElementById('theme-toggle');
  if (themeBtn) {
    themeBtn.addEventListener('click', function () {
      var root = document.documentElement;
      var next = root.getAttribute('data-theme') === 'light' ? 'dark' : 'light';
      root.setAttribute('data-theme', next);
      themeBtn.textContent = next === 'light' ? 'Dark Mode' : 'Light Mode';
    });
  }

  var printBtn = document.getElementById('print-btn');
  if (printBtn) {
    printBtn.addEventListener('click', function () { window.print(); });
  }
})();"#;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domain::HttpMethod;
    use crate::sequence::{AssertionResult, ExtractionResult};

    fn sample_report() -> RunReport {
        let mut headers = BTreeMap::new();
        headers.insert("content-type".to_string(), "application/json".to_string());
        RunReport {
            id: "run-1".to_string(),
            sequence_id: "seq-1".to_string(),
            sequence_name: "Auth & Profile Smoke".to_string(),
            status: "passed".to_string(),
            started_at: "2026-12-10T08:00:00Z".to_string(),
            finished_at: "2026-12-10T08:00:01Z".to_string(),
            duration_ms: 420.0,
            steps: vec![StepReport {
                step_id: "st-1".to_string(),
                request_id: "req-1".to_string(),
                request_name: "Login".to_string(),
                request_method: Some(HttpMethod::Post),
                request_url: Some("https://api.example.com/login".to_string()),
                status: "passed".to_string(),
                duration_ms: 420.0,
                started_at: Some("2026-12-10T08:00:00Z".to_string()),
                attempts: None,
                delayed_ms: None,
                iteration_index: None,
                response: Some(ResponseSummary {
                    status: Some(200),
                    headers,
                    body_preview: r#"{"ok":true,"token":"abc"}"#.to_string(),
                    body_data_url: None,
                    size_bytes: 25,
                    duration_ms: 420.0,
                    truncated: None,
                    error: None,
                }),
                assertions: vec![AssertionResult {
                    assertion_id: "a-1".to_string(),
                    passed: true,
                    actual: Some(serde_json::json!(200)),
                    expected: Some(serde_json::json!(200)),
                    message: Some("Status 200 expected 200".to_string()),
                }],
                extractions: vec![ExtractionResult {
                    extraction_id: "e-1".to_string(),
                    variable: "jwt".to_string(),
                    success: true,
                    value: Some(serde_json::json!("[REDACTED]")),
                    redacted: true,
                    message: None,
                }],
                error: None,
                history_error: None,
            }],
            error: None,
            persistence_error: None,
        }
    }

    #[test]
    fn exports_markdown_html_and_junit_matching_electron_format() {
        let rep = sample_report();
        assert_eq!(slugify(&rep.sequence_name), "auth-profile-smoke");

        let md = export_report_as_markdown(&rep);
        assert!(md.contains("# Perseid Run Report — Auth & Profile Smoke"));
        assert!(md.contains("## Summary"));
        assert!(md.contains("## Overview"));
        assert!(md.contains("<summary>Response Headers (1)</summary>"));
        assert!(md.contains("<summary>Response Body (JSON · 25 B)</summary>"));
        assert!(md.contains("••••••••"));

        let html = export_report_as_html(&rep);
        assert!(html.contains("<title>Perseid Report — Auth &amp; Profile Smoke</title>"));
        assert!(html.contains("class=\"donut-svg\""));
        assert!(html.contains("id=\"view-timeline\""));
        assert!(html.contains("tok-key"));

        let xml = export_report_as_junit_xml(&rep);
        assert!(xml.contains("<testsuite name=\"Auth &amp; Profile Smoke\" tests=\"1\" failures=\"0\""));
    }
}
