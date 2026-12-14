use crate::app::{PerseidApp, ReportExportFormat, Section, SeqInspectorTab};
use crate::theme::PerseidPalette;
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::checkbox::Checkbox;
use gpui_kit::component::input::Input;
use gpui_kit::component::{Icon, IconName, Sizable as _, h_flex, v_flex};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use perseid_core::http_engine::pretty_format_body;
use perseid_core::sequence::{ParsedSequenceStep, StepReport, parse_step};
use perseid_core::storage::clear_run_reports;

impl PerseidApp {
    pub fn render_sequences_view(
        &self,
        p: PerseidPalette,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let selected_seq = self
            .selected_sequence_id
            .as_deref()
            .and_then(|id| self.workspace.sequences.iter().find(|s| s.id == id))
            .cloned();

        let parsed_steps: Vec<ParsedSequenceStep> = selected_seq
            .as_ref()
            .map(|seq| seq.steps.iter().filter_map(parse_step).collect())
            .unwrap_or_default();

        // Active run report for this sequence (latest live run or most recent saved report)
        let active_report = selected_seq.as_ref().and_then(|seq| {
            self.seq_last_report
                .as_ref()
                .filter(|r| r.sequence_id == seq.id)
                .or_else(|| self.run_reports.iter().find(|r| r.sequence_id == seq.id))
                .cloned()
        });

        let active_step_pair: Option<(usize, ParsedSequenceStep)> =
            self.active_step_id.as_deref().and_then(|sid| {
                parsed_steps
                    .iter()
                    .enumerate()
                    .find(|(_, st)| st.id == sid)
                    .map(|(i, st)| (i, st.clone()))
            });

        let active_step_report: Option<StepReport> =
            active_step_pair.as_ref().and_then(|(_, st)| {
                active_report
                    .as_ref()
                    .and_then(|rep| rep.steps.iter().find(|sr| sr.step_id == st.id).cloned())
            });

        let drawer_el = if let (Some(seq), Some((step_idx, step))) =
            (selected_seq.as_ref(), active_step_pair.clone())
        {
            Some(self.render_sequence_step_drawer(
                &seq.id,
                step_idx,
                parsed_steps.len(),
                step,
                active_step_report,
                p,
                cx,
            ))
        } else {
            None
        };

        h_flex()
            .size_full()
            .overflow_hidden()
            .child(self.render_sequences_sidebar(p, cx))
            .child(
                // Center Workflow Canvas
                v_flex()
                    .flex_1()
                    .min_w_0()
                    .h_full()
                    .overflow_hidden()
                    .bg(p.paper)
                    .child(if let Some(seq) = selected_seq {
                        let del_sid = seq.id.clone();
                        let total_assertions: usize =
                            parsed_steps.iter().map(|s| s.assertions.len()).sum();
                        let total_extractions: usize =
                            parsed_steps.iter().map(|s| s.extractions.len()).sum();

                        v_flex()
                            .size_full()
                            .child(
                                // Sequence Header Bar
                                h_flex()
                                    .flex_none()
                                    .h(px(56.0))
                                    .px(px(16.0))
                                    .gap(px(12.0))
                                    .items_center()
                                    .justify_between()
                                    .border_b_1()
                                    .border_color(p.rule)
                                    .bg(p.paper_2)
                                    .child(
                                        h_flex()
                                            .items_center()
                                            .gap(px(10.0))
                                            .child(
                                                div()
                                                    .w(px(260.0))
                                                    .child(Input::new(&self.seq_name_input).small()),
                                            )
                                            .child(
                                                div()
                                                    .px(px(8.0))
                                                    .py(px(3.0))
                                                    .rounded(px(4.0))
                                                    .border_1()
                                                    .border_color(p.rule)
                                                    .bg(p.paper)
                                                    .text_size(px(11.5))
                                                    .text_color(p.muted)
                                                    .child(format!(
                                                        "{} steps",
                                                        parsed_steps.len()
                                                    )),
                                            )
                                            .when_some(active_report.as_ref(), |el, rep| {
                                                let ok = rep.status == "passed";
                                                el.child(
                                                    div()
                                                        .px(px(8.0))
                                                        .py(px(3.0))
                                                        .rounded(px(4.0))
                                                        .bg(if ok { p.ok_soft } else { p.bad_soft })
                                                        .text_size(px(11.0))
                                                        .font_weight(FontWeight::BOLD)
                                                        .text_color(if ok { p.ok } else { p.bad })
                                                        .child(format!(
                                                            "{} · {:.0} ms",
                                                            if ok { "PASSED" } else { "FAILED" },
                                                            rep.duration_ms
                                                        )),
                                                )
                                            }),
                                    )
                                    .child(
                                        h_flex()
                                            .gap(px(10.0))
                                            .items_center()
                                            .child(
                                                Button::new("run-seq")
                                                    .small()
                                                    .primary()
                                                    .icon(IconName::Play)
                                                    .label(if self.running_sequence {
                                                        "Running…"
                                                    } else {
                                                        "Run sequence"
                                                    })
                                                    .on_click(cx.listener(|this, _, window, cx| {
                                                        this.run_selected_sequence(window, cx);
                                                    })),
                                            )
                                            .child(
                                                Button::new("open-reports-btn")
                                                    .small()
                                                    .secondary()
                                                    .label("View Reports")
                                                    .on_click(cx.listener(|this, _, _, cx| {
                                                        this.section = Section::Reports;
                                                        cx.notify();
                                                    })),
                                            )
                                            .child(
                                                Button::new("del-seq")
                                                    .small()
                                                    .danger()
                                                    .label("Delete")
                                                    .on_click(cx.listener(
                                                        move |this, _, window, cx| {
                                                            this.workspace
                                                                .sequences
                                                                .retain(|s| s.id != del_sid);
                                                            this.selected_sequence_id = this
                                                                .workspace
                                                                .sequences
                                                                .first()
                                                                .map(|s| s.id.clone());
                                                            this.active_step_id = None;
                                                            this.seq_last_report = None;
                                                            this.dirty = true;
                                                            this.sync_sequence_name_input(
                                                                window, cx,
                                                            );
                                                            cx.notify();
                                                        },
                                                    )),
                                            ),
                                    ),
                            )
                            .child(
                                // Horizontal Visual Workflow Canvas
                                v_flex()
                                    .flex_1()
                                    .min_h_0()
                                    .w_full()
                                    .bg(p.paper)
                                    .justify_between()
                                    .child(
                                        div()
                                            .id("seq-flow-scroll")
                                            .flex_1()
                                            .w_full()
                                            .overflow_x_scroll()
                                            .flex()
                                            .items_center()
                                            .px(px(28.0))
                                            .py(px(24.0))
                                            .child(
                                                h_flex()
                                                    .items_center()
                                                    .gap(px(0.0))
                                                    // Start Node + flush right port
                                                    .child(
                                                        h_flex()
                                                            .flex_none()
                                                            .items_center()
                                                            .child(
                                                                h_flex()
                                                                    .flex_none()
                                                                    .h(px(42.0))
                                                                    .px(px(16.0))
                                                                    .gap(px(8.0))
                                                                    .items_center()
                                                                    .rounded(px(999.0))
                                                                    .border_1()
                                                                    .border_color(
                                                                        if self.running_sequence {
                                                                            p.accent
                                                                        } else {
                                                                            p.rule_2
                                                                        },
                                                                    )
                                                                    .bg(if self.running_sequence {
                                                                        p.accent_soft
                                                                    } else {
                                                                        p.paper_2
                                                                    })
                                                                    .child(
                                                                        Icon::new(IconName::Play)
                                                                            .size(px(13.0))
                                                                            .text_color(p.accent),
                                                                    )
                                                                    .child(
                                                                        div()
                                                                            .text_size(px(12.5))
                                                                            .font_weight(
                                                                                FontWeight::BOLD,
                                                                            )
                                                                            .text_color(p.ink)
                                                                            .child("Start"),
                                                                    ),
                                                            )
                                                            .child(render_port_dot(
                                                                if self.running_sequence {
                                                                    p.accent
                                                                } else {
                                                                    p.rule_2
                                                                },
                                                                p,
                                                                true,
                                                            )),
                                                    )
                                                    // Ordered Step Nodes + Flush Connectors
                                                    .children(parsed_steps.iter().enumerate().map(
                                                        |(idx, step)| {
                                                            let step_report = active_report
                                                                .as_ref()
                                                                .and_then(|r| {
                                                                    r.steps.iter().find(|sr| {
                                                                        sr.step_id == step.id
                                                                    })
                                                                });
                                                            let is_selected =
                                                                self.active_step_id.as_deref()
                                                                    == Some(step.id.as_str());
                                                            self.render_flow_step_node(
                                                                idx,
                                                                step,
                                                                step_report,
                                                                is_selected,
                                                                p,
                                                                cx,
                                                            )
                                                        },
                                                    ))
                                                    // Trailing Flush Connector + "+ Add step" Card
                                                    .child(render_flow_connector(p.rule_2))
                                                    .child(
                                                        h_flex()
                                                            .flex_none()
                                                            .items_center()
                                                            .child(render_port_dot(
                                                                p.rule_2, p, false,
                                                            ))
                                                            .child(
                                                                v_flex()
                                                                    .id("seq-canvas-add-step")
                                                                    .flex_none()
                                                                    .w(px(164.0))
                                                                    .h(px(116.0))
                                                                    .rounded(px(6.0))
                                                                    .border_1()
                                                                    .border_color(p.rule_2)
                                                                    .bg(p.paper_2)
                                                                    .items_center()
                                                                    .justify_center()
                                                                    .gap(px(8.0))
                                                                    .cursor_pointer()
                                                                    .hover(|s| {
                                                                        s.border_color(p.accent)
                                                                            .bg(p.accent_soft)
                                                                    })
                                                                    .on_click(cx.listener(
                                                                        |this, _, window, cx| {
                                                                            this.add_sequence_step(
                                                                                window, cx,
                                                                            );
                                                                        },
                                                                    ))
                                                                    .child(
                                                                        div()
                                                                            .size(px(30.0))
                                                                            .rounded(px(999.0))
                                                                            .bg(p.paper_3)
                                                                            .border_1()
                                                                            .border_color(p.rule_2)
                                                                            .flex()
                                                                            .items_center()
                                                                            .justify_center()
                                                                            .child(
                                                                                Icon::new(
                                                                                    IconName::Plus,
                                                                                )
                                                                                .size(px(15.0))
                                                                                .text_color(
                                                                                    p.accent,
                                                                                ),
                                                                            ),
                                                                    )
                                                                    .child(
                                                                        div()
                                                                            .text_size(px(12.5))
                                                                            .font_weight(
                                                                                FontWeight::SEMIBOLD,
                                                                            )
                                                                            .text_color(p.ink)
                                                                            .child("Add step"),
                                                                    ),
                                                            ),
                                                    ),
                                            ),
                                    )
                                    .child(
                                        // Bottom workflow summary bar
                                        h_flex()
                                            .flex_none()
                                            .h(px(38.0))
                                            .px(px(16.0))
                                            .items_center()
                                            .justify_between()
                                            .border_t_1()
                                            .border_color(p.rule)
                                            .bg(p.paper_2)
                                            .child(
                                                div()
                                                    .text_size(px(11.5))
                                                    .text_color(p.muted)
                                                    .child(if parsed_steps.is_empty() {
                                                        "Click \"Add step\" on the canvas to add your first request step."
                                                    } else if self.active_step_id.is_none() {
                                                        "Click any step box to configure Request, Flow, Extractions, and Assertions in the right drawer."
                                                    } else {
                                                        "Editing step in the right inspector drawer · Changes save with Ctrl+S."
                                                    }),
                                            )
                                            .child(
                                                div()
                                                    .text_size(px(11.5))
                                                    .text_color(p.muted)
                                                    .child(format!(
                                                        "{} steps · {} vars · {} assertions",
                                                        parsed_steps.len(),
                                                        total_extractions,
                                                        total_assertions
                                                    )),
                                            ),
                                    ),
                            )
                            .into_any_element()
                    } else {
                        v_flex()
                            .size_full()
                            .items_center()
                            .justify_center()
                            .gap(px(12.0))
                            .p(px(24.0))
                            .child(
                                div()
                                    .text_size(px(16.0))
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(p.ink)
                                    .child("Sequential API Testing"),
                            )
                            .child(
                                div()
                                    .text_size(px(13.0))
                                    .text_color(p.muted)
                                    .child("Chain saved requests visually, extract variables across steps, configure delays & retries, and assert responses."),
                            )
                            .child(
                                Button::new("create-first-seq")
                                    .primary()
                                    .label("+ Create sequence")
                                    .on_click(cx.listener(|this, _, window, cx| {
                                        this.create_new_sequence(window, cx);
                                    })),
                            )
                            .into_any_element()
                    }),
            )
            .when_some(drawer_el, |el, drawer| el.child(drawer))
    }

