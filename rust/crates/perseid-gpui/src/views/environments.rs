use crate::app::{KvKind, PerseidApp};
use crate::theme::PerseidPalette;
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::checkbox::Checkbox;
use gpui_kit::component::input::Input;
use gpui_kit::component::{Icon, IconName, Sizable as _, h_flex, v_flex};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use perseid_core::domain::{Environment, create_id};

impl PerseidApp {
    pub fn render_environments_view(
        &self,
        p: PerseidPalette,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let selected_env = self
            .selected_env_id
            .as_deref()
            .and_then(|id| self.workspace.environments.iter().find(|e| e.id == id))
            .cloned();

        h_flex()
            .size_full()
            .child(
                // Left 268px Environments sidebar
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
                                    .child("Environments"),
                            )
                            .child(
                                Button::new("add-env")
                                    .small()
                                    .primary()
                                    .label("+ Env")
                                    .on_click(cx.listener(|this, _, window, cx| {
                                        let env = Environment {
                                            id: create_id(),
                                            name: format!(
                                                "Environment {}",
                                                this.workspace.environments.len() + 1
                                            ),
                                            variables: Vec::new(),
                                        };
                                        let id = env.id.clone();
                                        this.workspace.environments.push(env);
                                        this.selected_env_id = Some(id);
                                        this.dirty = true;
                                        this.sync_env_inputs(window, cx);
                                        cx.notify();
                                    })),
                            ),
                    )
                    .child(
                        div()
                            .id("env-list-scroll")
                            .flex_1()
                            .overflow_y_scroll()
                            .p(px(8.0))
                            .child(v_flex().gap(px(4.0)).children(
                                self.workspace.environments.iter().map(|env| {
                                    let id = env.id.clone();
                                    let sel = self.selected_env_id.as_deref() == Some(id.as_str());
                                    let is_active = self
                                        .workspace
                                        .settings
                                        .active_environment_id
                                        .as_deref()
                                        == Some(id.as_str());
                                    h_flex()
                                        .id(SharedString::from(format!("env-item-{id}")))
                                        .relative()
                                        .h(px(32.0))
                                        .px(px(10.0))
                                        .gap(px(6.0))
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
                                            this.selected_env_id = Some(id.clone());
                                            this.sync_env_inputs(window, cx);
                                            cx.notify();
                                        }))
                                        .when(sel, |el| {
                                            el.child(
                                                div()
                                                    .absolute()
                                                    .left_0()
                                                    .top(px(6.0))
                                                    .bottom(px(6.0))
                                                    .w(px(2.0))
                                                    .rounded(px(999.0))
                                                    .bg(p.accent),
                                            )
                                        })
                                        .child(
                                            div()
                                                .flex_1()
                                                .min_w_0()
                                                .text_size(px(12.5))
                                                .text_color(if sel { p.ink } else { p.ink_2 })
                                                .truncate()
                                                .child(env.name.clone()),
                                        )
                                        .when(is_active, |el| {
                                            el.child(
                                                div()
                                                    .flex_none()
                                                    .px(px(6.0))
                                                    .py(px(1.0))
                                                    .rounded(px(999.0))
                                                    .bg(p.ok_soft)
                                                    .text_size(px(10.0))
                                                    .font_weight(FontWeight::BOLD)
                                                    .text_color(p.ok)
                                                    .child("Active"),
                                            )
                                        })
                                }),
                            )),
                    ),
            )
            .child(
                // Right main Environment editor
                div()
                    .id("env-editor-scroll")
                    .flex_1()
                    .h_full()
                    .overflow_y_scroll()
                    .p(px(16.0))
                    .bg(p.paper)
                    .child(if let Some(env) = selected_env {
                        let env_id = env.id.clone();
                        let del_env_id = env.id.clone();
                        let is_active = self.workspace.settings.active_environment_id.as_deref()
                            == Some(env.id.as_str());

                        v_flex()
                            .gap(px(12.0))
                            .child(
                                h_flex()
                                    .items_center()
                                    .justify_between()
                                    .gap(px(12.0))
                                    .child(
                                        div()
                                            .w(px(280.0))
                                            .child(Input::new(&self.env_name_input).small()),
                                    )
                                    .child(
                                        h_flex()
                                            .gap(px(8.0))
                                            .child(
                                                Button::new("set-active-env")
                                                    .small()
                                                    .when(is_active, |b| b.success())
                                                    .when(!is_active, |b| b.secondary())
                                                    .label(if is_active {
                                                        "Active environment"
                                                    } else {
                                                        "Set active"
                                                    })
                                                    .on_click(cx.listener(move |this, _, _, cx| {
                                                        this.workspace
                                                            .settings
                                                            .active_environment_id =
                                                            Some(env_id.clone());
                                                        this.dirty = true;
                                                        cx.notify();
                                                    })),
                                            )
                                            .child(
                                                Button::new("add-env-var")
                                                    .small()
                                                    .primary()
                                                    .label("+ Add variable")
                                                    .on_click(cx.listener(
                                                        |this, _, window, cx| {
                                                            this.add_kv_row(
                                                                KvKind::EnvVar,
                                                                window,
                                                                cx,
                                                            );
                                                        },
                                                    )),
                                            )
                                            .child(
                                                Button::new("del-env")
                                                    .small()
                                                    .danger()
                                                    .label("Delete")
                                                    .on_click(cx.listener(
                                                        move |this, _, window, cx| {
                                                            this.workspace
                                                                .environments
                                                                .retain(|e| e.id != del_env_id);
                                                            if this
                                                                .workspace
                                                                .settings
                                                                .active_environment_id
                                                                .as_deref()
                                                                == Some(del_env_id.as_str())
                                                            {
                                                                this.workspace
                                                                    .settings
                                                                    .active_environment_id = None;
                                                            }
                                                            this.selected_env_id = this
                                                                .workspace
                                                                .environments
                                                                .first()
                                                                .map(|e| e.id.clone());
                                                            this.dirty = true;
                                                            this.sync_env_inputs(window, cx);
                                                            cx.notify();
                                                        },
                                                    )),
                                            ),
                                    ),
                            )
                            .child(
                                div()
                                    .text_size(px(12.0))
                                    .text_color(p.muted)
                                    .child("Variables marked Secret are encrypted with Windows DPAPI on Save and redacted in reports. Type a new value anytime to replace an existing secret."),
                            )
                            .child(if env.variables.is_empty() {
                                div()
                                    .p(px(16.0))
                                    .rounded(px(4.0))
                                    .border_1()
                                    .border_color(p.rule)
                                    .bg(p.paper_2)
                                    .text_size(px(12.5))
                                    .text_color(p.muted)
                                    .child("No variables in this environment yet. Click \"+ Add variable\" to create one.")
                                    .into_any_element()
                            } else {
                                v_flex()
                                    .rounded(px(4.0))
                                    .border_1()
                                    .border_color(p.rule)
                                    .overflow_hidden()
                                    .child(
                                        // Header row
                                        h_flex()
                                            .h(px(30.0))
                                            .px(px(10.0))
                                            .gap(px(8.0))
                                            .items_center()
                                            .bg(p.paper_2)
                                            .border_b_1()
                                            .border_color(p.rule)
                                            .text_size(px(11.0))
                                            .font_weight(FontWeight::SEMIBOLD)
                                            .text_color(p.muted)
                                            .child(div().w(px(24.0)).child("On"))
                                            .child(div().w(px(200.0)).child("Variable Key"))
                                            .child(div().flex_1().child("Value"))
                                            .child(div().w(px(72.0)).child("Mode"))
                                            .child(div().w(px(28.0)))
                                            .child(div().w(px(26.0))),
                                    )
                                    .children(env.variables.iter().map(|var| {
                                        let vid = var.id.clone();
                                        let toggle_on_id = var.id.clone();
                                        let toggle_secret_id = var.id.clone();
                                        let reveal_id = var.id.clone();
                                        let del_id = var.id.clone();
                                        let enabled = var.enabled;
                                        let is_secret = var.secret;
                                        let revealed = self.revealed_secret_ids.contains(&vid);
                                        let has_legacy_cipher =
                                            is_secret && var.value.is_empty() && var.encrypted_value.is_some();
                                        let inputs = self.kv_inputs.get(&vid).cloned();

                                        h_flex()
                                            .px(px(10.0))
                                            .py(px(6.0))
                                            .gap(px(8.0))
                                            .items_center()
                                            .border_b_1()
                                            .border_color(p.rule)
                                            .bg(p.paper)
                                            .child(
                                                div().w(px(24.0)).child(
                                                    Checkbox::new(SharedString::from(format!(
                                                        "env-on-{toggle_on_id}"
                                                    )))
                                                    .checked(enabled)
                                                    .on_change(cx.listener(
                                                        move |this, checked, _, cx| {
                                                            for e in &mut this.workspace.environments {
                                                                if let Some(v) = e
                                                                    .variables
                                                                    .iter_mut()
                                                                    .find(|v| v.id == toggle_on_id)
                                                                {
                                                                    v.enabled = *checked;
                                                                    this.dirty = true;
                                                                    cx.notify();
                                                                    break;
                                                                }
                                                            }
                                                        },
                                                    )),
                                                ),
                                            )
                                            .child(div().w(px(200.0)).flex_none().child(
                                                if let Some((k_in, _)) = &inputs {
                                                    Input::new(k_in).small().into_any_element()
                                                } else {
                                                    div().child(var.key.clone()).into_any_element()
                                                },
                                            ))
                                            .child(
                                                // Value cell: ALWAYS editable! Shows masked view when secret & hidden,
                                                // or live Input when plain, revealed, or typing a replacement.
                                                div().flex_1().min_w_0().child(
                                                    if is_secret && !revealed && (!var.value.is_empty() || has_legacy_cipher) {
                                                        h_flex()
                                                            .id(SharedString::from(format!("env-sec-mask-{vid}")))
                                                            .h(px(28.0))
                                                            .px(px(8.0))
                                                            .items_center()
                                                            .justify_between()
                                                            .rounded(px(4.0))
                                                            .border_1()
                                                            .border_color(p.rule_2)
                                                            .bg(p.input_bg)
                                                            .cursor_pointer()
                                                            .hover(|s| s.border_color(p.accent))
                                                            .on_click(cx.listener({
                                                                let rid = vid.clone();
                                                                move |this, _, _, cx| {
                                                                    this.revealed_secret_ids.insert(rid.clone());
                                                                    cx.notify();
                                                                }
                                                            }))
                                                            .child(
                                                                div()
                                                                    .text_size(px(12.0))
                                                                    .text_color(p.muted)
                                                                    .child(if has_legacy_cipher {
                                                                        "•••••••• (click to replace secret)"
                                                                    } else {
                                                                        "•••••••••••• (click to edit / reveal)"
                                                                    }),
                                                            )
                                                            .into_any_element()
                                                    } else if let Some((_, v_in)) = &inputs {
                                                        Input::new(v_in).small().into_any_element()
                                                    } else {
                                                        div().child(var.value.clone()).into_any_element()
                                                    },
                                                ),
                                            )
                                            .child(
                                                // Secret / Plain toggle pill
                                                div()
                                                    .id(SharedString::from(format!(
                                                        "env-sec-toggle-{toggle_secret_id}"
                                                    )))
                                                    .w(px(72.0))
                                                    .h(px(26.0))
                                                    .flex()
                                                    .items_center()
                                                    .justify_center()
                                                    .rounded(px(4.0))
                                                    .border_1()
                                                    .border_color(if is_secret { p.warn } else { p.rule })
                                                    .bg(if is_secret { p.warn_soft } else { p.paper_2 })
                                                    .text_size(px(11.0))
                                                    .font_weight(FontWeight::SEMIBOLD)
                                                    .text_color(if is_secret { p.warn } else { p.muted })
                                                    .cursor_pointer()
                                                    .on_click(cx.listener(
                                                        move |this, _, _, cx| {
                                                            for e in &mut this.workspace.environments {
                                                                if let Some(v) = e
                                                                    .variables
                                                                    .iter_mut()
                                                                    .find(|v| v.id == toggle_secret_id)
                                                                {
                                                                    v.secret = !v.secret;
                                                                    if !v.secret {
                                                                        v.encrypted_value = None;
                                                                        v.has_value = None;
                                                                    } else {
                                                                        v.has_value = Some(
                                                                            !v.value.is_empty()
                                                                                || v.encrypted_value.is_some(),
                                                                        );
                                                                        // Keep revealed immediately after toggling so user can type/edit it!
                                                                        this.revealed_secret_ids
                                                                            .insert(v.id.clone());
                                                                    }
                                                                    this.dirty = true;
                                                                    cx.notify();
                                                                    break;
                                                                }
                                                            }
                                                        },
                                                    ))
                                                    .child(if is_secret { "Secret" } else { "Plain" }),
                                            )
                                            .child(
                                                // Show/Hide eye icon for secret values
                                                div().w(px(28.0)).child(if is_secret {
                                                    div()
                                                        .id(SharedString::from(format!(
                                                            "env-reveal-{reveal_id}"
                                                        )))
                                                        .size(px(26.0))
                                                        .rounded(px(4.0))
                                                        .flex()
                                                        .items_center()
                                                        .justify_center()
                                                        .border_1()
                                                        .border_color(p.rule)
                                                        .cursor_pointer()
                                                        .hover(|s| s.bg(p.paper_3))
                                                        .on_click(cx.listener(
                                                            move |this, _, _, cx| {
                                                                if !this
                                                                    .revealed_secret_ids
                                                                    .remove(&reveal_id)
                                                                {
                                                                    this.revealed_secret_ids
                                                                        .insert(reveal_id.clone());
                                                                }
                                                                cx.notify();
                                                            },
                                                        ))
                                                        .child(
                                                            Icon::new(if revealed {
                                                                IconName::EyeOff
                                                            } else {
                                                                IconName::Eye
                                                            })
                                                            .size(px(13.0))
                                                            .text_color(p.muted),
                                                        )
                                                        .into_any_element()
                                                } else {
                                                    div().into_any_element()
                                                }),
                                            )
                                            .child(
                                                // Delete variable row button
                                                div()
                                                    .id(SharedString::from(format!(
                                                        "env-del-{del_id}"
                                                    )))
                                                    .size(px(26.0))
                                                    .rounded(px(4.0))
                                                    .flex()
                                                    .items_center()
                                                    .justify_center()
                                                    .border_1()
                                                    .border_color(p.rule)
                                                    .text_color(p.muted)
                                                    .cursor_pointer()
                                                    .hover(|s| {
                                                        s.border_color(p.bad)
                                                            .bg(p.bad_soft)
                                                            .text_color(p.bad)
                                                    })
                                                    .on_click(cx.listener(
                                                        move |this, _, _, cx| {
                                                            this.kv_inputs.remove(&del_id);
                                                            this.kv_subscriptions.remove(&del_id);
                                                            this.revealed_secret_ids.remove(&del_id);
                                                            for e in &mut this.workspace.environments {
                                                                let before = e.variables.len();
                                                                e.variables
                                                                    .retain(|v| v.id != del_id);
                                                                if e.variables.len() != before {
                                                                    this.dirty = true;
                                                                    cx.notify();
                                                                    break;
                                                                }
                                                            }
                                                        },
                                                    ))
                                                    .child("×"),
                                            )
                                    }))
                                    .into_any_element()
                            })
                            .into_any_element()
                    } else {
                        div()
                            .text_color(p.muted)
                            .child("Select or create an environment.")
                            .into_any_element()
                    }),
            )
    }
}
