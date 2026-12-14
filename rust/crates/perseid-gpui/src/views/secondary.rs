use crate::app::{PerseidApp, Section};
use crate::theme::PerseidPalette;
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::checkbox::Checkbox;
use gpui_kit::component::input::Input;
use gpui_kit::component::{Sizable as _, h_flex, v_flex};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use perseid_core::domain::RequestBody;
use perseid_core::http_engine::pretty_format_body;
use perseid_core::storage::clear_history;

impl PerseidApp {
    /// Searchable History View with Replay & Clear.
    pub fn render_history_view(
        &self,
        p: PerseidPalette,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let term = self.history_filter_input.read(cx).value().trim().to_lowercase();
        let filtered: Vec<_> = self
            .history
            .iter()
            .filter(|e| {
                term.is_empty()
                    || e.request.url.to_lowercase().contains(&term)
                    || e.request.method.as_str().to_lowercase().contains(&term)
                    || e.request.name.to_lowercase().contains(&term)
            })
            .cloned()
            .collect();

        let selected = self
            .selected_history_id
            .as_deref()
            .and_then(|id| self.history.iter().find(|h| h.id == id))
            .cloned();

        h_flex()
            .size_full()
            .child(
                v_flex()
                    .w(px(320.0))
                    .h_full()
                    .flex_none()
                    .bg(p.paper_2)
                    .border_r_1()
                    .border_color(p.rule)
                    .child(
                        h_flex()
                            .h(px(40.0))
                            .px(px(12.0))
                            .items_center()
                            .justify_between()
                            .border_b_1()
                            .border_color(p.rule)
                            .child(
                                div()
                                    .text_size(px(13.0))
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(p.ink)
                                    .child(format!("History ({})", filtered.len())),
                            )
                            .when(!self.history.is_empty(), |el| {
                                el.child(
                                    Button::new("clear-hist")
                                        .small()
                                        .danger()
                                        .label("Clear")
                                        .on_click(cx.listener(|this, _, _, cx| {
                                            let _ = clear_history(&this.workspace_path);
                                            this.history.clear();
                                            this.selected_history_id = None;
                                            cx.notify();
                                        })),
                                )
                            }),
                    )
                    .child(
                        div()
                            .p(px(8.0))
                            .border_b_1()
                            .border_color(p.rule)
                            .child(Input::new(&self.history_filter_input).small().cleanable(true)),
                    )
                    .child(
                        div()
                            .id("history-list-scroll")
                            .flex_1()
                            .overflow_y_scroll()
                            .p(px(6.0))
                            .child(v_flex().gap(px(4.0)).children(filtered.into_iter().map(
                                |entry| {
                                    let hid = entry.id.clone();
                                    let sel = self.selected_history_id.as_deref()
                                        == Some(hid.as_str());
                                    h_flex()
                                        .id(SharedString::from(format!("hist-{hid}")))
                                        .px(px(8.0))
                                        .py(px(6.0))
                                        .gap(px(8.0))
                                        .rounded(px(4.0))
                                        .items_center()
                                        .cursor_pointer()
                                        .bg(if sel {
                                            p.accent_soft
                                        } else {
                                            gpui_kit::transparent_black()
                                        })
                                        .hover(|s| if sel { s } else { s.bg(p.paper_3) })
                                        .on_click(cx.listener(move |this, _, _, cx| {
                                            this.selected_history_id = Some(hid.clone());
                                            cx.notify();
                                        }))
                                        .child(
                                            div()
                                                .w(px(38.0))
                                                .flex_none()
                                                .text_size(px(10.5))
                                                .font_weight(FontWeight::BOLD)
                                                .text_color(p.method_color(entry.request.method))
                                                .child(entry.request.method.short_label()),
                                        )
                                        .child(
                                            div()
                                                .flex_1()
                                                .min_w_0()
                                                .text_size(px(12.0))
                                                .text_color(p.ink)
                                                .truncate()
                                                .child(entry.request.url.clone()),
                                        )
                                        .when_some(
                                            entry.response.as_ref().and_then(|r| r.status),
                                            |el, code| {
                                                let ok = (200..400).contains(&code);
                                                el.child(
                                                    div()
                                                        .text_size(px(11.0))
                                                        .font_weight(FontWeight::BOLD)
                                                        .text_color(if ok { p.ok } else { p.bad })
                                                        .child(code.to_string()),
                                                )
                                            },
                                        )
                                },
                            ))),
                    ),
            )
            .child(
                div()
                    .id("history-detail-scroll")
                    .flex_1()
                    .h_full()
                    .overflow_y_scroll()
                    .p(px(16.0))
                    .bg(p.paper)
                    .child(if let Some(entry) = selected {
                        let save_req = entry.request.clone();
                        let body = entry
                            .response
                            .as_ref()
                            .map(|r| pretty_format_body(&r.body_preview))
                            .unwrap_or_default();
                        v_flex()
                            .gap(px(10.0))
                            .child(
                                h_flex()
                                    .items_center()
                                    .justify_between()
                                    .gap(px(8.0))
                                    .child(
                                        h_flex()
                                            .gap(px(8.0))
                                            .items_center()
                                            .min_w_0()
                                            .child(
                                                div()
                                                    .font_weight(FontWeight::BOLD)
                                                    .text_color(
                                                        p.method_color(entry.request.method),
                                                    )
                                                    .child(entry.request.method.as_str()),
                                            )
                                            .child(
                                                div()
                                                    .text_size(px(13.0))
                                                    .text_color(p.ink)
                                                    .child(entry.request.url.clone()),
                                            ),
                                    )
                                    .child(
                                        Button::new("hist-save-to-col")
                                            .small()
                                            .secondary()
                                            .label("Save to Collection")
                                            .on_click(cx.listener(move |this, _, window, cx| {
                                                let cloned = save_req.clone_with_fresh_ids(false);
                                                let rid = cloned.id.clone();
                                                if this.workspace.collections.is_empty() {
                                                    this.create_new_collection(window, cx);
                                                }
                                                if let Some(col) =
                                                    this.workspace.collections.first_mut()
                                                {
                                                    col.requests.push(cloned);
                                                    this.dirty = true;
                                                    this.section = Section::Collections;
                                                    this.select_request(rid, window, cx);
                                                }
                                            })),
                                    ),
                            )
                            .child(
                                div()
                                    .text_size(px(11.5))
                                    .text_color(p.muted)
                                    .child(format!("Executed at {}", entry.started_at)),
                            )
                            .child(
                                div()
                                    .p(px(12.0))
                                    .rounded(px(4.0))
                                    .border_1()
                                    .border_color(p.rule)
                                    .bg(p.input_bg)
                                    .text_size(px(12.0))
                                    .text_color(p.ink_2)
                                    .child(if body.is_empty() {
                                        "(empty response body)".to_string()
                                    } else {
                                        body
                                    }),
                            )
                            .into_any_element()
                    } else {
                        div()
                            .text_color(p.muted)
                            .child("Send a request to record local history.")
                            .into_any_element()
                    }),
            )
    }

