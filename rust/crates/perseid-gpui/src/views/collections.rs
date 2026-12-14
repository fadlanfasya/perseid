use crate::app::{KvKind, PerseidApp, RequestTab, ResponseTab, ScriptEditorTab};
use crate::theme::PerseidPalette;
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::checkbox::Checkbox;
use gpui_kit::component::input::{Editor, Input};
use gpui_kit::component::resizable::{h_resizable, resizable_panel, v_resizable};
use gpui_kit::component::{Icon, IconName, Sizable as _, h_flex, v_flex};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use perseid_core::domain::{
    ApiKeyPlacement, AuthConfig, Collection, CollectionFolder, EnvironmentVariable, HttpMethod,
    KeyValue, RawFormat, RequestBody, RequestDefinition,
};
use perseid_core::http_engine::{RuntimeContext, format_bytes, pretty_format_body};
use perseid_core::import::import_content;
use perseid_core::script_runner::{
    POST_RESPONSE_SNIPPETS, PRE_REQUEST_SNIPPETS, ScriptPhase, ScriptPhaseResult,
};
use perseid_core::sequence::{DiffKind, compute_line_diff, extract_json_paths};
use perseid_core::snippets::{SnippetLanguage, generate_snippet};
use perseid_core::variables::{extract_variable_tokens, resolve_dynamic_variable};

impl PerseidApp {
    pub fn render_collections_workbench(
        &self,
        p: PerseidPalette,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let selected_req = self
            .selected_request_id
            .as_deref()
            .and_then(|id| self.workspace.find_request(id))
            .cloned();

        h_flex()
            .size_full()
            .child(self.render_collections_sidebar(p, cx))
            .child(
                v_flex()
                    .flex_1()
                    .min_w_0()
                    .h_full()
                    .bg(p.paper)
                    .child(self.render_open_tabs_strip(p, cx))
                    .child(if self.import_open {
                        self.render_import_panel(p, cx).into_any_element()
                    } else if let Some(req) = selected_req {
                        self.render_request_editor(req, p, cx).into_any_element()
                    } else {
                        v_flex()
                            .flex_1()
                            .items_center()
                            .justify_center()
                            .gap(px(10.0))
                            .child(
                                div()
                                    .text_size(px(16.0))
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(p.ink)
                                    .child("No request selected"),
                            )
                            .child(
                                div()
                                    .text_size(px(13.0))
                                    .text_color(p.muted)
                                    .child("Select a request from Collections, create a new one, or import a spec."),
                            )
                            .child(
                                h_flex()
                                    .gap(px(8.0))
                                    .child(
                                        Button::new("empty-new-req")
                                            .primary()
                                            .label("+ New request")
                                            .on_click(cx.listener(|this, _, window, cx| {
                                                this.create_new_request_in_collection(
                                                    0, window, cx,
                                                );
                                            })),
                                    )
                                    .child(
                                        Button::new("empty-import")
                                            .secondary()
                                            .label("Import collection")
                                            .on_click(cx.listener(|this, _, _, cx| {
                                                this.import_open = true;
                                                cx.notify();
                                            })),
                                    ),
                            )
                            .into_any_element()
                    }),
            )
    }