    fn render_sequences_sidebar(
        &self,
        p: PerseidPalette,
        cx: &mut Context<Self>,
    ) -> impl IntoElement + use<> {
        v_flex()
            .w(px(268.0))
            .h_full()
            .flex_none()
            .bg(p.paper_2)
            .border_r_1()
            .border_color(p.rule)
            .child(
                h_flex()
                    .h(px(46.0))
                    .px(px(12.0))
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
                            .child("Sequences"),
                    )
                    .child(
                        Button::new("add-seq")
                            .small()
                            .primary()
                            .label("+ Sequence")
                            .on_click(cx.listener(|this, _, window, cx| {
                                this.create_new_sequence(window, cx);
                            })),
                    ),
            )
            .child(
                div()
                    .id("seq-list-scroll")
                    .flex_1()
                    .overflow_y_scroll()
                    .p(px(8.0))
                    .child(v_flex().gap(px(4.0)).children(
                        self.workspace.sequences.iter().map(|seq| {
                            let sid = seq.id.clone();
                            let sel = self.selected_sequence_id.as_deref() == Some(sid.as_str());
                            let last_rep =
                                self.run_reports.iter().find(|r| r.sequence_id == seq.id);
                            h_flex()
                                .id(SharedString::from(format!("seq-item-{sid}")))
                                .relative()
                                .h(px(38.0))
                                .px(px(10.0))
                                .gap(px(8.0))
                                .rounded(px(4.0))
                                .items_center()
                                .justify_between()
                                .cursor_pointer()
                                .bg(if sel {
                                    p.accent_soft
                                } else {
                                    gpui_kit::transparent_black()
                                })
                                .hover(|s| if sel { s } else { s.bg(p.paper_3) })
                                .on_click(cx.listener(move |this, _, window, cx| {
                                    this.selected_sequence_id = Some(sid.clone());
                                    this.active_step_id = None;
                                    this.seq_last_report = this
                                        .run_reports
                                        .iter()
                                        .find(|r| r.sequence_id == sid)
                                        .cloned();
                                    this.sync_sequence_name_input(window, cx);
                                    cx.notify();
                                }))
                                .when(sel, |el| {
                                    el.child(
                                        div()
                                            .absolute()
                                            .left_0()
                                            .top(px(5.0))
                                            .bottom(px(5.0))
                                            .w(px(2.5))
                                            .rounded(px(2.0))
                                            .bg(p.accent),
                                    )
                                })
                                .child(
                                    v_flex()
                                        .flex_1()
                                        .min_w_0()
                                        .child(
                                            div()
                                                .text_size(px(12.5))
                                                .font_weight(if sel {
                                                    FontWeight::SEMIBOLD
                                                } else {
                                                    FontWeight::MEDIUM
                                                })
                                                .text_color(if sel { p.ink } else { p.ink_2 })
                                                .truncate()
                                                .child(seq.name.clone()),
                                        )
                                        .child(
                                            div()
                                                .text_size(px(10.5))
                                                .text_color(p.muted)
                                                .child(format!("{} steps", seq.steps.len())),
                                        ),
                                )
                                .when_some(last_rep, |el, rep| {
                                    let ok = rep.status == "passed";
                                    el.child(
                                        div()
                                            .size(px(8.0))
                                            .flex_none()
                                            .rounded(px(999.0))
                                            .bg(if ok { p.ok } else { p.bad }),
                                    )
                                })
                        }),
                    )),
            )
    }

    fn render_flow_step_node(
        &self,
        idx: usize,
        step: &ParsedSequenceStep,
        step_report: Option<&StepReport>,
        is_selected: bool,
        p: PerseidPalette,
        cx: &mut Context<Self>,
    ) -> impl IntoElement + use<> {
        let req_opt = self.workspace.find_request(&step.request_id);
        let step_id = step.id.clone();
        let failed_in_report = step_report.is_some_and(|r| r.status == "failed");
        let passed_in_report = step_report.is_some_and(|r| r.status == "passed");

        let conn_color = if self.running_sequence {
            p.accent
        } else if passed_in_report {
            p.ok
        } else if failed_in_report {
            p.bad
        } else {
            p.rule_2
        };

        let card_border = if is_selected {
            p.accent
        } else if failed_in_report {
            p.bad
        } else if passed_in_report {
            p.ok
        } else {
            p.rule_2
        };

        let mut chips: Vec<(String, Hsla, Hsla)> = Vec::new();
        if step.delay_ms > 0 {
            chips.push((format!("wait {}ms", step.delay_ms), p.info, p.info_soft));
        }
        if step.retry_count > 0 {
            chips.push((format!("retry ×{}", step.retry_count), p.warn, p.warn_soft));
        }
        if step.continue_on_failure {
            chips.push(("continue".to_string(), p.muted, p.paper_3));
        }
        if !step.extractions.is_empty() {
            chips.push((
                format!("{} var", step.extractions.len()),
                p.accent,
                p.accent_soft,
            ));
        }
        if !step.assertions.is_empty() {
            chips.push((
                format!("{} check", step.assertions.len()),
                p.ok,
                p.ok_soft,
            ));
        }

        // Everything sits in one `items_center()` horizontal flex chain so the connector line,
        // arrow head, left port dot, step card, and right port dot align flush at exact vertical center!
        h_flex()
            .flex_none()
            .items_center()
            .gap(px(0.0))
            .child(render_flow_connector(conn_color))
            .child(render_port_dot(card_border, p, false))
            .child(
                v_flex()
                    .id(SharedString::from(format!("seq-node-{step_id}")))
                    .flex_none()
                    .w(px(236.0))
                    .min_h(px(116.0))
                    .p(px(12.0))
                    .gap(px(8.0))
                    .rounded(px(6.0))
                    .border_1()
                    .border_color(card_border)
                    .bg(if is_selected { p.paper_3 } else { p.paper_2 })
                    .cursor_pointer()
                    .hover(|s| {
                        if is_selected {
                            s
                        } else {
                            s.border_color(p.accent)
                        }
                    })
                    .on_click(cx.listener(move |this, _, window, cx| {
                        if failed_in_report {
                            this.seq_inspector_tab = SeqInspectorTab::Result;
                        }
                        this.select_sequence_step(step_id.clone(), window, cx);
                    }))
                    // Top Row: Index + HTTP Method + Status/Duration
                    .child(
                        h_flex()
                            .items_center()
                            .justify_between()
                            .gap(px(6.0))
                            .child(
                                h_flex()
                                    .items_center()
                                    .gap(px(6.0))
                                    .child(
                                        div()
                                            .px(px(6.0))
                                            .py(px(2.0))
                                            .rounded(px(4.0))
                                            .bg(if is_selected {
                                                p.accent
                                            } else {
                                                p.paper_3
                                            })
                                            .text_size(px(10.5))
                                            .font_weight(FontWeight::BOLD)
                                            .text_color(if is_selected {
                                                p.accent_ink
                                            } else {
                                                p.ink_2
                                            })
                                            .child(format!("{:02}", idx + 1)),
                                    )
                                    .child(if let Some(req) = req_opt {
                                        div()
                                            .text_size(px(11.0))
                                            .font_weight(FontWeight::BOLD)
                                            .text_color(p.method_color(req.method))
                                            .child(req.method.short_label())
                                    } else {
                                        div()
                                            .text_size(px(11.0))
                                            .font_weight(FontWeight::BOLD)
                                            .text_color(p.bad)
                                            .child("MISSING")
                                    }),
                            )
                            .when_some(step_report, |el, sr| {
                                let ok = sr.status == "passed";
                                el.child(
                                    h_flex()
                                        .items_center()
                                        .gap(px(5.0))
                                        .child(
                                            div()
                                                .text_size(px(10.5))
                                                .text_color(p.muted)
                                                .child(format!("{:.0}ms", sr.duration_ms)),
                                        )
                                        .child(
                                            div()
                                                .size(px(18.0))
                                                .rounded(px(999.0))
                                                .bg(if ok { p.ok_soft } else { p.bad_soft })
                                                .flex()
                                                .items_center()
                                                .justify_center()
                                                .child(
                                                    Icon::new(if ok {
                                                        IconName::Check
                                                    } else {
                                                        IconName::Close
                                                    })
                                                    .size(px(11.0))
                                                    .text_color(if ok { p.ok } else { p.bad }),
                                                ),
                                        ),
                                )
                            }),
                    )
                    // Middle: Request Title + URL
                    .child(
                        v_flex()
                            .gap(px(3.0))
                            .child(
                                div()
                                    .text_size(px(13.0))
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(p.ink)
                                    .truncate()
                                    .child(
                                        req_opt
                                            .map(|r| r.name.clone())
                                            .unwrap_or_else(|| "Missing request".to_string()),
                                    ),
                            )
                            .child(
                                div()
                                    .text_size(px(11.0))
                                    .text_color(p.muted)
                                    .truncate()
                                    .child(
                                        req_opt
                                            .map(|r| r.url.clone())
                                            .unwrap_or_else(|| {
                                                "Select a target request".to_string()
                                            }),
                                    ),
                            ),
                    )
                    // Bottom Chips
                    .child(if chips.is_empty() {
                        div()
                            .text_size(px(11.0))
                            .text_color(p.muted)
                            .child("Click to edit")
                            .into_any_element()
                    } else {
                        h_flex()
                            .flex_wrap()
                            .gap(px(5.0))
                            .children(chips.into_iter().map(|(label, fg, bg)| {
                                div()
                                    .px(px(6.0))
                                    .py(px(2.0))
                                    .rounded(px(4.0))
                                    .bg(bg)
                                    .text_size(px(10.5))
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(fg)
                                    .child(label)
                            }))
                            .into_any_element()
                    }),
            )
            .child(render_port_dot(card_border, p, true))
    }

    /// Right-side 400px Step Inspector Drawer matching `src/renderer/src/SequencesView.tsx`.
    #[allow(clippy::too_many_arguments)]
    fn render_sequence_step_drawer(
        &self,
        seq_id: &str,
        step_idx: usize,
        step_count: usize,
        step: ParsedSequenceStep,
        step_report: Option<StepReport>,
        p: PerseidPalette,
        cx: &mut Context<Self>,
    ) -> impl IntoElement + use<> {
        let req_opt = self.workspace.find_request(&step.request_id);
        let step_title = req_opt
            .map(|r| r.name.clone())
            .unwrap_or_else(|| "Configure Step".to_string());
        let all_requests = self.workspace.flatten_requests();
        let has_report = step_report.is_some();

        let sid_prev = seq_id.to_string();
        let sid_next = seq_id.to_string();
        let sid_del = seq_id.to_string();

        let tabs: Vec<(SeqInspectorTab, String, Option<bool>)> = {
            let mut list = vec![
                (SeqInspectorTab::General, "Request & Flow".to_string(), None),
                (
                    SeqInspectorTab::Extract,
                    format!("Extract ({})", step.extractions.len()),
                    None,
                ),
                (
                    SeqInspectorTab::Assert,
                    format!("Assert ({})", step.assertions.len()),
                    None,
                ),
            ];
            if let Some(ref rep) = step_report {
                list.push((
                    SeqInspectorTab::Result,
                    "Result".to_string(),
                    Some(rep.status == "passed"),
                ));
            }
            list
        };

        let active_tab = if self.seq_inspector_tab == SeqInspectorTab::Result && !has_report {
            SeqInspectorTab::General
        } else {
            self.seq_inspector_tab
        };

        v_flex()
            .w(px(400.0))
            .h_full()
            .flex_none()
            .overflow_hidden()
            .border_l_1()
            .border_color(p.rule)
            .bg(p.paper_2)
            .child(
                // Drawer Header with crisp visible arrow/delete/close icon buttons
                h_flex()
                    .flex_none()
                    .h(px(56.0))
                    .px(px(14.0))
                    .gap(px(10.0))
                    .items_center()
                    .justify_between()
                    .border_b_1()
                    .border_color(p.rule)
                    .child(
                        h_flex()
                            .flex_1()
                            .min_w_0()
                            .items_center()
                            .gap(px(8.0))
                            .child(
                                div()
                                    .px(px(7.0))
                                    .py(px(2.5))
                                    .rounded(px(4.0))
                                    .bg(p.accent_soft)
                                    .text_size(px(11.0))
                                    .font_weight(FontWeight::BOLD)
                                    .text_color(p.accent)
                                    .child(format!("{:02}", step_idx + 1)),
                            )
                            .child(
                                div()
                                    .flex_1()
                                    .min_w_0()
                                    .text_size(px(13.0))
                                    .font_weight(FontWeight::BOLD)
                                    .text_color(p.ink)
                                    .truncate()
                                    .child(step_title),
                            ),
                    )
                    .child(
                        h_flex()
                            .flex_none()
                            .gap(px(6.0))
                            .items_center()
                            .when(step_idx > 0, |el| {
                                el.child(
                                    div()
                                        .id("drawer-step-left")
                                        .size(px(28.0))
                                        .rounded(px(5.0))
                                        .bg(p.paper_3)
                                        .border_1()
                                        .border_color(p.rule_2)
                                        .flex()
                                        .items_center()
                                        .justify_center()
                                        .cursor_pointer()
                                        .hover(|s| s.border_color(p.accent).bg(p.accent_soft))
                                        .on_click(cx.listener(move |this, _, _, cx| {
                                            if let Some(s) = this
                                                .workspace
                                                .sequences
                                                .iter_mut()
                                                .find(|s| s.id == sid_prev)
                                            {
                                                if step_idx > 0 && step_idx < s.steps.len() {
                                                    s.steps.swap(step_idx - 1, step_idx);
                                                    this.dirty = true;
                                                    cx.notify();
                                                }
                                            }
                                        }))
                                        .child(
                                            Icon::new(IconName::ArrowLeft)
                                                .size(px(14.0))
                                                .text_color(p.ink),
                                        ),
                                )
                            })
                            .when(step_idx + 1 < step_count, |el| {
                                el.child(
                                    div()
                                        .id("drawer-step-right")
                                        .size(px(28.0))
                                        .rounded(px(5.0))
                                        .bg(p.paper_3)
                                        .border_1()
                                        .border_color(p.rule_2)
                                        .flex()
                                        .items_center()
                                        .justify_center()
                                        .cursor_pointer()
                                        .hover(|s| s.border_color(p.accent).bg(p.accent_soft))
                                        .on_click(cx.listener(move |this, _, _, cx| {
                                            if let Some(s) = this
                                                .workspace
                                                .sequences
                                                .iter_mut()
                                                .find(|s| s.id == sid_next)
                                            {
                                                if step_idx + 1 < s.steps.len() {
                                                    s.steps.swap(step_idx, step_idx + 1);
                                                    this.dirty = true;
                                                    cx.notify();
                                                }
                                            }
                                        }))
                                        .child(
                                            Icon::new(IconName::ArrowRight)
                                                .size(px(14.0))
                                                .text_color(p.ink),
                                        ),
                                )
                            })
                            .child(
                                div()
                                    .id("drawer-step-del")
                                    .size(px(28.0))
                                    .rounded(px(5.0))
                                    .bg(p.bad_soft)
                                    .border_1()
                                    .border_color(p.bad)
                                    .flex()
                                    .items_center()
                                    .justify_center()
                                    .cursor_pointer()
                                    .hover(|s| s.bg(p.bad))
                                    .on_click(cx.listener(move |this, _, _, cx| {
                                        if let Some(s) = this
                                            .workspace
                                            .sequences
                                            .iter_mut()
                                            .find(|s| s.id == sid_del)
                                        {
                                            if step_idx < s.steps.len() {
                                                s.steps.remove(step_idx);
                                                this.active_step_id = None;
                                                this.dirty = true;
                                                cx.notify();
                                            }
                                        }
                                    }))
                                    .child(
                                        Icon::new(IconName::Delete)
                                            .size(px(14.0))
                                            .text_color(p.bad),
                                    ),
                            )
                            .child(
                                div()
                                    .id("drawer-close-btn")
                                    .size(px(28.0))
                                    .rounded(px(5.0))
                                    .bg(p.paper_3)
                                    .border_1()
                                    .border_color(p.rule_2)
                                    .flex()
                                    .items_center()
                                    .justify_center()
                                    .cursor_pointer()
                                    .hover(|s| s.border_color(p.muted).bg(p.paper))
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.active_step_id = None;
                                        cx.notify();
                                    }))
                                    .child(
                                        Icon::new(IconName::Close)
                                            .size(px(14.0))
                                            .text_color(p.ink),
                                    ),
                            ),
                    ),
            )
            .child(
                // Underline Tabs Strip
                h_flex()
                    .flex_none()
                    .h(px(40.0))
                    .px(px(14.0))
                    .gap(px(16.0))
                    .items_stretch()
                    .border_b_1()
                    .border_color(p.rule)
                    .bg(p.paper)
                    .children(tabs.into_iter().map(|(tab, label, status_dot)| {
                        let sel = active_tab == tab;
                        h_flex()
                            .id(SharedString::from(format!("seq-insp-tab-{label}")))
                            .relative()
                            .h_full()
                            .items_center()
                            .gap(px(5.0))
                            .cursor_pointer()
                            .text_size(px(12.0))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(if sel { p.ink } else { p.muted })
                            .hover(|s| s.text_color(p.ink))
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.seq_inspector_tab = tab;
                                cx.notify();
                            }))
                            .when(sel, |el| {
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
                            .when_some(status_dot, |el, ok| {
                                el.child(
                                    div()
                                        .size(px(7.0))
                                        .rounded(px(999.0))
                                        .bg(if ok { p.ok } else { p.bad }),
                                )
                            })
                            .child(label)
                    })),
            )
            .child(
                // Drawer Tab Body
                div()
                    .id("seq-drawer-body-scroll")
                    .flex_1()
                    .min_h_0()
                    .overflow_y_scroll()
                    .p(px(14.0))
                    .child(match active_tab {
                        SeqInspectorTab::General => self
                            .render_drawer_general_tab(&step, &all_requests, p, cx)
                            .into_any_element(),
                        SeqInspectorTab::Extract => self
                            .render_drawer_extract_tab(&step, p, cx)
                            .into_any_element(),
                        SeqInspectorTab::Assert => self
                            .render_drawer_assert_tab(&step, p, cx)
                            .into_any_element(),
                        SeqInspectorTab::Result => self
                            .render_drawer_result_tab(step_report, p)
                            .into_any_element(),
                    }),
            )
    }

    fn render_drawer_general_tab(
        &self,
        step: &ParsedSequenceStep,
        all_requests: &[(String, perseid_core::domain::RequestDefinition)],
        p: PerseidPalette,
        cx: &mut Context<Self>,
    ) -> impl IntoElement + use<> {
        let current_req_id = step.request_id.clone();

        v_flex()
            .gap(px(16.0))
            .child(
                // Target Request Picker
                v_flex()
                    .gap(px(8.0))
                    .child(
                        div()
                            .text_size(px(11.0))
                            .font_weight(FontWeight::BOLD)
                            .text_color(p.muted)
                            .child("TARGET REQUEST"),
                    )
                    .child(
                        v_flex()
                            .gap(px(4.0))
                            .p(px(6.0))
                            .rounded(px(5.0))
                            .border_1()
                            .border_color(p.rule)
                            .bg(p.paper)
                            .children(all_requests.iter().map(|(col_path, req)| {
                                let rid = req.id.clone();
                                let sel = rid == current_req_id;
                                h_flex()
                                    .id(SharedString::from(format!("pick-req-{rid}")))
                                    .px(px(8.0))
                                    .py(px(7.0))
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
                                        let target = rid.clone();
                                        this.mutate_active_step(cx, |st| {
                                            st.request_id = target;
                                        });
                                    }))
                                    .child(
                                        div()
                                            .w(px(36.0))
                                            .flex_none()
                                            .text_size(px(10.5))
                                            .font_weight(FontWeight::BOLD)
                                            .text_color(p.method_color(req.method))
                                            .child(req.method.short_label()),
                                    )
                                    .child(
                                        v_flex()
                                            .flex_1()
                                            .min_w_0()
                                            .child(
                                                div()
                                                    .text_size(px(12.5))
                                                    .font_weight(if sel {
                                                        FontWeight::SEMIBOLD
                                                    } else {
                                                        FontWeight::MEDIUM
                                                    })
                                                    .text_color(p.ink)
                                                    .truncate()
                                                    .child(req.name.clone()),
                                            )
                                            .child(
                                                div()
                                                    .text_size(px(10.5))
                                                    .text_color(p.muted)
                                                    .truncate()
                                                    .child(col_path.clone()),
                                            ),
                                    )
                                    .when(sel, |el| {
                                        el.child(
                                            Icon::new(IconName::Check)
                                                .size(px(13.0))
                                                .text_color(p.accent),
                                        )
                                    })
                            })),
                    ),
            )
            .child(
                // Flow Control Section
                v_flex()
                    .gap(px(12.0))
                    .p(px(12.0))
                    .rounded(px(5.0))
                    .border_1()
                    .border_color(p.rule)
                    .bg(p.paper)
                    .child(
                        div()
                            .text_size(px(11.0))
                            .font_weight(FontWeight::BOLD)
                            .text_color(p.muted)
                            .child("FLOW CONTROL"),
                    )
                    .child(
                        v_flex()
                            .gap(px(5.0))
                            .child(
                                div()
                                    .text_size(px(12.0))
                                    .text_color(p.ink_2)
                                    .child("Delay before step (ms)"),
                            )
                            .child(Input::new(&self.step_delay_input).small()),
                    )
                    .child(
                        v_flex()
                            .gap(px(5.0))
                            .child(
                                div()
                                    .text_size(px(12.0))
                                    .text_color(p.ink_2)
                                    .child("Retry on failure (0–10)"),
                            )
                            .child(Input::new(&self.step_retry_input).small()),
                    )
                    .child(
                        Checkbox::new("step-continue-fail")
                            .label("Continue sequence if this step fails")
                            .checked(step.continue_on_failure)
                            .on_change(cx.listener(|this, checked, _, cx| {
                                let val = *checked;
                                this.mutate_active_step(cx, |st| {
                                    st.continue_on_failure = val;
                                });
                            })),
                    ),
            )
    }

    fn render_drawer_extract_tab(
        &self,
        step: &ParsedSequenceStep,
        p: PerseidPalette,
        cx: &mut Context<Self>,
    ) -> impl IntoElement + use<> {
        v_flex()
            .gap(px(12.0))
            .child(
                h_flex()
                    .items_center()
                    .justify_between()
                    .gap(px(10.0))
                    .child(
                        div()
                            .text_size(px(12.0))
                            .text_color(p.muted)
                            .child("Save values for later steps"),
                    )
                    .child(
                        Button::new("add-step-ext")
                            .small()
                            .primary()
                            .label("+ Add extraction")
                            .on_click(cx.listener(|this, _, window, cx| {
                                this.add_step_extraction(window, cx);
                            })),
                    ),
            )
            .when(step.extractions.is_empty(), |el| {
                el.child(
                    div()
                        .p(px(14.0))
                        .rounded(px(5.0))
                        .border_1()
                        .border_color(p.rule)
                        .bg(p.paper)
                        .text_size(px(12.0))
                        .text_color(p.muted)
                        .child("No extractions yet. Add one to capture a JSON field or response header as {{variable}}."),
                )
            })
            .children(step.extractions.iter().map(|ext| {
                let eid = ext.id.clone();
                let eid_src = eid.clone();
                let eid_sec = eid.clone();
                let eid_rm = eid.clone();
                let is_json = ext.source != "header";
                let var_preview = ext.variable.clone();
                let pair = self.step_field_inputs.get(&eid).cloned();

                v_flex()
                    .p(px(12.0))
                    .gap(px(10.0))
                    .rounded(px(5.0))
                    .border_1()
                    .border_color(p.rule)
                    .bg(p.paper)
                    .child(
                        h_flex()
                            .items_center()
                            .justify_between()
                            .gap(px(8.0))
                            .child(
                                h_flex()
                                    .gap(px(6.0))
                                    .child(
                                        Button::new(SharedString::from(format!("ext-json-{eid}")))
                                            .small()
                                            .label("JSON")
                                            .when(is_json, |b| b.primary())
                                            .when(!is_json, |b| b.secondary())
                                            .on_click(cx.listener({
                                                let id = eid_src.clone();
                                                move |this, _, _, cx| {
                                                    this.mutate_active_step(cx, |st| {
                                                        if let Some(e) = st
                                                            .extractions
                                                            .iter_mut()
                                                            .find(|e| e.id == id)
                                                        {
                                                            e.source = "json".to_string();
                                                        }
                                                    });
                                                }
                                            })),
                                    )
                                    .child(
                                        Button::new(SharedString::from(format!("ext-hdr-{eid}")))
                                            .small()
                                            .label("Header")
                                            .when(!is_json, |b| b.primary())
                                            .when(is_json, |b| b.secondary())
                                            .on_click(cx.listener(move |this, _, _, cx| {
                                                this.mutate_active_step(cx, |st| {
                                                    if let Some(e) = st
                                                        .extractions
                                                        .iter_mut()
                                                        .find(|e| e.id == eid_src)
                                                    {
                                                        e.source = "header".to_string();
                                                    }
                                                });
                                            })),
                                    ),
                            )
                            .child(
                                div()
                                    .id(SharedString::from(format!("ext-rm-{eid}")))
                                    .size(px(28.0))
                                    .rounded(px(5.0))
                                    .bg(p.bad_soft)
                                    .border_1()
                                    .border_color(p.bad)
                                    .flex()
                                    .items_center()
                                    .justify_center()
                                    .cursor_pointer()
                                    .hover(|s| s.bg(p.bad))
                                    .on_click(cx.listener(move |this, _, _, cx| {
                                        this.mutate_active_step(cx, |st| {
                                            st.extractions.retain(|e| e.id != eid_rm);
                                        });
                                    }))
                                    .child(
                                        Icon::new(IconName::Close)
                                            .size(px(13.0))
                                            .text_color(p.bad),
                                    ),
                            ),
                    )
                    .when_some(pair, |el, (var_in, path_in)| {
                        el.child(
                            v_flex()
                                .gap(px(8.0))
                                .child(Input::new(&var_in).small())
                                .child(Input::new(&path_in).small()),
                        )
                    })
                    .child(
                        h_flex()
                            .items_center()
                            .justify_between()
                            .child(
                                Checkbox::new(SharedString::from(format!("ext-sec-{eid}")))
                                    .label("Redact as secret")
                                    .checked(ext.secret)
                                    .on_change(cx.listener(move |this, checked, _, cx| {
                                        let val = *checked;
                                        this.mutate_active_step(cx, |st| {
                                            if let Some(e) = st
                                                .extractions
                                                .iter_mut()
                                                .find(|e| e.id == eid_sec)
                                            {
                                                e.secret = val;
                                            }
                                        });
                                    })),
                            )
                            .child(
                                div()
                                    .text_size(px(11.0))
                                    .text_color(p.info)
                                    .child(format!("{{{{{var_preview}}}}}")),
                            ),
                    )
            }))
    }

    fn render_drawer_assert_tab(
        &self,
        step: &ParsedSequenceStep,
        p: PerseidPalette,
        cx: &mut Context<Self>,
    ) -> impl IntoElement + use<> {
        let quick_sources = [
            ("status", "+ Status"),
            ("responseTime", "+ Latency"),
            ("header", "+ Header"),
            ("body", "+ Body"),
            ("json", "+ JSON"),
        ];

        v_flex()
            .gap(px(12.0))
            .child(
                h_flex()
                    .flex_wrap()
                    .gap(px(8.0))
                    .children(quick_sources.iter().map(|&(src, label)| {
                        Button::new(SharedString::from(format!("add-assert-{src}")))
                            .small()
                            .secondary()
                            .label(label)
                            .on_click(cx.listener(move |this, _, window, cx| {
                                this.add_step_assertion(src, window, cx);
                            }))
                    })),
            )
            .when(step.assertions.is_empty(), |el| {
                el.child(
                    div()
                        .p(px(14.0))
                        .rounded(px(5.0))
                        .border_1()
                        .border_color(p.rule)
                        .bg(p.paper)
                        .text_size(px(12.0))
                        .text_color(p.muted)
                        .child("No assertions configured. Use the quick buttons above to add checks."),
                )
            })
            .children(step.assertions.iter().map(|rule| {
                let rid = rule.id.clone();
                let rid_op = rid.clone();
                let rid_rm = rid.clone();
                let src_label = match rule.source.as_str() {
                    "status" => "STATUS",
                    "responseTime" => "LATENCY (ms)",
                    "header" => "HEADER",
                    "body" => "BODY",
                    _ => "JSON PATH",
                };
                let needs_path = rule.source == "header" || rule.source == "json";
                let needs_expected = rule.operator != "exists";
                let next_op = match rule.operator.as_str() {
                    "equals" => "contains",
                    "contains" => "exists",
                    "exists" => "lessThan",
                    _ => "equals",
                };
                let pair = self.step_field_inputs.get(&rid).cloned();

                v_flex()
                    .p(px(12.0))
                    .gap(px(10.0))
                    .rounded(px(5.0))
                    .border_1()
                    .border_color(p.rule)
                    .bg(p.paper)
                    .child(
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
                                            .px(px(7.0))
                                            .py(px(3.0))
                                            .rounded(px(4.0))
                                            .bg(p.accent_soft)
                                            .text_size(px(10.5))
                                            .font_weight(FontWeight::BOLD)
                                            .text_color(p.accent)
                                            .child(src_label),
                                    )
                                    .child(
                                        Button::new(SharedString::from(format!("assert-op-{rid}")))
                                            .small()
                                            .secondary()
                                            .label(rule.operator.clone())
                                            .on_click(cx.listener(move |this, _, _, cx| {
                                                this.mutate_active_step(cx, |st| {
                                                    if let Some(a) = st
                                                        .assertions
                                                        .iter_mut()
                                                        .find(|a| a.id == rid_op)
                                                    {
                                                        a.operator = next_op.to_string();
                                                    }
                                                });
                                            })),
                                    ),
                            )
                            .child(
                                div()
                                    .id(SharedString::from(format!("assert-rm-{rid}")))
                                    .size(px(28.0))
                                    .rounded(px(5.0))
                                    .bg(p.bad_soft)
                                    .border_1()
                                    .border_color(p.bad)
                                    .flex()
                                    .items_center()
                                    .justify_center()
                                    .cursor_pointer()
                                    .hover(|s| s.bg(p.bad))
                                    .on_click(cx.listener(move |this, _, _, cx| {
                                        this.mutate_active_step(cx, |st| {
                                            st.assertions.retain(|a| a.id != rid_rm);
                                        });
                                    }))
                                    .child(
                                        Icon::new(IconName::Close)
                                            .size(px(13.0))
                                            .text_color(p.bad),
                                    ),
                            ),
                    )
                    .when_some(pair, |el, (path_in, exp_in)| {
                        el.child(
                            v_flex()
                                .gap(px(8.0))
                                .when(needs_path, |inner| inner.child(Input::new(&path_in).small()))
                                .when(needs_expected, |inner| {
                                    inner.child(Input::new(&exp_in).small())
                                }),
                        )
                    })
            }))
    }

    fn render_drawer_result_tab(
        &self,
        step_report: Option<StepReport>,
        p: PerseidPalette,
    ) -> impl IntoElement + use<> {
        let Some(rep) = step_report else {
            return div()
                .text_size(px(12.0))
                .text_color(p.muted)
                .child("Run the sequence to inspect this step's response, extractions, and assertions.")
                .into_any_element();
        };

        let ok = rep.status == "passed";
        let status_code = rep.response.as_ref().and_then(|r| r.status);

        v_flex()
            .gap(px(12.0))
            .child(
                h_flex()
                    .items_center()
                    .justify_between()
                    .p(px(10.0))
                    .rounded(px(5.0))
                    .border_1()
                    .border_color(if ok { p.ok } else { p.bad })
                    .bg(if ok { p.ok_soft } else { p.bad_soft })
                    .child(
                        div()
                            .text_size(px(12.0))
                            .font_weight(FontWeight::BOLD)
                            .text_color(if ok { p.ok } else { p.bad })
                            .child(rep.status.to_uppercase()),
                    )
                    .child(
                        div()
                            .text_size(px(11.5))
                            .text_color(p.ink_2)
                            .child(format!(
                                "{} · {:.0} ms",
                                status_code
                                    .map(|c| format!("HTTP {c}"))
                                    .unwrap_or_else(|| "No HTTP".to_string()),
                                rep.duration_ms
                            )),
                    ),
            )
            .when_some(rep.error, |el, err| {
                el.child(
                    div()
                        .p(px(10.0))
                        .rounded(px(4.0))
                        .border_1()
                        .border_color(p.bad)
                        .bg(p.bad_soft)
                        .text_size(px(11.5))
                        .text_color(p.bad)
                        .child(err),
                )
            })
            .when(!rep.assertions.is_empty(), |el| {
                el.child(
                    v_flex()
                        .gap(px(6.0))
                        .p(px(10.0))
                        .rounded(px(5.0))
                        .border_1()
                        .border_color(p.rule)
                        .bg(p.paper)
                        .child(
                            div()
                                .text_size(px(11.0))
                                .font_weight(FontWeight::BOLD)
                                .text_color(p.muted)
                                .child("ASSERTIONS"),
                        )
                        .children(rep.assertions.into_iter().map(|a| {
                            h_flex()
                                .gap(px(6.0))
                                .items_center()
                                .text_size(px(11.5))
                                .child(
                                    Icon::new(if a.passed {
                                        IconName::Check
                                    } else {
                                        IconName::Close
                                    })
                                    .size(px(12.0))
                                    .text_color(if a.passed { p.ok } else { p.bad }),
                                )
                                .child(
                                    div()
                                        .flex_1()
                                        .min_w_0()
                                        .text_color(p.ink_2)
                                        .child(a.message.unwrap_or_default()),
                                )
                        })),
                )
            })
            .when(!rep.extractions.is_empty(), |el| {
                el.child(
                    v_flex()
                        .gap(px(6.0))
                        .p(px(10.0))
                        .rounded(px(5.0))
                        .border_1()
                        .border_color(p.rule)
                        .bg(p.paper)
                        .child(
                            div()
                                .text_size(px(11.0))
                                .font_weight(FontWeight::BOLD)
                                .text_color(p.muted)
                                .child("EXTRACTIONS"),
                        )
                        .children(rep.extractions.into_iter().map(|ex| {
                            let val_txt = if ex.redacted {
                                "••••••••".to_string()
                            } else if let Some(v) = ex.value {
                                match v {
                                    serde_json::Value::String(s) => s,
                                    other => other.to_string(),
                                }
                            } else {
                                ex.message.unwrap_or_else(|| "not found".to_string())
                            };
                            h_flex()
                                .gap(px(6.0))
                                .text_size(px(11.5))
                                .child(
                                    div()
                                        .font_weight(FontWeight::BOLD)
                                        .text_color(if ex.success { p.info } else { p.bad })
                                        .child(format!("{{{{{}}}}}", ex.variable)),
                                )
                                .child(div().text_color(p.ink_2).child(format!("= {val_txt}")))
                        })),
                )
            })
            .when_some(rep.response, |el, resp| {
                let preview = pretty_format_body(&resp.body_preview);
                let clipped = if preview.chars().count() > 1200 {
                    let prefix: String = preview.chars().take(1200).collect();
                    format!("{prefix}…")
                } else {
                    preview
                };
                el.child(
                    v_flex()
                        .gap(px(6.0))
                        .child(
                            div()
                                .text_size(px(11.0))
                                .font_weight(FontWeight::BOLD)
                                .text_color(p.muted)
                                .child("RESPONSE PREVIEW"),
                        )
                        .child(
                            div()
                                .p(px(10.0))
                                .rounded(px(4.0))
                                .border_1()
                                .border_color(p.rule)
                                .bg(p.input_bg)
                                .text_size(px(11.0))
                                .text_color(p.ink_2)
                                .child(clipped),
                        ),
                )
            })
            .into_any_element()
    }

    pub fn render_reports_view(
        &self,
        p: PerseidPalette,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let selected = self
            .selected_report_id
            .as_deref()
            .and_then(|id| self.run_reports.iter().find(|r| r.id == id))
            .cloned();

        h_flex()
            .size_full()
            .child(
                v_flex()
                    .w(px(300.0))
                    .h_full()
                    .flex_none()
                    .bg(p.paper_2)
                    .border_r_1()
                    .border_color(p.rule)
                    .child(
                        h_flex()
                            .h(px(46.0))
                            .px(px(12.0))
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
                                    .child(format!("Reports ({})", self.run_reports.len())),
                            )
                            .when(!self.run_reports.is_empty(), |el| {
                                el.child(
                                    Button::new("clear-reports")
                                        .small()
                                        .danger()
                                        .label("Clear")
                                        .on_click(cx.listener(|this, _, _, cx| {
                                            let _ = clear_run_reports(&this.workspace_path);
                                            this.run_reports.clear();
                                            this.selected_report_id = None;
                                            cx.notify();
                                        })),
                                )
                            }),
                    )
                    .child(
                        div()
                            .id("reports-list-scroll")
                            .flex_1()
                            .overflow_y_scroll()
                            .p(px(8.0))
                            .child(v_flex().gap(px(4.0)).children(self.run_reports.iter().map(
                                |rep| {
                                    let rid = rep.id.clone();
                                    let sel = self.selected_report_id.as_deref()
                                        == Some(rid.as_str());
                                    let ok = rep.status == "passed";
                                    h_flex()
                                        .id(SharedString::from(format!("rep-item-{rid}")))
                                        .px(px(10.0))
                                        .py(px(8.0))
                                        .gap(px(8.0))
                                        .rounded(px(4.0))
                                        .items_center()
                                        .justify_between()
                                        .cursor_pointer()
                                        .bg(if sel {
                                            p.accent_soft
                                        } else {
                                            gpui_kit::transparent_black()
                                        })
                                        .hover(|s| if sel { s } else { s.bg(p.paper_3) })
                                        .on_click(cx.listener(move |this, _, _, cx| {
                                            this.selected_report_id = Some(rid.clone());
                                            cx.notify();
                                        }))
                                        .child(
                                            v_flex()
                                                .flex_1()
                                                .min_w_0()
                                                .child(
                                                    div()
                                                        .text_size(px(12.5))
                                                        .font_weight(FontWeight::SEMIBOLD)
                                                        .text_color(p.ink)
                                                        .truncate()
                                                        .child(rep.sequence_name.clone()),
                                                )
                                                .child(
                                                    div()
                                                        .text_size(px(10.5))
                                                        .text_color(p.muted)
                                                        .child(format!(
                                                            "{} steps · {:.0} ms",
                                                            rep.steps.len(),
                                                            rep.duration_ms
                                                        )),
                                                ),
                                        )
                                        .child(
                                            div()
                                                .px(px(7.0))
                                                .py(px(2.0))
                                                .rounded(px(4.0))
                                                .bg(if ok { p.ok_soft } else { p.bad_soft })
                                                .text_size(px(10.5))
                                                .font_weight(FontWeight::BOLD)
                                                .text_color(if ok { p.ok } else { p.bad })
                                                .child(if ok { "PASS" } else { "FAIL" }),
                                        )
                                },
                            ))),
                    ),
            )
            .child(
                div()
                    .id("report-detail-scroll")
                    .flex_1()
                    .h_full()
                    .overflow_y_scroll()
                    .p(px(18.0))
                    .bg(p.paper)
                    .child(if let Some(rep) = selected {
                        let ok = rep.status == "passed";
                        let rep_md = rep.clone();
                        let rep_html = rep.clone();
                        let rep_xml = rep.clone();
                        let passed_count = rep
                            .steps
                            .iter()
                            .filter(|s| s.status == "passed")
                            .count();

                        v_flex()
                            .gap(px(14.0))
                            .child(
                                // Report Detail Header with Markdown / HTML / JUnit XML Export
                                h_flex()
                                    .flex_wrap()
                                    .items_center()
                                    .justify_between()
                                    .gap(px(12.0))
                                    .pb(px(12.0))
                                    .border_b_1()
                                    .border_color(p.rule)
                                    .child(
                                        v_flex()
                                            .gap(px(4.0))
                                            .child(
                                                h_flex()
                                                    .items_center()
                                                    .gap(px(10.0))
                                                    .child(
                                                        div()
                                                            .text_size(px(17.0))
                                                            .font_weight(FontWeight::BOLD)
                                                            .text_color(p.ink)
                                                            .child(rep.sequence_name.clone()),
                                                    )
                                                    .child(
                                                        div()
                                                            .px(px(8.0))
                                                            .py(px(2.5))
                                                            .rounded(px(4.0))
                                                            .bg(if ok {
                                                                p.ok_soft
                                                            } else {
                                                                p.bad_soft
                                                            })
                                                            .text_size(px(11.0))
                                                            .font_weight(FontWeight::BOLD)
                                                            .text_color(if ok {
                                                                p.ok
                                                            } else {
                                                                p.bad
                                                            })
                                                            .child(if ok {
                                                                "PASSED"
                                                            } else {
                                                                "FAILED"
                                                            }),
                                                    ),
                                            )
                                            .child(
                                                div()
                                                    .text_size(px(12.0))
                                                    .text_color(p.muted)
                                                    .child(format!(
                                                        "{} / {} steps passed · {:.0} ms · {}",
                                                        passed_count,
                                                        rep.steps.len(),
                                                        rep.duration_ms,
                                                        rep.started_at
                                                    )),
                                            ),
                                    )
                                    .child(
                                        h_flex()
                                            .items_center()
                                            .gap(px(8.0))
                                            .child(
                                                Button::new("export-rep-html")
                                                    .small()
                                                    .primary()
                                                    .icon(IconName::ExternalLink)
                                                    .label("Export HTML")
                                                    .on_click(cx.listener(
                                                        move |this, _, window, cx| {
                                                            this.export_report_file(
                                                                rep_html.clone(),
                                                                ReportExportFormat::Html,
                                                                window,
                                                                cx,
                                                            );
                                                        },
                                                    )),
                                            )
                                            .child(
                                                Button::new("export-rep-md")
                                                    .small()
                                                    .secondary()
                                                    .icon(IconName::FileText)
                                                    .label("Export Markdown")
                                                    .on_click(cx.listener(
                                                        move |this, _, window, cx| {
                                                            this.export_report_file(
                                                                rep_md.clone(),
                                                                ReportExportFormat::Markdown,
                                                                window,
                                                                cx,
                                                            );
                                                        },
                                                    )),
                                            )
                                            .child(
                                                Button::new("export-rep-junit")
                                                    .small()
                                                    .secondary()
                                                    .label("JUnit XML")
                                                    .on_click(cx.listener(
                                                        move |this, _, window, cx| {
                                                            this.export_report_file(
                                                                rep_xml.clone(),
                                                                ReportExportFormat::JunitXml,
                                                                window,
                                                                cx,
                                                            );
                                                        },
                                                    )),
                                            ),
                                    ),
                            )
                            .children(rep.steps.into_iter().enumerate().map(|(i, step)| {
                                let step_ok = step.status == "passed";
                                v_flex()
                                    .p(px(14.0))
                                    .gap(px(10.0))
                                    .rounded(px(6.0))
                                    .border_1()
                                    .border_color(if step_ok { p.rule } else { p.bad })
                                    .bg(p.paper_2)
                                    .child(
                                        h_flex()
                                            .items_center()
                                            .justify_between()
                                            .gap(px(10.0))
                                            .child(
                                                h_flex()
                                                    .gap(px(8.0))
                                                    .items_center()
                                                    .child(
                                                        div()
                                                            .px(px(6.0))
                                                            .py(px(2.0))
                                                            .rounded(px(4.0))
                                                            .bg(p.paper_3)
                                                            .text_size(px(11.0))
                                                            .font_weight(FontWeight::BOLD)
                                                            .text_color(p.ink_2)
                                                            .child(format!("{:02}", i + 1)),
                                                    )
                                                    .when_some(step.request_method, |el, m| {
                                                        el.child(
                                                            div()
                                                                .text_size(px(11.0))
                                                                .font_weight(FontWeight::BOLD)
                                                                .text_color(p.method_color(m))
                                                                .child(m.as_str()),
                                                        )
                                                    })
                                                    .child(
                                                        div()
                                                            .text_size(px(13.0))
                                                            .font_weight(FontWeight::BOLD)
                                                            .text_color(p.ink)
                                                            .child(step.request_name),
                                                    )
                                                    .when_some(step.request_url, |el, u| {
                                                        el.child(
                                                            div()
                                                                .text_size(px(11.5))
                                                                .text_color(p.muted)
                                                                .child(u),
                                                        )
                                                    }),
                                            )
                                            .child(
                                                div()
                                                    .text_size(px(11.5))
                                                    .font_weight(FontWeight::BOLD)
                                                    .text_color(if step_ok { p.ok } else { p.bad })
                                                    .child(format!(
                                                        "{} · {:.0} ms",
                                                        step.status.to_uppercase(),
                                                        step.duration_ms
                                                    )),
                                            ),
                                    )
                                    .when_some(step.error, |el, err| {
                                        el.child(
                                            div()
                                                .p(px(8.0))
                                                .rounded(px(4.0))
                                                .bg(p.bad_soft)
                                                .text_size(px(12.0))
                                                .text_color(p.bad)
                                                .child(err),
                                        )
                                    })
                                    .children(step.assertions.into_iter().map(|a| {
                                        let actual_s = a
                                            .actual
                                            .as_ref()
                                            .and_then(|v| serde_json::to_string(v).ok())
                                            .unwrap_or_else(|| "—".to_string());
                                        let exp_s = a
                                            .expected
                                            .as_ref()
                                            .and_then(|v| serde_json::to_string(v).ok())
                                            .unwrap_or_else(|| "—".to_string());
                                        h_flex()
                                            .gap(px(8.0))
                                            .items_center()
                                            .text_size(px(12.0))
                                            .child(
                                                div()
                                                    .px(px(6.0))
                                                    .py(px(1.5))
                                                    .rounded(px(4.0))
                                                    .bg(if a.passed {
                                                        p.ok_soft
                                                    } else {
                                                        p.bad_soft
                                                    })
                                                    .text_size(px(10.0))
                                                    .font_weight(FontWeight::BOLD)
                                                    .text_color(if a.passed { p.ok } else { p.bad })
                                                    .child(if a.passed { "PASS" } else { "FAIL" }),
                                            )
                                            .child(
                                                div()
                                                    .text_color(p.ink)
                                                    .child(a.message.unwrap_or_default()),
                                            )
                                            .child(
                                                div()
                                                    .text_size(px(11.0))
                                                    .text_color(p.muted)
                                                    .child(format!(
                                                        "actual {actual_s} / expected {exp_s}"
                                                    )),
                                            )
                                    }))
                                    .when(!step.extractions.is_empty(), |el| {
                                        el.child(v_flex().gap(px(4.0)).children(
                                            step.extractions.into_iter().map(|ex| {
                                                let val_s = if ex.redacted {
                                                    "••••••••".to_string()
                                                } else if let Some(v) = ex.value {
                                                    serde_json::to_string(&v)
                                                        .unwrap_or_else(|_| "null".to_string())
                                                } else {
                                                    ex.message
                                                        .unwrap_or_else(|| "not found".to_string())
                                                };
                                                h_flex()
                                                    .gap(px(8.0))
                                                    .items_center()
                                                    .text_size(px(12.0))
                                                    .child(
                                                        div()
                                                            .px(px(6.0))
                                                            .py(px(1.5))
                                                            .rounded(px(4.0))
                                                            .bg(if ex.success {
                                                                p.ok_soft
                                                            } else {
                                                                p.bad_soft
                                                            })
                                                            .text_size(px(10.0))
                                                            .font_weight(FontWeight::BOLD)
                                                            .text_color(if ex.success {
                                                                p.ok
                                                            } else {
                                                                p.bad
                                                            })
                                                            .child(if ex.success {
                                                                "SET"
                                                            } else {
                                                                "MISS"
                                                            }),
                                                    )
                                                    .child(
                                                        div()
                                                            .font_weight(FontWeight::BOLD)
                                                            .text_color(p.info)
                                                            .child(format!("{{{{{}}}}}", ex.variable)),
                                                    )
                                                    .child(div().text_color(p.ink_2).child(val_s))
                                            }),
                                        ))
                                    })
                                    .when_some(step.response, |el, resp| {
                                        let preview = pretty_format_body(&resp.body_preview);
                                        let clipped = if preview.chars().count() > 600 {
                                            let prefix: String = preview.chars().take(600).collect();
                                            format!("{prefix}…")
                                        } else {
                                            preview
                                        };
                                        el.child(
                                            div()
                                                .p(px(10.0))
                                                .rounded(px(4.0))
                                                .bg(p.input_bg)
                                                .border_1()
                                                .border_color(p.rule)
                                                .text_size(px(11.5))
                                                .text_color(p.ink_2)
                                                .child(clipped),
                                        )
                                    })
                            }))
                            .into_any_element()
                    } else {
                        div()
                            .text_color(p.muted)
                            .child("Run a sequence to inspect detailed step assertions, timings, and export HTML / Markdown / JUnit reports here.")
                            .into_any_element()
                    }),
            )
    }
}

/// Port circle positioned flush on the left or right border of a workflow node so connector lines
/// join cleanly at exact vertical center.
fn render_port_dot(color: Hsla, p: PerseidPalette, is_right: bool) -> impl IntoElement {
    let dot = div()
        .flex_none()
        .size(px(9.0))
        .rounded(px(999.0))
        .border_2()
        .border_color(color)
        .bg(p.paper);
    if is_right {
        dot.ml(px(-4.5))
    } else {
        dot.mr(px(-4.5))
    }
}

/// Flush horizontal connector line with a crisp Lucide SVG arrowhead pointing directly into the
/// next node's port.
fn render_flow_connector(color: Hsla) -> impl IntoElement {
    h_flex()
        .flex_none()
        .items_center()
        .w(px(44.0))
        .child(div().flex_1().h(px(2.0)).bg(color))
        .child(
            div()
                .ml(px(-7.0))
                .mr(px(-2.0))
                .flex()
                .items_center()
                .justify_center()
                .child(
                    Icon::new(IconName::ChevronRight)
                        .size(px(16.0))
                        .text_color(color),
                ),
        )
}