    /// Auto-generated Local API Documentation view from all collections & folders.
    pub fn render_docs_view(&self, p: PerseidPalette, cx: &mut Context<Self>) -> impl IntoElement {
        let flattened = self.workspace.flatten_requests();
        div()
            .id("docs-scroll")
            .size_full()
            .overflow_y_scroll()
            .p(px(20.0))
            .bg(p.paper)
            .child(
                v_flex()
                    .max_w(px(880.0))
                    .gap(px(16.0))
                    .child(
                        v_flex()
                            .gap(px(4.0))
                            .child(
                                div()
                                    .text_size(px(18.0))
                                    .font_weight(FontWeight::BOLD)
                                    .text_color(p.ink)
                                    .child("Local API Documentation"),
                            )
                            .child(
                                div()
                                    .text_size(px(12.5))
                                    .text_color(p.muted)
                                    .child(format!(
                                        "{} documented endpoint(s) across {} collection(s).",
                                        flattened.len(),
                                        self.workspace.collections.len()
                                    )),
                            ),
                    )
                    .children(flattened.into_iter().map(|(path, req)| {
                        let rid = req.id.clone();
                        let body_preview = match &req.body {
                            RequestBody::Raw { content, .. } if !content.trim().is_empty() => {
                                Some(content.clone())
                            }
                            _ => None,
                        };
                        v_flex()
                            .p(px(14.0))
                            .gap(px(8.0))
                            .rounded(px(6.0))
                            .border_1()
                            .border_color(p.rule)
                            .bg(p.paper_2)
                            .child(
                                h_flex()
                                    .items_center()
                                    .justify_between()
                                    .child(
                                        h_flex()
                                            .items_center()
                                            .gap(px(8.0))
                                            .child(
                                                div()
                                                    .px(px(7.0))
                                                    .py(px(2.0))
                                                    .rounded(px(4.0))
                                                    .bg(p.method_soft_bg(req.method))
                                                    .text_size(px(11.0))
                                                    .font_weight(FontWeight::BOLD)
                                                    .text_color(p.method_color(req.method))
                                                    .child(req.method.as_str()),
                                            )
                                            .child(
                                                div()
                                                    .text_size(px(14.0))
                                                    .font_weight(FontWeight::BOLD)
                                                    .text_color(p.ink)
                                                    .child(req.name),
                                            )
                                            .child(
                                                div()
                                                    .text_size(px(11.5))
                                                    .text_color(p.muted)
                                                    .child(path),
                                            ),
                                    )
                                    .child(
                                        Button::new(SharedString::from(format!("doc-open-{rid}")))
                                            .small()
                                            .secondary()
                                            .label("Open in Collections")
                                            .on_click(cx.listener(move |this, _, window, cx| {
                                                this.section = Section::Collections;
                                                this.select_request(rid.clone(), window, cx);
                                            })),
                                    ),
                            )
                            .child(
                                div()
                                    .px(px(8.0))
                                    .py(px(4.0))
                                    .rounded(px(4.0))
                                    .bg(p.input_bg)
                                    .text_size(px(12.0))
                                    .text_color(p.info)
                                    .child(req.url),
                            )
                            .when_some(
                                req.description.filter(|d| !d.trim().is_empty()),
                                |el, desc| {
                                    el.child(
                                        div()
                                            .text_size(px(12.5))
                                            .text_color(p.ink_2)
                                            .child(desc),
                                    )
                                },
                            )
                            .when_some(body_preview, |el, bp| {
                                el.child(
                                    div()
                                        .p(px(8.0))
                                        .rounded(px(4.0))
                                        .bg(p.input_bg)
                                        .border_1()
                                        .border_color(p.rule)
                                        .text_size(px(11.5))
                                        .text_color(p.ink_2)
                                        .child(bp),
                                )
                            })
                    })),
            )
    }