    /// Polished 268px Collections Sidebar — crisp header actions, clean truncation, zero overflow.
    fn render_collections_sidebar(
        &self,
        p: PerseidPalette,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let filter_term = self.filter_input.read(cx).value().trim().to_lowercase();
        let all_collapsed = !self.workspace.collections.is_empty()
            && self
                .workspace
                .collections
                .iter()
                .all(|c| self.collapsed_ids.contains(&c.id));

        v_flex()
            .w(px(268.0))
            .h_full()
            .flex_none()
            .overflow_hidden()
            .bg(p.paper_2)
            .border_r_1()
            .border_color(p.rule)
            .child(
                // Clean header toolbar with generous spacing
                h_flex()
                    .h(px(46.0))
                    .px(px(10.0))
                    .gap(px(8.0))
                    .items_center()
                    .justify_between()
                    .border_b_1()
                    .border_color(p.rule)
                    .child(
                        div()
                            .text_size(px(13.0))
                            .font_weight(FontWeight::BOLD)
                            .text_color(p.ink)
                            .child("Collections"),
                    )
                    .child(
                        h_flex()
                            .gap(px(6.0))
                            .items_center()
                            .child(
                                div()
                                    .id("collapse-all-cols")
                                    .size(px(28.0))
                                    .rounded(px(5.0))
                                    .flex()
                                    .items_center()
                                    .justify_center()
                                    .bg(p.paper_3)
                                    .border_1()
                                    .border_color(p.rule_2)
                                    .cursor_pointer()
                                    .hover(|s| s.border_color(p.accent).bg(p.accent_soft))
                                    .on_click(cx.listener(move |this, _, _, cx| {
                                        if all_collapsed {
                                            this.collapsed_ids.clear();
                                        } else {
                                            for col in &this.workspace.collections {
                                                this.collapsed_ids.insert(col.id.clone());
                                            }
                                        }
                                        cx.notify();
                                    }))
                                    .child(
                                        Icon::new(if all_collapsed {
                                            IconName::ChevronDown
                                        } else {
                                            IconName::ChevronUp
                                        })
                                        .size(px(14.0))
                                        .text_color(p.ink),
                                    ),
                            )
                            .child(
                                Button::new("open-import")
                                    .small()
                                    .secondary()
                                    .label("Import")
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.import_open = !this.import_open;
                                        cx.notify();
                                    })),
                            )
                            .child(
                                Button::new("add-col")
                                    .small()
                                    .secondary()
                                    .label("+ Col")
                                    .on_click(cx.listener(|this, _, window, cx| {
                                        this.create_new_collection(window, cx);
                                    })),
                            ),
                    ),
            )
            .child(
                // Filter box
                div()
                    .px(px(8.0))
                    .py(px(6.0))
                    .border_b_1()
                    .border_color(p.rule)
                    .child(Input::new(&self.filter_input).small().cleanable(true)),
            )
            .child(
                // Scrollable tree with clean spacing
                div()
                    .id("collections-tree-scroll")
                    .flex_1()
                    .min_h_0()
                    .overflow_y_scroll()
                    .px(px(6.0))
                    .py(px(6.0))
                    .child(v_flex().gap(px(4.0)).w_full().children(
                        self.workspace.collections.iter().enumerate().map(|(col_idx, col)| {
                            self.render_collection_node(col_idx, col, &filter_term, p, cx)
                        }),
                    )),
            )
    }

    fn render_collection_node(
        &self,
        col_idx: usize,
        col: &Collection,
        filter_term: &str,
        p: PerseidPalette,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let col_id = col.id.clone();
        let collapsed = self.collapsed_ids.contains(&col_id);
        let req_count = count_collection_requests(col);

        let mut body_items: Vec<AnyElement> = Vec::new();
        if !collapsed || !filter_term.is_empty() {
            for folder in &col.folders {
                body_items.push(self.render_folder_node(folder, 1, filter_term, p, cx));
            }
            for req in &col.requests {
                if request_matches(req, filter_term) {
                    body_items.push(self.render_request_tree_row(req, 1, p, cx));
                }
            }
        }

        v_flex()
            .w_full()
            .gap(px(1.0))
            .child(
                h_flex()
                    .id(SharedString::from(format!("col-hdr-{col_id}")))
                    .h(px(28.0))
                    .w_full()
                    .px(px(6.0))
                    .gap(px(4.0))
                    .rounded(px(4.0))
                    .items_center()
                    .justify_between()
                    .cursor_pointer()
                    .hover(|s| s.bg(p.paper_3))
                    .on_click(cx.listener({
                        let id = col_id.clone();
                        move |this, _, _, cx| {
                            if !this.collapsed_ids.remove(&id) {
                                this.collapsed_ids.insert(id.clone());
                            }
                            cx.notify();
                        }
                    }))
                    .child(
                        h_flex()
                            .flex_1()
                            .min_w_0()
                            .items_center()
                            .gap(px(5.0))
                            .child(
                                Icon::new(if collapsed {
                                    IconName::ChevronRight
                                } else {
                                    IconName::ChevronDown
                                })
                                .size(px(11.0))
                                .text_color(p.muted),
                            )
                            .child(
                                Icon::new(if collapsed {
                                    IconName::FolderClosed
                                } else {
                                    IconName::FolderOpen
                                })
                                .size(px(13.0))
                                .text_color(p.accent),
                            )
                            .child(
                                div()
                                    .flex_1()
                                    .min_w_0()
                                    .text_size(px(12.0))
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(p.ink)
                                    .truncate()
                                    .child(col.name.clone()),
                            ),
                    )
                    .child(
                        h_flex()
                            .flex_none()
                            .items_center()
                            .gap(px(4.0))
                            .child(
                                div()
                                    .text_size(px(10.5))
                                    .text_color(p.muted)
                                    .child(req_count.to_string()),
                            )
                            .child(
                                div()
                                    .id(SharedString::from(format!("col-add-req-{col_id}")))
                                    .size(px(18.0))
                                    .rounded(px(3.0))
                                    .flex()
                                    .items_center()
                                    .justify_center()
                                    .text_size(px(12.0))
                                    .text_color(p.muted)
                                    .hover(|s| s.bg(p.accent_soft).text_color(p.accent))
                                    .on_click(cx.listener(move |this, _, window, cx| {
                                        cx.stop_propagation();
                                        this.create_new_request_in_collection(col_idx, window, cx);
                                    }))
                                    .child("+"),
                            ),
                    ),
            )
            .children(body_items)
            .into_any_element()
    }

    fn render_folder_node(
        &self,
        folder: &CollectionFolder,
        depth: usize,
        filter_term: &str,
        p: PerseidPalette,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let folder_id = folder.id.clone();
        let collapsed = self.collapsed_ids.contains(&folder_id);
        let indent = px((depth as f32) * 12.0 + 6.0);

        let mut children_els = Vec::new();
        if !collapsed || !filter_term.is_empty() {
            for sub in &folder.folders {
                children_els.push(self.render_folder_node(sub, depth + 1, filter_term, p, cx));
            }
            for req in &folder.requests {
                if request_matches(req, filter_term) {
                    children_els.push(self.render_request_tree_row(req, depth + 1, p, cx));
                }
            }
        }

        v_flex()
            .w_full()
            .gap(px(1.0))
            .child(
                h_flex()
                    .id(SharedString::from(format!("fld-{folder_id}")))
                    .h(px(26.0))
                    .w_full()
                    .pl(indent)
                    .pr(px(6.0))
                    .rounded(px(4.0))
                    .items_center()
                    .gap(px(5.0))
                    .cursor_pointer()
                    .hover(|s| s.bg(p.paper_3))
                    .on_click(cx.listener(move |this, _, _, cx| {
                        if !this.collapsed_ids.remove(&folder_id) {
                            this.collapsed_ids.insert(folder_id.clone());
                        }
                        cx.notify();
                    }))
                    .child(
                        Icon::new(if collapsed {
                            IconName::ChevronRight
                        } else {
                            IconName::ChevronDown
                        })
                        .size(px(10.0))
                        .text_color(p.muted),
                    )
                    .child(
                        Icon::new(IconName::Folder)
                            .size(px(12.0))
                            .text_color(p.muted),
                    )
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .text_size(px(12.0))
                            .font_weight(FontWeight::MEDIUM)
                            .text_color(p.ink_2)
                            .truncate()
                            .child(folder.name.clone()),
                    ),
            )
            .children(children_els)
            .into_any_element()
    }

    fn render_request_tree_row(
        &self,
        req: &RequestDefinition,
        depth: usize,
        p: PerseidPalette,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let req_id = req.id.clone();
        let selected = self.selected_request_id.as_deref() == Some(req_id.as_str());
        let is_dirty = self.dirty_request_ids.contains(&req_id);
        let indent = px((depth as f32) * 10.0 + 12.0);

        h_flex()
            .id(SharedString::from(format!("req-row-{req_id}")))
            .relative()
            .h(px(27.0))
            .w_full()
            .pl(indent)
            .pr(px(8.0))
            .rounded(px(4.0))
            .items_center()
            .gap(px(6.0))
            .overflow_hidden()
            .cursor_pointer()
            .bg(if selected {
                p.accent_soft
            } else {
                gpui_kit::transparent_black()
            })
            .hover(|s| {
                if selected {
                    s.bg(p.accent_soft)
                } else {
                    s.bg(p.paper_3)
                }
            })
            .on_click(cx.listener(move |this, _, window, cx| {
                this.select_request(req_id.clone(), window, cx);
            }))
            .when(selected, |el| {
                el.child(
                    div()
                        .absolute()
                        .left_0()
                        .top(px(5.0))
                        .bottom(px(5.0))
                        .w(px(2.0))
                        .rounded(px(999.0))
                        .bg(p.accent),
                )
            })
            .child(
                div()
                    .w(px(38.0))
                    .flex_none()
                    .text_size(px(10.0))
                    .font_weight(FontWeight::BOLD)
                    .text_color(p.method_color(req.method))
                    .whitespace_nowrap()
                    .child(req.method.short_label()),
            )
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .text_size(px(12.0))
                    .text_color(if selected { p.ink } else { p.ink_2 })
                    .truncate()
                    .child(req.name.clone()),
            )
            .when(is_dirty, |el| {
                el.child(div().flex_none().size(px(5.5)).rounded(px(999.0)).bg(p.warn))
            })
            .into_any_element()
    }

    fn render_open_tabs_strip(&self, p: PerseidPalette, cx: &mut Context<Self>) -> impl IntoElement {
        h_flex()
            .h(px(34.0))
            .w_full()
            .flex_none()
            .items_stretch()
            .bg(p.paper_2)
            .border_b_1()
            .border_color(p.rule)
            .overflow_x_hidden()
            .children(self.open_request_ids.iter().filter_map(|id| {
                let req = self.workspace.find_request(id)?;
                let active = !self.import_open && self.selected_request_id.as_deref() == Some(id.as_str());
                let is_dirty = self.dirty_request_ids.contains(id);
                let select_id = id.clone();
                let close_id = id.clone();
                Some(
                    h_flex()
                        .id(SharedString::from(format!("req-tab-{id}")))
                        .relative()
                        .h_full()
                        .px(px(10.0))
                        .gap(px(6.0))
                        .items_center()
                        .border_r_1()
                        .border_color(p.rule)
                        .bg(if active { p.paper } else { p.paper_2 })
                        .cursor_pointer()
                        .hover(|s| if active { s } else { s.bg(p.paper_3) })
                        .on_click(cx.listener(move |this, _, window, cx| {
                            this.select_request(select_id.clone(), window, cx);
                        }))
                        .when(active, |el| {
                            el.child(
                                div()
                                    .absolute()
                                    .top_0()
                                    .left_0()
                                    .right_0()
                                    .h(px(2.0))
                                    .bg(p.accent),
                            )
                        })
                        .child(
                            div()
                                .text_size(px(10.0))
                                .font_weight(FontWeight::BOLD)
                                .text_color(p.method_color(req.method))
                                .child(req.method.short_label()),
                        )
                        .child(
                            div()
                                .max_w(px(150.0))
                                .text_size(px(12.0))
                                .font_weight(if active {
                                    FontWeight::SEMIBOLD
                                } else {
                                    FontWeight::NORMAL
                                })
                                .text_color(if active { p.ink } else { p.muted })
                                .truncate()
                                .child(req.name.clone()),
                        )
                        .when(is_dirty, |el| {
                            el.child(div().size(px(5.5)).rounded(px(999.0)).bg(p.warn))
                        })
                        .child(
                            div()
                                .id(SharedString::from(format!("req-tab-close-{id}")))
                                .size(px(16.0))
                                .rounded(px(3.0))
                                .flex()
                                .items_center()
                                .justify_center()
                                .text_size(px(12.0))
                                .text_color(p.muted)
                                .hover(|s| s.bg(p.paper_3).text_color(p.ink))
                                .on_click(cx.listener(move |this, _, window, cx| {
                                    cx.stop_propagation();
                                    this.close_request_tab(&close_id, window, cx);
                                }))
                                .child("×"),
                        ),
                )
            }))
    }

    fn render_import_panel(&self, p: PerseidPalette, cx: &mut Context<Self>) -> impl IntoElement {
        let raw = self.import_editor.read(cx).value().to_string();
        let name_ov = self.import_name_input.read(cx).value().to_string();
        let preview = if raw.trim().is_empty() {
            None
        } else {
            Some(import_content(&raw, Some(name_ov.as_str())))
        };

        div()
            .id("import-panel-scroll")
            .flex_1()
            .overflow_y_scroll()
            .p(px(16.0))
            .child(
                v_flex()
                    .max_w(px(760.0))
                    .gap(px(12.0))
                    .child(
                        h_flex()
                            .items_center()
                            .justify_between()
                            .child(
                                div()
                                    .text_size(px(16.0))
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(p.ink)
                                    .child("Import Collection (Postman, OpenAPI 3.x, Perseid JSON, or cURL)"),
                            )
                            .child(
                                Button::new("close-import")
                                    .small()
                                    .secondary()
                                    .label("Cancel")
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.import_open = false;
                                        cx.notify();
                                    })),
                            ),
                    )
                    .child(
                        div()
                            .w(px(340.0))
                            .child(Input::new(&self.import_name_input).small()),
                    )
                    .child(
                        div()
                            .h(px(260.0))
                            .w_full()
                            .rounded(px(4.0))
                            .border_1()
                            .border_color(p.rule)
                            .bg(p.input_bg)
                            .child(Editor::new(&self.import_editor).h(px(258.0)).bordered(false)),
                    )
                    .when_some(preview, |el, res| match res {
                        Ok(ok) => el.child(
                            h_flex()
                                .p(px(10.0))
                                .rounded(px(4.0))
                                .border_1()
                                .border_color(p.ok)
                                .bg(p.ok_soft)
                                .items_center()
                                .justify_between()
                                .child(
                                    div()
                                        .text_size(px(12.5))
                                        .font_weight(FontWeight::SEMIBOLD)
                                        .text_color(p.ok)
                                        .child(format!(
                                            "Ready: {} — {} folder(s), {} request(s)",
                                            ok.format.label(),
                                            ok.folder_count,
                                            ok.request_count
                                        )),
                                ),
                        ),
                        Err(err) => el.child(
                            div()
                                .p(px(10.0))
                                .rounded(px(4.0))
                                .border_1()
                                .border_color(p.bad)
                                .bg(p.bad_soft)
                                .text_size(px(12.0))
                                .text_color(p.bad)
                                .child(err),
                        ),
                    })
                    .child(
                        h_flex()
                            .gap(px(8.0))
                            .child(
                                Button::new("commit-import-btn")
                                    .primary()
                                    .label("Import into workspace")
                                    .on_click(cx.listener(|this, _, window, cx| {
                                        this.commit_import(window, cx);
                                    })),
                            ),
                    ),
            )
    }

    fn render_request_editor(
        &self,
        req: RequestDefinition,
        p: PerseidPalette,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let request_pane = self.render_request_pane(&req, p, cx).into_any_element();
        let response_pane = self.render_response_pane(&req.id, p, cx).into_any_element();

        let split_body: AnyElement = if self.split_layout {
            h_resizable("perseid-workbench-h")
                .child(resizable_panel().child(request_pane))
                .child(resizable_panel().child(response_pane))
                .into_any_element()
        } else {
            v_resizable("perseid-workbench-v")
                .child(resizable_panel().child(request_pane))
                .child(resizable_panel().child(response_pane))
                .into_any_element()
        };

        // Collect unique {{variables}} referenced across URL, params, headers, and raw body
        let mut combined_text = req.url.clone();
        for kv in req.query.iter().chain(req.headers.iter()) {
            if kv.enabled {
                combined_text.push(' ');
                combined_text.push_str(&kv.value);
            }
        }
        if let RequestBody::Raw { content, .. } = &req.body {
            combined_text.push(' ');
            combined_text.push_str(content);
        }
        let detected_vars = extract_variable_tokens(&combined_text);

        v_flex()
            .flex_1()
            .min_h_0()
            .w_full()
            .child(
                // Meta bar
                h_flex()
                    .h(px(40.0))
                    .px(px(12.0))
                    .gap(px(8.0))
                    .items_center()
                    .justify_between()
                    .border_b_1()
                    .border_color(p.rule)
                    .child(
                        h_flex()
                            .flex_1()
                            .min_w_0()
                            .gap(px(8.0))
                            .items_center()
                            .child(
                                div()
                                    .w(px(230.0))
                                    .child(Input::new(&self.request_name_input).small()),
                            )
                            .child(
                                div()
                                    .flex_1()
                                    .min_w(px(120.0))
                                    .child(Input::new(&self.request_desc_input).small()),
                            ),
                    )
                    .child(
                        h_flex()
                            .gap(px(8.0))
                            .flex_none()
                            .child(
                                Button::new("toggle-split")
                                    .small()
                                    .secondary()
                                    .label(if self.split_layout {
                                        "Stack view"
                                    } else {
                                        "Split view"
                                    })
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.split_layout = !this.split_layout;
                                        cx.notify();
                                    })),
                            )
                            .child(
                                Button::new("dup-req")
                                    .small()
                                    .secondary()
                                    .label("Duplicate")
                                    .on_click(cx.listener(|this, _, window, cx| {
                                        this.duplicate_selected_request(window, cx);
                                    })),
                            )
                            .child(
                                Button::new("del-req")
                                    .small()
                                    .danger()
                                    .label("Delete")
                                    .on_click(cx.listener(|this, _, window, cx| {
                                        this.delete_selected_request(window, cx);
                                    })),
                            ),
                    ),
            )
            .child(
                // Unified 36px HTTP Command Bar + Interactive {{variable}} Pills & Popover
                v_flex()
                    .px(px(12.0))
                    .py(px(8.0))
                    .gap(px(6.0))
                    .border_b_1()
                    .border_color(p.rule)
                    .bg(p.paper)
                    .child(
                        h_flex()
                            .h(px(36.0))
                            .w_full()
                            .items_center()
                            .rounded(px(4.0))
                            .border_1()
                            .border_color(p.rule_2)
                            .bg(p.input_bg)
                            .child(
                                div()
                                    .id("method-select-trigger")
                                    .h_full()
                                    .w(px(94.0))
                                    .px(px(10.0))
                                    .flex()
                                    .items_center()
                                    .justify_between()
                                    .border_r_1()
                                    .border_color(p.rule)
                                    .bg(p.paper_2)
                                    .cursor_pointer()
                                    .hover(|s| s.bg(p.paper_3))
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.method_menu_open = !this.method_menu_open;
                                        cx.notify();
                                    }))
                                    .child(
                                        div()
                                            .text_size(px(12.5))
                                            .font_weight(FontWeight::BOLD)
                                            .text_color(p.method_color(req.method))
                                            .child(req.method.as_str()),
                                    )
                                    .child(
                                        Icon::new(IconName::ChevronDown)
                                            .size(px(14.0))
                                            .text_color(p.ink),
                                    ),
                            )
                            .child(
                                div()
                                    .flex_1()
                                    .min_w_0()
                                    .px(px(4.0))
                                    .child(Input::new(&self.url_input).small().appearance(false)),
                            )
                            .child(
                                h_flex()
                                    .h_full()
                                    .w(px(88.0))
                                    .px(px(6.0))
                                    .items_center()
                                    .gap(px(2.0))
                                    .border_l_1()
                                    .border_color(p.rule)
                                    .child(
                                        div().flex_1().child(
                                            Input::new(&self.timeout_input)
                                                .small()
                                                .appearance(false),
                                        ),
                                    )
                                    .child(div().text_size(px(11.0)).text_color(p.muted).child("ms")),
                            )
                            .child(
                                div().p(px(2.0)).child(
                                    Button::new("send-http")
                                        .small()
                                        .when(!self.sending, |b| b.primary())
                                        .when(self.sending, |b| b.danger())
                                        .label(if self.sending { "Sending…" } else { "Send" })
                                        .on_click(cx.listener(|this, _, window, cx| {
                                            this.send_active_request(window, cx);
                                        })),
                                ),
                            ),
                    )
                    .when(self.method_menu_open, |el| {
                        el.child(
                            h_flex()
                                .gap(px(6.0))
                                .p(px(6.0))
                                .rounded(px(4.0))
                                .bg(p.paper_2)
                                .border_1()
                                .border_color(p.rule)
                                .children(HttpMethod::ALL.iter().map(|&method| {
                                    let selected = req.method == method;
                                    div()
                                        .id(SharedString::from(format!(
                                            "method-opt-{}",
                                            method.as_str()
                                        )))
                                        .px(px(10.0))
                                        .py(px(4.0))
                                        .rounded(px(4.0))
                                        .border_1()
                                        .border_color(if selected {
                                            p.method_color(method)
                                        } else {
                                            p.rule
                                        })
                                        .bg(if selected {
                                            p.method_soft_bg(method)
                                        } else {
                                            p.paper
                                        })
                                        .text_size(px(12.0))
                                        .font_weight(FontWeight::BOLD)
                                        .text_color(p.method_color(method))
                                        .cursor_pointer()
                                        .on_click(cx.listener(move |this, _, _, cx| {
                                            this.method_menu_open = false;
                                            this.mutate_selected_request(cx, |r| {
                                                r.method = method;
                                            });
                                        }))
                                        .child(method.as_str())
                                })),
                        )
                    })
                    .when(!detected_vars.is_empty(), |el| {
                        el.child(self.render_variable_strip(&detected_vars, p, cx))
                    }),
            )
            .child(div().flex_1().min_h_0().w_full().child(split_body))
    }

    /// Interactive `{{variable}}` pill strip right under the HTTP Command Bar.
    fn render_variable_strip(
        &self,
        vars: &[String],
        p: PerseidPalette,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let active_env = self.workspace.active_environment();
        h_flex()
            .flex_wrap()
            .items_center()
            .gap(px(6.0))
            .child(
                div()
                    .text_size(px(11.0))
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(p.muted)
                    .child("Variables:"),
            )
            .children(vars.iter().map(|var_name| {
                let is_dynamic = resolve_dynamic_variable(var_name).is_some();
                let env_match = active_env.and_then(|e| {
                    e.variables
                        .iter()
                        .find(|v| v.enabled && v.key.trim() == var_name.as_str())
                });
                let resolved = env_match.is_some() || is_dynamic;
                let active_open = self.active_var_popover.as_deref() == Some(var_name.as_str());
                let (border_c, bg_c, fg_c) = if is_dynamic {
                    (p.info, p.info_soft, p.info)
                } else if resolved {
                    (p.accent, p.accent_soft, p.accent)
                } else {
                    (p.bad, p.bad_soft, p.bad)
                };
                let preview = if is_dynamic {
                    "dynamic".to_string()
                } else if let Some(v) = env_match {
                    if v.secret {
                        "••••••".to_string()
                    } else if v.value.chars().count() > 24 {
                        let prefix: String = v.value.chars().take(24).collect();
                        format!("{prefix}…")
                    } else {
                        v.value.clone()
                    }
                } else {
                    "unresolved".to_string()
                };
                let hover_name = var_name.clone();
                let clicked_name = var_name.clone();
                h_flex()
                    .id(SharedString::from(format!("var-pill-{var_name}")))
                    .px(px(7.0))
                    .py(px(2.0))
                    .gap(px(5.0))
                    .items_center()
                    .rounded(px(4.0))
                    .border_1()
                    .border_color(if active_open { p.ink } else { border_c })
                    .bg(bg_c)
                    .cursor_pointer()
                    .on_hover(cx.listener(move |this, hovered, window, cx| {
                        if *hovered {
                            this.open_variable_popover(hover_name.clone(), false, window, cx);
                        }
                    }))
                    .on_click(cx.listener(move |this, _, window, cx| {
                        this.open_variable_popover(clicked_name.clone(), true, window, cx);
                    }))
                    .child(
                        div()
                            .text_size(px(11.0))
                            .font_weight(FontWeight::BOLD)
                            .text_color(fg_c)
                            .child(format!("{{{{{var_name}}}}}")),
                    )
                    .child(
                        div()
                            .text_size(px(10.5))
                            .text_color(p.ink_2)
                            .child(format!("= {preview}")),
                    )
            }))
    }

    /// Floating Variable Popover modal anchored over the workbench — triggered on HOVER or CLICK
    /// of any `{{variable}}` pill, matching `src/renderer/src/VariablePopover.tsx`.
    pub fn render_floating_variable_modal(
        &self,
        var_name: &str,
        p: PerseidPalette,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let dynamic_sample = resolve_dynamic_variable(var_name);
        let active_env = self.workspace.active_environment();
        let env_name = active_env
            .map(|e| e.name.clone())
            .unwrap_or_else(|| "Default (will be created)".to_string());
        let env_match = active_env.and_then(|e| {
            e.variables
                .iter()
                .find(|v| v.key.trim() == var_name)
        });

        let (status_label, status_fg, status_bg) = if dynamic_sample.is_some() {
            ("Dynamic", p.info, p.info_soft)
        } else if let Some(v) = env_match {
            if !v.enabled {
                ("Disabled", p.muted, p.paper_3)
            } else if v.secret {
                ("Secret", p.warn, p.warn_soft)
            } else {
                ("Resolved", p.ok, p.ok_soft)
            }
        } else {
            ("Unresolved", p.bad, p.bad_soft)
        };

        let is_unresolved = dynamic_sample.is_none() && env_match.is_none();
        let is_secret = env_match.is_some_and(|v| v.secret);
        let copyable_val = dynamic_sample.clone().or_else(|| {
            env_match
                .filter(|v| v.enabled && !v.secret && !v.value.is_empty())
                .map(|v| v.value.clone())
        });
        let save_key = var_name.to_string();

        let card = v_flex()
            .id("var-popover-card")
            .absolute()
            .top(px(198.0))
            .left(px(330.0))
            .w(px(360.0))
            .p(px(14.0))
            .gap(px(10.0))
            .rounded(px(6.0))
            .border_1()
            .border_color(p.rule_2)
            .bg(p.paper_2)
            .shadow_lg()
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
            .on_hover(cx.listener(|this, hovered: &bool, _, cx| {
                if !*hovered && !this.var_popover_pinned {
                    this.active_var_popover = None;
                    cx.notify();
                }
            }))
            .child(
                // Header: {{key}} + status badge + close
                h_flex()
                    .items_center()
                    .justify_between()
                    .gap(px(8.0))
                    .child(
                        h_flex()
                            .items_center()
                            .gap(px(8.0))
                            .child(
                                div()
                                    .text_size(px(13.0))
                                    .font_weight(FontWeight::BOLD)
                                    .text_color(p.info)
                                    .child(format!("{{{{{var_name}}}}}")),
                            )
                            .child(
                                div()
                                    .px(px(6.0))
                                    .py(px(1.5))
                                    .rounded(px(4.0))
                                    .bg(status_bg)
                                    .text_size(px(10.5))
                                    .font_weight(FontWeight::BOLD)
                                    .text_color(status_fg)
                                    .child(status_label),
                            ),
                    )
                    .child(
                        h_flex()
                            .items_center()
                            .gap(px(6.0))
                            .when(self.var_popover_pinned, |el| {
                                el.child(
                                    div()
                                        .text_size(px(10.0))
                                        .text_color(p.muted)
                                        .child("Pinned"),
                                )
                            })
                            .child(
                                div()
                                    .id("close-var-modal")
                                    .size(px(22.0))
                                    .rounded(px(4.0))
                                    .flex()
                                    .items_center()
                                    .justify_center()
                                    .text_color(p.muted)
                                    .cursor_pointer()
                                    .hover(|s| s.bg(p.paper_3).text_color(p.ink))
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.active_var_popover = None;
                                        this.var_popover_pinned = false;
                                        cx.notify();
                                    }))
                                    .child("×"),
                            ),
                    ),
            )
            .child(
                // Scope row
                h_flex()
                    .items_center()
                    .justify_between()
                    .pt(px(6.0))
                    .border_t_1()
                    .border_color(p.rule)
                    .child(
                        div()
                            .text_size(px(11.5))
                            .text_color(p.muted)
                            .child("Scope"),
                    )
                    .child(
                        div()
                            .text_size(px(12.0))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(p.ink_2)
                            .child(if dynamic_sample.is_some() {
                                "Built-in dynamic".to_string()
                            } else {
                                env_name
                            }),
                    ),
            )
            .child(if let Some(sample) = dynamic_sample {
                v_flex()
                    .gap(px(4.0))
                    .child(
                        div()
                            .text_size(px(11.5))
                            .text_color(p.muted)
                            .child("Generated on send"),
                    )
                    .child(
                        div()
                            .p(px(8.0))
                            .rounded(px(4.0))
                            .border_1()
                            .border_color(p.rule)
                            .bg(p.input_bg)
                            .text_size(px(12.0))
                            .text_color(p.ink)
                            .child(sample),
                    )
                    .into_any_element()
            } else {
                v_flex()
                    .gap(px(6.0))
                    .child(
                        div()
                            .text_size(px(11.5))
                            .text_color(p.muted)
                            .child(if is_secret {
                                "Current value (secret — enter new value to replace)"
                            } else {
                                "Current value"
                            }),
                    )
                    .child(
                        div()
                            .on_mouse_down(
                                MouseButton::Left,
                                cx.listener(|this, _, _, cx| {
                                    this.var_popover_pinned = true;
                                    cx.notify();
                                }),
                            )
                            .child(Input::new(&self.var_popover_input).small()),
                    )
                    .when(is_unresolved, |el| {
                        el.child(
                            Checkbox::new("var-pop-secret")
                                .label("Store as encrypted secret (Windows DPAPI)")
                                .checked(self.var_popover_as_secret)
                                .on_change(cx.listener(|this, checked, _, cx| {
                                    this.var_popover_pinned = true;
                                    this.var_popover_as_secret = *checked;
                                    cx.notify();
                                })),
                        )
                    })
                    .into_any_element()
            })
            .child(
                // Footer actions: Copy + Update / Add variable
                h_flex()
                    .items_center()
                    .justify_end()
                    .gap(px(8.0))
                    .pt(px(6.0))
                    .border_t_1()
                    .border_color(p.rule)
                    .when_some(copyable_val, |el, text| {
                        el.child(
                            Button::new("var-pop-copy")
                                .small()
                                .secondary()
                                .label("Copy")
                                .on_click(cx.listener(move |this, _, _, cx| {
                                    cx.write_to_clipboard(ClipboardItem::new_string(
                                        text.clone(),
                                    ));
                                    this.notice = Some((
                                        "Variable value copied to clipboard.".to_string(),
                                        false,
                                    ));
                                    cx.notify();
                                })),
                        )
                    })
                    .when(resolve_dynamic_variable(var_name).is_none(), |el| {
                        el.child(
                            Button::new("var-pop-save")
                                .small()
                                .primary()
                                .label(if is_unresolved {
                                    "Add variable"
                                } else {
                                    "Update"
                                })
                                .on_click(cx.listener(move |this, _, window, cx| {
                                    let new_val =
                                        this.var_popover_input.read(cx).value().to_string();
                                    let as_sec = if is_unresolved {
                                        Some(this.var_popover_as_secret)
                                    } else {
                                        None
                                    };
                                    this.upsert_active_env_variable_with_secret(
                                        &save_key, new_val, as_sec, window, cx,
                                    );
                                    this.active_var_popover = None;
                                    this.var_popover_pinned = false;
                                    cx.notify();
                                })),
                        )
                    }),
            );

        if self.var_popover_pinned {
            div()
                .id("var-modal-layer")
                .absolute()
                .inset_0()
                .on_mouse_down(
                    MouseButton::Left,
                    cx.listener(|this, _, _, cx| {
                        this.active_var_popover = None;
                        this.var_popover_pinned = false;
                        cx.notify();
                    }),
                )
                .child(card)
                .into_any_element()
        } else {
            card.into_any_element()
        }
    }

    fn render_request_pane(
        &self,
        req: &RequestDefinition,
        p: PerseidPalette,
        cx: &mut Context<Self>,
    ) -> impl IntoElement + use<> {
        let script_count = req
            .scripts
            .as_ref()
            .map(|s| {
                usize::from(s.pre_request.as_deref().is_some_and(|v| !v.trim().is_empty()))
                    + usize::from(
                        s.post_response
                            .as_deref()
                            .is_some_and(|v| !v.trim().is_empty()),
                    )
            })
            .unwrap_or(0);

        let tabs: [(RequestTab, &str, usize); 6] = [
            (RequestTab::Params, "Params", req.query.len()),
            (RequestTab::Headers, "Headers", req.headers.len()),
            (
                RequestTab::Auth,
                "Auth",
                usize::from(!matches!(req.auth, AuthConfig::None)),
            ),
            (
                RequestTab::Body,
                "Body",
                usize::from(!matches!(req.body, RequestBody::None)),
            ),
            (RequestTab::Scripts, "Scripts", script_count),
            (RequestTab::Code, "Code", 0),
        ];

        v_flex()
            .size_full()
            .bg(p.paper)
            .child(
                h_flex()
                    .h(px(36.0))
                    .px(px(12.0))
                    .gap(px(14.0))
                    .items_stretch()
                    .border_b_1()
                    .border_color(p.rule)
                    .bg(p.paper_2)
                    .children(tabs.iter().map(|&(tab, label, count)| {
                        let active = self.request_tab == tab;
                        h_flex()
                            .id(SharedString::from(format!("req-cfg-tab-{label}")))
                            .relative()
                            .h_full()
                            .items_center()
                            .gap(px(5.0))
                            .cursor_pointer()
                            .text_size(px(12.5))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(if active { p.ink } else { p.muted })
                            .hover(|s| s.text_color(p.ink))
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.request_tab = tab;
                                cx.notify();
                            }))
                            .when(active, |el| {
                                el.child(
                                    div()
                                        .absolute()
                                        .bottom_0()
                                        .left_0()
                                        .right_0()
                                        .h(px(2.0))
                                        .bg(p.accent),
                                )
                            })
                            .child(label)
                            .when(count > 0, |el| {
                                el.child(
                                    div()
                                        .px(px(5.0))
                                        .py(px(1.0))
                                        .rounded(px(999.0))
                                        .bg(if active { p.accent_soft } else { p.paper_3 })
                                        .text_size(px(10.5))
                                        .text_color(if active { p.accent } else { p.muted })
                                        .child(count.to_string()),
                                )
                            })
                    })),
            )
            .child(
                div()
                    .id("req-tab-content-scroll")
                    .flex_1()
                    .min_h_0()
                    .overflow_y_scroll()
                    .p(px(12.0))
                    .child(match self.request_tab {
                        RequestTab::Params => self
                            .render_kv_editor(
                                "Query parameters",
                                "No query parameters. Use {{variables}} in any value.",
                                &req.query,
                                KvKind::Query,
                                p,
                                cx,
                            )
                            .into_any_element(),
                        RequestTab::Headers => self
                            .render_kv_editor(
                                "Request headers",
                                "No custom headers. Add Content-Type, Authorization, etc.",
                                &req.headers,
                                KvKind::Header,
                                p,
                                cx,
                            )
                            .into_any_element(),
                        RequestTab::Auth => self.render_auth_tab(&req.auth, p, cx).into_any_element(),
                        RequestTab::Body => self.render_body_tab(&req.body, p, cx).into_any_element(),
                        RequestTab::Scripts => self.render_scripts_tab(p, cx).into_any_element(),
                        RequestTab::Code => self.render_code_snippets_tab(req, p, cx).into_any_element(),
                    }),
            )
    }

    fn render_scripts_tab(&self, p: PerseidPalette, cx: &mut Context<Self>) -> impl IntoElement {
        let is_post = self.script_editor_tab == ScriptEditorTab::PostResponse;
        let phase = if is_post {
            ScriptPhase::PostResponse
        } else {
            ScriptPhase::PreRequest
        };
        let snippets = if is_post {
            POST_RESPONSE_SNIPPETS
        } else {
            PRE_REQUEST_SNIPPETS
        };
        let active_editor = if is_post {
            &self.post_script_editor
        } else {
            &self.pre_script_editor
        };

        v_flex()
            .gap(px(10.0))
            .h_full()
            .child(
                h_flex()
                    .items_center()
                    .justify_between()
                    .gap(px(8.0))
                    .child(
                        h_flex()
                            .gap(px(6.0))
                            .child(
                                div()
                                    .id("script-sub-post")
                                    .px(px(10.0))
                                    .py(px(4.0))
                                    .rounded(px(4.0))
                                    .border_1()
                                    .border_color(if is_post { p.accent } else { p.rule })
                                    .bg(if is_post { p.accent_soft } else { p.paper_2 })
                                    .text_size(px(12.0))
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(if is_post { p.ink } else { p.muted })
                                    .cursor_pointer()
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.script_editor_tab = ScriptEditorTab::PostResponse;
                                        cx.notify();
                                    }))
                                    .child("Post-response"),
                            )
                            .child(
                                div()
                                    .id("script-sub-pre")
                                    .px(px(10.0))
                                    .py(px(4.0))
                                    .rounded(px(4.0))
                                    .border_1()
                                    .border_color(if !is_post { p.accent } else { p.rule })
                                    .bg(if !is_post { p.accent_soft } else { p.paper_2 })
                                    .text_size(px(12.0))
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(if !is_post { p.ink } else { p.muted })
                                    .cursor_pointer()
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.script_editor_tab = ScriptEditorTab::PreRequest;
                                        cx.notify();
                                    }))
                                    .child("Pre-request"),
                            ),
                    )
                    .child(
                        div()
                            .text_size(px(11.0))
                            .text_color(p.muted)
                            .child("API: pm.environment.get/set/setSecret/unset · pm.response.json()/headers.get() · console.log()"),
                    ),
            )
            .child(
                h_flex()
                    .flex_wrap()
                    .items_center()
                    .gap(px(6.0))
                    .child(
                        div()
                            .text_size(px(11.0))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(p.muted)
                            .child("Snippets:"),
                    )
                    .children(snippets.iter().map(|&(label, code)| {
                        div()
                            .id(SharedString::from(format!("ins-snip-{label}")))
                            .px(px(8.0))
                            .py(px(3.0))
                            .rounded(px(4.0))
                            .border_1()
                            .border_color(p.rule)
                            .bg(p.paper_2)
                            .text_size(px(11.0))
                            .text_color(p.ink_2)
                            .cursor_pointer()
                            .hover(|s| s.border_color(p.accent).bg(p.accent_soft).text_color(p.ink))
                            .on_click(cx.listener(move |this, _, window, cx| {
                                this.insert_script_snippet(phase, code, window, cx);
                            }))
                            .child(format!("+ {label}"))
                    })),
            )
            .child(
                div()
                    .h(px(300.0))
                    .w_full()
                    .rounded(px(4.0))
                    .border_1()
                    .border_color(p.rule)
                    .bg(p.input_bg)
                    .child(Editor::new(active_editor).h(px(298.0)).bordered(false)),
            )
    }

    fn render_code_snippets_tab(
        &self,
        req: &RequestDefinition,
        p: PerseidPalette,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let runtime = RuntimeContext::from_environment(
            self.workspace.active_environment(),
            &self.workspace.settings,
        );
        let snippet = generate_snippet(
            req,
            self.snippet_lang,
            if self.resolve_snippet_vars {
                Some(&runtime.variables)
            } else {
                None
            },
        );
        let copy_text = snippet.clone();

        v_flex()
            .gap(px(10.0))
            .child(
                h_flex()
                    .items_center()
                    .justify_between()
                    .gap(px(8.0))
                    .child(
                        h_flex()
                            .flex_wrap()
                            .gap(px(6.0))
                            .children(SnippetLanguage::ALL.iter().map(|&lang| {
                                let active = self.snippet_lang == lang;
                                div()
                                    .id(SharedString::from(format!("snip-{}", lang.label())))
                                    .px(px(8.0))
                                    .py(px(4.0))
                                    .rounded(px(4.0))
                                    .border_1()
                                    .border_color(if active { p.accent } else { p.rule })
                                    .bg(if active { p.accent_soft } else { p.paper_2 })
                                    .text_size(px(11.5))
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(if active { p.ink } else { p.muted })
                                    .cursor_pointer()
                                    .on_click(cx.listener(move |this, _, _, cx| {
                                        this.snippet_lang = lang;
                                        cx.notify();
                                    }))
                                    .child(lang.label())
                            })),
                    )
                    .child(
                        h_flex()
                            .gap(px(8.0))
                            .items_center()
                            .child(
                                Checkbox::new("resolve-snip-vars")
                                    .label("Resolve vars")
                                    .checked(self.resolve_snippet_vars)
                                    .on_change(cx.listener(|this, checked, _, cx| {
                                        this.resolve_snippet_vars = *checked;
                                        cx.notify();
                                    })),
                            )
                            .child(
                                Button::new("copy-snippet")
                                    .small()
                                    .primary()
                                    .label("Copy snippet")
                                    .on_click(cx.listener(move |this, _, _, cx| {
                                        cx.write_to_clipboard(ClipboardItem::new_string(
                                            copy_text.clone(),
                                        ));
                                        this.notice =
                                            Some(("Code snippet copied to clipboard.".to_string(), false));
                                        cx.notify();
                                    })),
                            ),
                    ),
            )
            .child(
                div()
                    .p(px(12.0))
                    .rounded(px(4.0))
                    .border_1()
                    .border_color(p.rule)
                    .bg(p.input_bg)
                    .text_size(px(12.0))
                    .text_color(p.ink)
                    .child(snippet),
            )
    }

    fn render_kv_editor(
        &self,
        title: &'static str,
        empty_text: &'static str,
        rows: &[KeyValue],
        kind: KvKind,
        p: PerseidPalette,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        v_flex()
            .gap(px(8.0))
            .child(
                h_flex()
                    .items_center()
                    .justify_between()
                    .child(
                        div()
                            .text_size(px(12.5))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(p.ink_2)
                            .child(title),
                    )
                    .child(
                        Button::new(SharedString::from(format!("add-kv-{title}")))
                            .small()
                            .secondary()
                            .label("+ Add row")
                            .on_click(cx.listener(move |this, _, window, cx| {
                                this.add_kv_row(kind, window, cx);
                            })),
                    ),
            )
            .child(if rows.is_empty() {
                div()
                    .p(px(16.0))
                    .rounded(px(4.0))
                    .border_1()
                    .border_color(p.rule)
                    .bg(p.paper_2)
                    .text_size(px(12.5))
                    .text_color(p.muted)
                    .child(empty_text)
                    .into_any_element()
            } else {
                v_flex()
                    .rounded(px(4.0))
                    .border_1()
                    .border_color(p.rule)
                    .overflow_hidden()
                    .child(
                        h_flex()
                            .h(px(28.0))
                            .px(px(8.0))
                            .gap(px(8.0))
                            .items_center()
                            .bg(p.paper_2)
                            .border_b_1()
                            .border_color(p.rule)
                            .text_size(px(11.0))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(p.muted)
                            .child(div().w(px(24.0)).child("On"))
                            .child(div().flex_1().child("Key"))
                            .child(div().flex_1().child("Value"))
                            .child(div().w(px(26.0))),
                    )
                    .children(rows.iter().map(|row| {
                        let row_id = row.id.clone();
                        let toggle_id = row.id.clone();
                        let remove_id = row.id.clone();
                        let enabled = row.enabled;
                        let inputs = self.kv_inputs.get(&row_id).cloned();

                        h_flex()
                            .px(px(8.0))
                            .py(px(5.0))
                            .gap(px(8.0))
                            .items_center()
                            .border_b_1()
                            .border_color(p.rule)
                            .bg(p.paper)
                            .child(
                                div().w(px(24.0)).child(
                                    Checkbox::new(SharedString::from(format!("kv-on-{toggle_id}")))
                                        .checked(enabled)
                                        .on_change(cx.listener(move |this, checked, _, cx| {
                                            let next = *checked;
                                            let id = toggle_id.clone();
                                            match kind {
                                                KvKind::Query => {
                                                    this.mutate_selected_request(cx, |req| {
                                                        if let Some(r) =
                                                            req.query.iter_mut().find(|r| r.id == id)
                                                        {
                                                            r.enabled = next;
                                                        }
                                                    });
                                                }
                                                KvKind::Header => {
                                                    this.mutate_selected_request(cx, |req| {
                                                        if let Some(r) = req
                                                            .headers
                                                            .iter_mut()
                                                            .find(|r| r.id == id)
                                                        {
                                                            r.enabled = next;
                                                        }
                                                    });
                                                }
                                                KvKind::UrlEncoded => {
                                                    this.mutate_selected_request(cx, |req| {
                                                        if let RequestBody::Urlencoded { fields } =
                                                            &mut req.body
                                                        {
                                                            if let Some(r) = fields
                                                                .iter_mut()
                                                                .find(|r| r.id == id)
                                                            {
                                                                r.enabled = next;
                                                            }
                                                        }
                                                    });
                                                }
                                                KvKind::EnvVar => {}
                                            }
                                        })),
                                ),
                            )
                            .child(div().flex_1().min_w_0().child(if let Some((k_in, _)) = &inputs {
                                Input::new(k_in).small().into_any_element()
                            } else {
                                div().text_color(p.ink).child(row.key.clone()).into_any_element()
                            }))
                            .child(div().flex_1().min_w_0().child(if let Some((_, v_in)) = &inputs {
                                Input::new(v_in).small().into_any_element()
                            } else {
                                div().text_color(p.ink).child(row.value.clone()).into_any_element()
                            }))
                            .child(
                                div()
                                    .id(SharedString::from(format!("kv-del-{remove_id}")))
                                    .size(px(26.0))
                                    .rounded(px(4.0))
                                    .flex()
                                    .items_center()
                                    .justify_center()
                                    .border_1()
                                    .border_color(p.rule)
                                    .text_color(p.muted)
                                    .cursor_pointer()
                                    .hover(|s| s.border_color(p.bad).bg(p.bad_soft).text_color(p.bad))
                                    .on_click(cx.listener(move |this, _, _, cx| {
                                        let id = remove_id.clone();
                                        this.kv_inputs.remove(&id);
                                        this.kv_subscriptions.remove(&id);
                                        match kind {
                                            KvKind::Query => {
                                                this.mutate_selected_request(cx, |req| {
                                                    req.query.retain(|r| r.id != id);
                                                });
                                            }
                                            KvKind::Header => {
                                                this.mutate_selected_request(cx, |req| {
                                                    req.headers.retain(|r| r.id != id);
                                                });
                                            }
                                            KvKind::UrlEncoded => {
                                                this.mutate_selected_request(cx, |req| {
                                                    if let RequestBody::Urlencoded { fields } =
                                                        &mut req.body
                                                    {
                                                        fields.retain(|r| r.id != id);
                                                    }
                                                });
                                            }
                                            KvKind::EnvVar => {}
                                        }
                                    }))
                                    .child("×"),
                            )
                    }))
                    .into_any_element()
            })
    }

    fn render_auth_tab(
        &self,
        auth: &AuthConfig,
        p: PerseidPalette,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let active_kind = match auth {
            AuthConfig::None => "none",
            AuthConfig::Inherit => "inherit",
            AuthConfig::Bearer { .. } => "bearer",
            AuthConfig::Basic { .. } => "basic",
            AuthConfig::ApiKey { .. } => "apiKey",
        };
        let env_secrets: Vec<EnvironmentVariable> = self
            .workspace
            .active_environment()
            .map(|e| {
                e.variables
                    .iter()
                    .filter(|v| v.enabled && v.secret)
                    .cloned()
                    .collect()
            })
            .unwrap_or_default();

        v_flex()
            .gap(px(12.0))
            .child(
                h_flex().gap(px(6.0)).children(
                    [
                        ("none", "No Auth"),
                        ("inherit", "Inherit"),
                        ("bearer", "Bearer Token"),
                        ("basic", "Basic Auth"),
                        ("apiKey", "API Key"),
                    ]
                    .iter()
                    .map(|&(id, label)| {
                        let active = active_kind == id;
                        div()
                            .id(SharedString::from(format!("auth-kind-{id}")))
                            .px(px(10.0))
                            .py(px(5.0))
                            .rounded(px(4.0))
                            .border_1()
                            .border_color(if active { p.accent } else { p.rule })
                            .bg(if active { p.accent_soft } else { p.paper_2 })
                            .text_size(px(12.0))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(if active { p.ink } else { p.muted })
                            .cursor_pointer()
                            .on_click(cx.listener(move |this, _, _, cx| {
                                let next = match id {
                                    "inherit" => AuthConfig::Inherit,
                                    "bearer" => AuthConfig::Bearer {
                                        token_secret_id: String::new(),
                                    },
                                    "basic" => AuthConfig::Basic {
                                        username: String::new(),
                                        password_secret_id: String::new(),
                                    },
                                    "apiKey" => AuthConfig::ApiKey {
                                        key: "X-API-Key".to_string(),
                                        placement: ApiKeyPlacement::Header,
                                        value_secret_id: String::new(),
                                    },
                                    _ => AuthConfig::None,
                                };
                                this.mutate_selected_request(cx, |r| r.auth = next);
                            }))
                            .child(label)
                    }),
                ),
            )
            .child(match auth {
                AuthConfig::None => div()
                    .p(px(12.0))
                    .rounded(px(4.0))
                    .border_1()
                    .border_color(p.rule)
                    .bg(p.paper_2)
                    .text_size(px(12.5))
                    .text_color(p.muted)
                    .child("This request does not send authentication credentials.")
                    .into_any_element(),
                AuthConfig::Inherit => div()
                    .p(px(12.0))
                    .rounded(px(4.0))
                    .border_1()
                    .border_color(p.rule)
                    .bg(p.paper_2)
                    .text_size(px(12.5))
                    .text_color(p.muted)
                    .child("Inherits authentication settings from its parent folder or collection.")
                    .into_any_element(),
                AuthConfig::Bearer { token_secret_id }
                | AuthConfig::Basic {
                    password_secret_id: token_secret_id,
                    ..
                }
                | AuthConfig::ApiKey {
                    value_secret_id: token_secret_id,
                    ..
                } => {
                    let selected_secret = token_secret_id.clone();
                    v_flex()
                        .gap(px(8.0))
                        .p(px(12.0))
                        .rounded(px(4.0))
                        .border_1()
                        .border_color(p.rule)
                        .bg(p.paper_2)
                        .child(
                            div()
                                .text_size(px(12.0))
                                .font_weight(FontWeight::SEMIBOLD)
                                .text_color(p.ink_2)
                                .child("Bind secret variable from active environment:"),
                        )
                        .child(if env_secrets.is_empty() {
                            div()
                                .text_size(px(12.0))
                                .text_color(p.muted)
                                .child("No enabled secret variables in the active environment. Toggle any variable to Secret in Environments.")
                                .into_any_element()
                        } else {
                            h_flex()
                                .gap(px(6.0))
                                .children(env_secrets.into_iter().map(|sec| {
                                    let sec_id = sec.id.clone();
                                    let is_sel = selected_secret == sec_id;
                                    div()
                                        .id(SharedString::from(format!("auth-sec-{sec_id}")))
                                        .px(px(8.0))
                                        .py(px(4.0))
                                        .rounded(px(4.0))
                                        .border_1()
                                        .border_color(if is_sel { p.accent } else { p.rule })
                                        .bg(if is_sel { p.accent_soft } else { p.paper })
                                        .text_size(px(12.0))
                                        .text_color(p.ink)
                                        .cursor_pointer()
                                        .on_click(cx.listener(move |this, _, _, cx| {
                                            let sid = sec_id.clone();
                                            this.mutate_selected_request(cx, |r| match &mut r.auth {
                                                AuthConfig::Bearer { token_secret_id } => {
                                                    *token_secret_id = sid;
                                                }
                                                AuthConfig::Basic {
                                                    password_secret_id, ..
                                                } => {
                                                    *password_secret_id = sid;
                                                }
                                                AuthConfig::ApiKey {
                                                    value_secret_id, ..
                                                } => {
                                                    *value_secret_id = sid;
                                                }
                                                _ => {}
                                            });
                                        }))
                                        .child(sec.key)
                                }))
                                .into_any_element()
                        })
                        .into_any_element()
                }
            })
    }

    fn render_body_tab(
        &self,
        body: &RequestBody,
        p: PerseidPalette,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let mode = match body {
            RequestBody::None => "none",
            RequestBody::Raw {
                format: RawFormat::Json,
                ..
            } => "json",
            RequestBody::Raw {
                format: RawFormat::Text,
                ..
            } => "text",
            RequestBody::Raw {
                format: RawFormat::Xml,
                ..
            } => "xml",
            RequestBody::Urlencoded { .. } => "urlencoded",
            RequestBody::Graphql { .. } => "graphql",
            RequestBody::Multipart { .. } => "multipart",
        };

        v_flex()
            .gap(px(10.0))
            .h_full()
            .child(
                h_flex()
                    .items_center()
                    .justify_between()
                    .child(
                        h_flex().gap(px(6.0)).children(
                            [
                                ("none", "None"),
                                ("json", "JSON"),
                                ("text", "Text"),
                                ("xml", "XML"),
                                ("urlencoded", "Form URL"),
                            ]
                            .iter()
                            .map(|&(id, label)| {
                                let active = mode == id;
                                div()
                                    .id(SharedString::from(format!("body-mode-{id}")))
                                    .px(px(10.0))
                                    .py(px(4.0))
                                    .rounded(px(4.0))
                                    .border_1()
                                    .border_color(if active { p.accent } else { p.rule })
                                    .bg(if active { p.accent_soft } else { p.paper_2 })
                                    .text_size(px(12.0))
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(if active { p.ink } else { p.muted })
                                    .cursor_pointer()
                                    .on_click(cx.listener(move |this, _, window, cx| {
                                        let existing_text =
                                            this.body_editor.read(cx).value().to_string();
                                        let next_body = match id {
                                            "json" => RequestBody::Raw {
                                                format: RawFormat::Json,
                                                content: existing_text,
                                            },
                                            "text" => RequestBody::Raw {
                                                format: RawFormat::Text,
                                                content: existing_text,
                                            },
                                            "xml" => RequestBody::Raw {
                                                format: RawFormat::Xml,
                                                content: existing_text,
                                            },
                                            "urlencoded" => RequestBody::Urlencoded {
                                                fields: vec![KeyValue::new("", "")],
                                            },
                                            _ => RequestBody::None,
                                        };
                                        this.mutate_selected_request(cx, |r| r.body = next_body);
                                        this.sync_inputs_from_selected_request(window, cx);
                                    }))
                                    .child(label)
                            }),
                        ),
                    )
                    .when(mode == "json", |el| {
                        el.child(
                            Button::new("format-json")
                                .small()
                                .secondary()
                                .label("Format JSON")
                                .on_click(cx.listener(|this, _, window, cx| {
                                    this.format_request_json(window, cx);
                                })),
                        )
                    }),
            )
            .child(match body {
                RequestBody::None => div()
                    .p(px(16.0))
                    .rounded(px(4.0))
                    .border_1()
                    .border_color(p.rule)
                    .bg(p.paper_2)
                    .text_size(px(12.5))
                    .text_color(p.muted)
                    .child("This request has no body payload.")
                    .into_any_element(),
                RequestBody::Raw { .. } => div()
                    .h(px(320.0))
                    .w_full()
                    .rounded(px(4.0))
                    .border_1()
                    .border_color(p.rule)
                    .bg(p.input_bg)
                    .child(Editor::new(&self.body_editor).h(px(318.0)).bordered(false))
                    .into_any_element(),
                RequestBody::Urlencoded { fields } => self
                    .render_kv_editor(
                        "Form URL-encoded fields",
                        "No form fields yet.",
                        fields,
                        KvKind::UrlEncoded,
                        p,
                        cx,
                    )
                    .into_any_element(),
                _ => div()
                    .p(px(12.0))
                    .rounded(px(4.0))
                    .border_1()
                    .border_color(p.rule)
                    .bg(p.paper_2)
                    .text_size(px(12.5))
                    .text_color(p.muted)
                    .child("GraphQL / Multipart request body preserved from workspace.")
                    .into_any_element(),
            })
    }

    fn render_response_pane(
        &self,
        req_id: &str,
        p: PerseidPalette,
        cx: &mut Context<Self>,
    ) -> impl IntoElement + use<> {
        let resp = self.responses.get(req_id).cloned();
        let prev = self.previous_responses.get(req_id).cloned();

        v_flex()
            .size_full()
            .bg(p.paper)
            .child(
                h_flex()
                    .h(px(36.0))
                    .px(px(12.0))
                    .items_center()
                    .justify_between()
                    .border_b_1()
                    .border_color(p.rule)
                    .bg(p.paper_2)
                    .child(
                        div()
                            .text_size(px(12.5))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(p.ink)
                            .child("Response"),
                    )
                    .child(if let Some(r) = &resp {
                        let ok = r.status.is_some_and(|s| (200..400).contains(&s));
                        h_flex()
                            .items_center()
                            .gap(px(8.0))
                            .when_some(r.status, |el, code| {
                                el.child(
                                    div()
                                        .px(px(7.0))
                                        .py(px(2.0))
                                        .rounded(px(4.0))
                                        .border_1()
                                        .border_color(if ok { p.ok } else { p.bad })
                                        .bg(if ok { p.ok_soft } else { p.bad_soft })
                                        .text_size(px(11.5))
                                        .font_weight(FontWeight::BOLD)
                                        .text_color(if ok { p.ok } else { p.bad })
                                        .child(format!(
                                            "{code} {}",
                                            if ok { "OK" } else { "ERR" }
                                        )),
                                )
                            })
                            .child(
                                div()
                                    .text_size(px(11.5))
                                    .text_color(p.muted)
                                    .child(format!("{:.0} ms", r.duration_ms)),
                            )
                            .child(
                                div()
                                    .text_size(px(11.5))
                                    .text_color(p.muted)
                                    .child(format_bytes(r.size_bytes)),
                            )
                            .when(r.truncated == Some(true), |el| {
                                el.child(
                                    div()
                                        .px(px(5.0))
                                        .py(px(1.0))
                                        .rounded(px(3.0))
                                        .bg(p.warn_soft)
                                        .text_size(px(10.5))
                                        .text_color(p.warn)
                                        .child("5 MB cap"),
                                )
                            })
                            .child(
                                Button::new("copy-resp")
                                    .small()
                                    .secondary()
                                    .label("Copy")
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        let text =
                                            this.response_editor.read(cx).value().to_string();
                                        if !text.is_empty() {
                                            cx.write_to_clipboard(ClipboardItem::new_string(text));
                                            this.notice = Some((
                                                "Response body copied to clipboard.".to_string(),
                                                false,
                                            ));
                                            cx.notify();
                                        }
                                    })),
                            )
                            .into_any_element()
                    } else {
                        div()
                            .text_size(px(11.5))
                            .text_color(p.muted)
                            .child(if self.sending { "Sending…" } else { "Idle" })
                            .into_any_element()
                    }),
            )
            .child(if let Some(r) = resp {
                let json_paths = extract_json_paths(&r.body_preview, 200);
                let has_diff = prev.is_some() && r.error.is_none();
                let script_res = self.script_results.get(req_id).cloned();
                let script_event_count = script_res
                    .as_ref()
                    .map(|s| {
                        let a = s
                            .pre_request
                            .as_ref()
                            .map(|p| p.changes.len() + p.logs.len() + usize::from(p.error.is_some()))
                            .unwrap_or(0);
                        let b = s
                            .post_response
                            .as_ref()
                            .map(|p| p.changes.len() + p.logs.len() + usize::from(p.error.is_some()))
                            .unwrap_or(0);
                        a + b
                    })
                    .unwrap_or(0);

                v_flex()
                    .flex_1()
                    .min_h_0()
                    .child(
                        h_flex()
                            .h(px(32.0))
                            .px(px(12.0))
                            .gap(px(14.0))
                            .items_stretch()
                            .border_b_1()
                            .border_color(p.rule)
                            .children(
                                [
                                    (ResponseTab::Body, "Body", 0usize),
                                    (ResponseTab::Paths, "Paths", json_paths.len()),
                                    (ResponseTab::Diff, "Diff", usize::from(has_diff)),
                                    (ResponseTab::Headers, "Headers", r.headers.len()),
                                    (ResponseTab::Scripts, "Scripts", script_event_count),
                                ]
                                .iter()
                                .map(|&(tab, label, count)| {
                                    let active = self.response_tab == tab;
                                    h_flex()
                                        .id(SharedString::from(format!("resp-tab-{label}")))
                                        .relative()
                                        .h_full()
                                        .items_center()
                                        .gap(px(5.0))
                                        .cursor_pointer()
                                        .text_size(px(12.0))
                                        .font_weight(FontWeight::SEMIBOLD)
                                        .text_color(if active { p.ink } else { p.muted })
                                        .on_click(cx.listener(move |this, _, _, cx| {
                                            this.response_tab = tab;
                                            cx.notify();
                                        }))
                                        .when(active, |el| {
                                            el.child(
                                                div()
                                                    .absolute()
                                                    .bottom_0()
                                                    .left_0()
                                                    .right_0()
                                                    .h(px(2.0))
                                                    .bg(p.accent),
                                            )
                                        })
                                        .child(label)
                                        .when(count > 0 && tab != ResponseTab::Diff, |el| {
                                            el.child(
                                                div()
                                                    .px(px(5.0))
                                                    .rounded(px(999.0))
                                                    .bg(p.paper_3)
                                                    .text_size(px(10.5))
                                                    .text_color(p.muted)
                                                    .child(count.to_string()),
                                            )
                                        })
                                }),
                            ),
                    )
                    .when_some(r.error.clone(), |el, err_msg| {
                        el.child(
                            div()
                                .m(px(12.0))
                                .p(px(10.0))
                                .rounded(px(4.0))
                                .border_1()
                                .border_color(p.bad)
                                .bg(p.bad_soft)
                                .text_size(px(12.5))
                                .text_color(p.bad)
                                .child(err_msg),
                        )
                    })
                    .child(match self.response_tab {
                        ResponseTab::Body => div()
                            .flex_1()
                            .min_h_0()
                            .w_full()
                            .bg(p.input_bg)
                            .child(
                                Editor::new(&self.response_editor)
                                    .readonly(true)
                                    .bordered(false)
                                    .h(px(460.0)),
                            )
                            .into_any_element(),
                        ResponseTab::Paths => div()
                            .id("resp-paths-scroll")
                            .flex_1()
                            .min_h_0()
                            .overflow_y_scroll()
                            .p(px(12.0))
                            .child(if json_paths.is_empty() {
                                div()
                                    .text_size(px(12.5))
                                    .text_color(p.muted)
                                    .child("Response is not a JSON object/array.")
                                    .into_any_element()
                            } else {
                                v_flex()
                                    .rounded(px(4.0))
                                    .border_1()
                                    .border_color(p.rule)
                                    .children(json_paths.into_iter().map(|entry| {
                                        let path_copy = entry.path.clone();
                                        h_flex()
                                            .px(px(10.0))
                                            .py(px(5.0))
                                            .gap(px(10.0))
                                            .items_center()
                                            .border_b_1()
                                            .border_color(p.rule)
                                            .child(
                                                div()
                                                    .w(px(180.0))
                                                    .flex_none()
                                                    .text_size(px(12.0))
                                                    .font_weight(FontWeight::SEMIBOLD)
                                                    .text_color(p.info)
                                                    .truncate()
                                                    .child(entry.path.clone()),
                                            )
                                            .child(
                                                div()
                                                    .flex_1()
                                                    .min_w_0()
                                                    .text_size(px(12.0))
                                                    .text_color(p.ink_2)
                                                    .truncate()
                                                    .child(entry.value_preview),
                                            )
                                            .child(
                                                div()
                                                    .id(SharedString::from(format!(
                                                        "copy-path-{}",
                                                        entry.path
                                                    )))
                                                    .px(px(6.0))
                                                    .py(px(2.0))
                                                    .rounded(px(3.0))
                                                    .border_1()
                                                    .border_color(p.rule)
                                                    .text_size(px(10.5))
                                                    .text_color(p.muted)
                                                    .cursor_pointer()
                                                    .hover(|s| s.bg(p.paper_3).text_color(p.ink))
                                                    .on_click(cx.listener(move |this, _, _, cx| {
                                                        cx.write_to_clipboard(
                                                            ClipboardItem::new_string(
                                                                path_copy.clone(),
                                                            ),
                                                        );
                                                        this.notice = Some((
                                                            format!("Copied JSON path: {path_copy}"),
                                                            false,
                                                        ));
                                                        cx.notify();
                                                    }))
                                                    .child("Copy path"),
                                            )
                                            .child({
                                                let script_path = entry.path.clone();
                                                let leaf = script_path
                                                    .rsplit('.')
                                                    .next()
                                                    .unwrap_or("value")
                                                    .to_string();
                                                let lower_leaf = leaf.to_lowercase();
                                                let is_secret = lower_leaf.contains("token")
                                                    || lower_leaf.contains("jwt")
                                                    || lower_leaf.contains("secret")
                                                    || lower_leaf.contains("key");
                                                let accessor = script_path
                                                    .split('.')
                                                    .map(|seg| {
                                                        if seg.chars().all(|c| c.is_ascii_digit()) {
                                                            format!("?.[{seg}]")
                                                        } else {
                                                            format!("?.{seg}")
                                                        }
                                                    })
                                                    .collect::<String>();
                                                let snippet = format!(
                                                    "const body = pm.response.json();\nconst val = body{accessor};\nif (val !== undefined) {{\n  pm.environment.{}(\"{leaf}\", val);\n}}",
                                                    if is_secret { "setSecret" } else { "set" }
                                                );
                                                div()
                                                    .id(SharedString::from(format!(
                                                        "save-script-{}",
                                                        entry.path
                                                    )))
                                                    .px(px(6.0))
                                                    .py(px(2.0))
                                                    .rounded(px(3.0))
                                                    .border_1()
                                                    .border_color(p.accent)
                                                    .bg(p.accent_soft)
                                                    .text_size(px(10.5))
                                                    .text_color(p.accent)
                                                    .cursor_pointer()
                                                    .on_click(cx.listener(move |this, _, window, cx| {
                                                        this.insert_script_snippet(
                                                            ScriptPhase::PostResponse,
                                                            &snippet,
                                                            window,
                                                            cx,
                                                        );
                                                        this.notice = Some((
                                                            format!("Inserted post-response script for {script_path}."),
                                                            false,
                                                        ));
                                                        cx.notify();
                                                    }))
                                                    .child("+ Save script")
                                            })
                                    }))
                                    .into_any_element()
                            })
                            .into_any_element(),
                        ResponseTab::Diff => div()
                            .id("resp-diff-scroll")
                            .flex_1()
                            .min_h_0()
                            .overflow_y_scroll()
                            .p(px(12.0))
                            .child(if let Some(prev_resp) = prev {
                                let prev_fmt = pretty_format_body(&prev_resp.body_preview);
                                let curr_fmt = pretty_format_body(&r.body_preview);
                                let (lines, added, removed) = compute_line_diff(&prev_fmt, &curr_fmt);
                                v_flex()
                                    .gap(px(8.0))
                                    .child(
                                        h_flex()
                                            .gap(px(10.0))
                                            .child(
                                                div()
                                                    .text_size(px(12.0))
                                                    .font_weight(FontWeight::BOLD)
                                                    .text_color(p.ok)
                                                    .child(format!("+{added} added")),
                                            )
                                            .child(
                                                div()
                                                    .text_size(px(12.0))
                                                    .font_weight(FontWeight::BOLD)
                                                    .text_color(p.bad)
                                                    .child(format!("-{removed} removed")),
                                            ),
                                    )
                                    .child(
                                        v_flex()
                                            .rounded(px(4.0))
                                            .border_1()
                                            .border_color(p.rule)
                                            .bg(p.input_bg)
                                            .children(lines.into_iter().map(|line| {
                                                let (bg, fg, prefix) = match line.kind {
                                                    DiffKind::Add => (p.ok_soft, p.ok, "+"),
                                                    DiffKind::Remove => (p.bad_soft, p.bad, "-"),
                                                    DiffKind::Equal => {
                                                        (gpui_kit::transparent_black(), p.ink_2, " ")
                                                    }
                                                };
                                                h_flex()
                                                    .px(px(8.0))
                                                    .py(px(1.5))
                                                    .gap(px(8.0))
                                                    .bg(bg)
                                                    .text_size(px(11.5))
                                                    .text_color(fg)
                                                    .child(div().w(px(12.0)).child(prefix))
                                                    .child(line.text)
                                            })),
                                    )
                                    .into_any_element()
                            } else {
                                div()
                                    .text_size(px(12.5))
                                    .text_color(p.muted)
                                    .child("Send this request a second time to compare changes against the previous response.")
                                    .into_any_element()
                            })
                            .into_any_element(),
                        ResponseTab::Headers => div()
                            .id("resp-headers-scroll")
                            .flex_1()
                            .min_h_0()
                            .overflow_y_scroll()
                            .p(px(12.0))
                            .child(
                                v_flex()
                                    .rounded(px(4.0))
                                    .border_1()
                                    .border_color(p.rule)
                                    .children(r.headers.iter().map(|(k, v)| {
                                        h_flex()
                                            .px(px(10.0))
                                            .py(px(6.0))
                                            .gap(px(12.0))
                                            .border_b_1()
                                            .border_color(p.rule)
                                            .child(
                                                div()
                                                    .w(px(180.0))
                                                    .flex_none()
                                                    .text_size(px(12.0))
                                                    .font_weight(FontWeight::SEMIBOLD)
                                                    .text_color(p.info)
                                                    .child(k.clone()),
                                            )
                                            .child(
                                                div()
                                                    .flex_1()
                                                    .min_w_0()
                                                    .text_size(px(12.0))
                                                    .text_color(p.ink_2)
                                                    .child(v.clone()),
                                            )
                                    })),
                            )
                            .into_any_element(),
                        ResponseTab::Scripts => div()
                            .id("resp-scripts-scroll")
                            .flex_1()
                            .min_h_0()
                            .overflow_y_scroll()
                            .p(px(12.0))
                            .child(if let Some(summary) = script_res {
                                v_flex()
                                    .gap(px(12.0))
                                    .when_some(summary.pre_request, |el, phase| {
                                        el.child(render_script_phase_block(&phase, p))
                                    })
                                    .when_some(summary.post_response, |el, phase| {
                                        el.child(render_script_phase_block(&phase, p))
                                    })
                                    .into_any_element()
                            } else {
                                div()
                                    .text_size(px(12.5))
                                    .text_color(p.muted)
                                    .child("No pre-request or post-response scripts ran for this request.")
                                    .into_any_element()
                            })
                            .into_any_element(),
                    })
                    .into_any_element()
            } else {
                v_flex()
                    .flex_1()
                    .items_center()
                    .justify_center()
                    .p(px(24.0))
                    .child(
                        div()
                            .text_size(px(13.0))
                            .text_color(p.muted)
                            .child("Send the request to inspect its status, latency, headers, JSON paths, diff, and formatted payload."),
                    )
                    .into_any_element()
            })
    }
}