    /// Live Server-Sent Events (SSE) / Stream Inspector.
    pub fn render_streams_view(
        &self,
        p: PerseidPalette,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        v_flex()
            .size_full()
            .p(px(16.0))
            .gap(px(12.0))
            .bg(p.paper)
            .child(
                h_flex()
                    .items_center()
                    .justify_between()
                    .child(
                        div()
                            .text_size(px(16.0))
                            .font_weight(FontWeight::BOLD)
                            .text_color(p.ink)
                            .child("Streams — SSE / Live Event Inspector"),
                    )
                    .child(
                        div()
                            .px(px(8.0))
                            .py(px(3.0))
                            .rounded(px(999.0))
                            .bg(if self.stream_connected {
                                p.ok_soft
                            } else {
                                p.paper_2
                            })
                            .text_size(px(11.0))
                            .font_weight(FontWeight::BOLD)
                            .text_color(if self.stream_connected {
                                p.ok
                            } else {
                                p.muted
                            })
                            .child(if self.stream_connected {
                                "Connected"
                            } else {
                                "Disconnected"
                            }),
                    ),
            )
            .child(
                h_flex()
                    .gap(px(8.0))
                    .items_center()
                    .child(
                        div()
                            .flex_1()
                            .child(Input::new(&self.stream_url_input).small()),
                    )
                    .child(
                        Button::new("stream-connect")
                            .small()
                            .when(!self.stream_connected, |b| b.primary())
                            .when(self.stream_connected, |b| b.danger())
                            .label(if self.stream_connected {
                                "Disconnect"
                            } else {
                                "Connect SSE"
                            })
                            .on_click(cx.listener(|this, _, window, cx| {
                                this.toggle_sse_stream(window, cx);
                            })),
                    )
                    .child(
                        Button::new("stream-clear")
                            .small()
                            .secondary()
                            .label("Clear log")
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.stream_events.clear();
                                cx.notify();
                            })),
                    ),
            )
            .child(
                div()
                    .id("stream-events-scroll")
                    .flex_1()
                    .min_h_0()
                    .overflow_y_scroll()
                    .rounded(px(4.0))
                    .border_1()
                    .border_color(p.rule)
                    .bg(p.input_bg)
                    .p(px(10.0))
                    .child(if self.stream_events.is_empty() {
                        div()
                            .text_size(px(12.5))
                            .text_color(p.muted)
                            .child("Enter an SSE endpoint URL and click Connect SSE to stream live events.")
                            .into_any_element()
                    } else {
                        v_flex()
                            .gap(px(4.0))
                            .children(self.stream_events.iter().map(|ev| {
                                let tag_color = match ev.event_type.as_str() {
                                    "error" => p.bad,
                                    "connected" => p.ok,
                                    "closed" => p.warn,
                                    _ => p.info,
                                };
                                h_flex()
                                    .gap(px(10.0))
                                    .py(px(3.0))
                                    .border_b_1()
                                    .border_color(p.rule)
                                    .text_size(px(12.0))
                                    .child(
                                        div()
                                            .w(px(64.0))
                                            .flex_none()
                                            .text_color(p.muted)
                                            .child(ev.timestamp.clone()),
                                    )
                                    .child(
                                        div()
                                            .w(px(84.0))
                                            .flex_none()
                                            .font_weight(FontWeight::BOLD)
                                            .text_color(tag_color)
                                            .child(ev.event_type.clone()),
                                    )
                                    .child(
                                        div()
                                            .flex_1()
                                            .text_color(p.ink)
                                            .child(ev.data.clone()),
                                    )
                            }))
                            .into_any_element()
                    }),
            )
    }

    /// Workspace Settings View.
    pub fn render_settings_view(
        &self,
        p: PerseidPalette,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let insecure_tls = self.workspace.settings.allow_insecure_tls.unwrap_or(false);
        let auto_save = self.workspace.settings.auto_save.unwrap_or(false);

        div()
            .id("settings-scroll")
            .size_full()
            .overflow_y_scroll()
            .p(px(20.0))
            .bg(p.paper)
            .child(
                v_flex()
                    .max_w(px(640.0))
                    .gap(px(16.0))
                    .child(
                        div()
                            .text_size(px(18.0))
                            .font_weight(FontWeight::BOLD)
                            .text_color(p.ink)
                            .child("Workspace Settings"),
                    )
                    .child(
                        v_flex()
                            .p(px(14.0))
                            .gap(px(12.0))
                            .rounded(px(6.0))
                            .border_1()
                            .border_color(p.rule)
                            .bg(p.paper_2)
                            .child(
                                h_flex()
                                    .items_center()
                                    .justify_between()
                                    .child(
                                        v_flex()
                                            .child(
                                                div()
                                                    .text_size(px(12.5))
                                                    .font_weight(FontWeight::SEMIBOLD)
                                                    .text_color(p.ink)
                                                    .child("Workspace Storage Path (Schema v1)"),
                                            )
                                            .child(
                                                div()
                                                    .text_size(px(11.5))
                                                    .text_color(p.info)
                                                    .child(
                                                        self.workspace_path
                                                            .to_string_lossy()
                                                            .to_string(),
                                                    ),
                                            ),
                                    )
                                    .child(
                                        Button::new("reload-ws")
                                            .small()
                                            .secondary()
                                            .label("Reload from disk")
                                            .on_click(cx.listener(|this, _, window, cx| {
                                                this.reload_workspace_from_disk(window, cx);
                                            })),
                                    ),
                            ),
                    )
                    .child(
                        v_flex()
                            .p(px(14.0))
                            .gap(px(12.0))
                            .rounded(px(6.0))
                            .border_1()
                            .border_color(p.rule)
                            .bg(p.paper_2)
                            .child(
                                v_flex()
                                    .gap(px(4.0))
                                    .child(
                                        div()
                                            .text_size(px(12.0))
                                            .font_weight(FontWeight::SEMIBOLD)
                                            .text_color(p.ink_2)
                                            .child("Default Request Timeout (ms)"),
                                    )
                                    .child(Input::new(&self.settings_timeout_input).small()),
                            )
                            .child(
                                v_flex()
                                    .gap(px(4.0))
                                    .child(
                                        div()
                                            .text_size(px(12.0))
                                            .font_weight(FontWeight::SEMIBOLD)
                                            .text_color(p.ink_2)
                                            .child("History Retention Limit"),
                                    )
                                    .child(Input::new(&self.settings_history_input).small()),
                            )
                            .child(
                                v_flex()
                                    .gap(px(4.0))
                                    .child(
                                        div()
                                            .text_size(px(12.0))
                                            .font_weight(FontWeight::SEMIBOLD)
                                            .text_color(p.ink_2)
                                            .child("Sequence Report Retention Limit"),
                                    )
                                    .child(Input::new(&self.settings_retention_input).small()),
                            )
                            .child(
                                v_flex()
                                    .gap(px(4.0))
                                    .child(
                                        div()
                                            .text_size(px(12.0))
                                            .font_weight(FontWeight::SEMIBOLD)
                                            .text_color(p.ink_2)
                                            .child("HTTP/HTTPS Proxy URL"),
                                    )
                                    .child(Input::new(&self.settings_proxy_input).small()),
                            )
                            .child(
                                Checkbox::new("set-insecure-tls")
                                    .label("Allow insecure / self-signed TLS certificates")
                                    .checked(insecure_tls)
                                    .on_change(cx.listener(|this, checked, _, cx| {
                                        this.workspace.settings.allow_insecure_tls = Some(*checked);
                                        this.dirty = true;
                                        cx.notify();
                                    })),
                            )
                            .child(
                                Checkbox::new("set-autosave")
                                    .label("Mark auto-save preference in workspace settings")
                                    .checked(auto_save)
                                    .on_change(cx.listener(|this, checked, _, cx| {
                                        this.workspace.settings.auto_save = Some(*checked);
                                        this.dirty = true;
                                        cx.notify();
                                    })),
                            ),
                    ),
            )
    }
}