fn render_script_phase_block(phase: &ScriptPhaseResult, p: PerseidPalette) -> impl IntoElement {
    let title = match phase.phase {
        ScriptPhase::PreRequest => "Pre-request script",
        ScriptPhase::PostResponse => "Post-response script",
    };

    v_flex()
        .p(px(10.0))
        .gap(px(8.0))
        .rounded(px(4.0))
        .border_1()
        .border_color(if phase.error.is_some() { p.bad } else { p.rule })
        .bg(p.paper_2)
        .child(
            h_flex()
                .items_center()
                .justify_between()
                .child(
                    div()
                        .text_size(px(12.5))
                        .font_weight(FontWeight::BOLD)
                        .text_color(p.ink)
                        .child(title),
                )
                .child(
                    div()
                        .text_size(px(11.0))
                        .text_color(p.muted)
                        .child(format!("{:.1} ms", phase.duration_ms)),
                ),
        )
        .when_some(phase.error.clone(), |el, err| {
            el.child(
                div()
                    .p(px(8.0))
                    .rounded(px(4.0))
                    .border_1()
                    .border_color(p.bad)
                    .bg(p.bad_soft)
                    .text_size(px(12.0))
                    .text_color(p.bad)
                    .child(format!("Error: {err}")),
            )
        })
        .when(!phase.changes.is_empty(), |el| {
            el.child(
                v_flex()
                    .gap(px(4.0))
                    .child(
                        div()
                            .text_size(px(11.0))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(p.muted)
                            .child("Environment updates"),
                    )
                    .children(phase.changes.iter().map(|ch| {
                        let is_set = ch.action == "set";
                        h_flex()
                            .gap(px(8.0))
                            .items_center()
                            .text_size(px(12.0))
                            .child(
                                div()
                                    .px(px(5.0))
                                    .py(px(1.0))
                                    .rounded(px(3.0))
                                    .bg(if is_set { p.ok_soft } else { p.bad_soft })
                                    .text_size(px(10.0))
                                    .font_weight(FontWeight::BOLD)
                                    .text_color(if is_set { p.ok } else { p.bad })
                                    .child(if is_set { "SET" } else { "UNSET" }),
                            )
                            .child(
                                div()
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(p.info)
                                    .child(ch.key.clone()),
                            )
                            .child(
                                div()
                                    .text_color(p.ink_2)
                                    .child(if !is_set {
                                        "Removed".to_string()
                                    } else if ch.secret {
                                        "Encrypted secret (••••••••)".to_string()
                                    } else {
                                        ch.value_preview.clone().unwrap_or_default()
                                    }),
                            )
                    })),
            )
        })
        .when(!phase.logs.is_empty(), |el| {
            el.child(
                v_flex()
                    .gap(px(4.0))
                    .child(
                        div()
                            .text_size(px(11.0))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(p.muted)
                            .child("Console"),
                    )
                    .children(phase.logs.iter().map(|log| {
                        let lvl_color = match log.level.as_str() {
                            "error" => p.bad,
                            "warn" => p.warn,
                            _ => p.muted,
                        };
                        h_flex()
                            .gap(px(8.0))
                            .text_size(px(12.0))
                            .child(
                                div()
                                    .w(px(42.0))
                                    .flex_none()
                                    .font_weight(FontWeight::BOLD)
                                    .text_color(lvl_color)
                                    .child(log.level.clone()),
                            )
                            .child(div().text_color(p.ink).child(log.message.clone()))
                    })),
            )
        })
        .when(
            phase.error.is_none() && phase.changes.is_empty() && phase.logs.is_empty(),
            |el| {
                el.child(
                    div()
                        .text_size(px(12.0))
                        .text_color(p.muted)
                        .child("Ran with no variable updates or console output."),
                )
            },
        )
}

fn count_collection_requests(col: &Collection) -> usize {
    col.requests.len() + col.folders.iter().map(count_folder_requests).sum::<usize>()
}

fn count_folder_requests(folder: &CollectionFolder) -> usize {
    folder.requests.len()
        + folder
            .folders
            .iter()
            .map(count_folder_requests)
            .sum::<usize>()
}

fn request_matches(req: &RequestDefinition, term: &str) -> bool {
    if term.is_empty() {
        return true;
    }
    req.name.to_lowercase().contains(term)
        || req.method.as_str().to_lowercase().contains(term)
        || req.url.to_lowercase().contains(term)
}
