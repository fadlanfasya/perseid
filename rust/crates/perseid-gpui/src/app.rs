use crate::assets::PERSEID_ICON_PATH;
use crate::theme::{PerseidPalette, apply_perseid_theme};
use chrono::Utc;
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::input::{EditorState, Input, InputEvent, InputState};
use gpui_kit::component::{Icon, IconName, Sizable as _, h_flex, v_flex};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use perseid_core::domain::{
    Collection, Environment, EnvironmentVariable, HistoryEntry, KeyValue, RequestBody,
    RequestDefinition, RequestScripts, ResponseSummary, SequenceDefinition, WorkspaceData,
    create_id,
};
use perseid_core::http_engine::{RuntimeContext, execute_http_request, pretty_format_body};
use perseid_core::import::import_content;
use perseid_core::report_export::{
    export_report_as_html, export_report_as_junit_xml, export_report_as_markdown, slugify,
};
use perseid_core::script_runner::{
    EnvironmentMutation, ScriptExecutionSummary, ScriptPhase, run_request_script,
};
use perseid_core::sequence::{
    AssertionRule, ExtractionRule, ParsedSequenceStep, RunReport, execute_sequence, parse_step,
};
use perseid_core::snippets::SnippetLanguage;
use perseid_core::storage::{
    append_history_entry, append_run_report, default_workspace_path, load_history,
    load_run_reports, load_workspace, save_workspace,
};
use perseid_core::variables::{normalize_http_url, resolve_effective_request};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};

gpui_kit::actions!(
    perseid,
    [
        SaveWorkspace,
        SendActiveRequest,
        OpenCommandPalette,
        ToggleTheme,
        CloseOverlay
    ]
);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Section {
    Collections,
    Environments,
    History,
    Sequences,
    Reports,
    Docs,
    Streams,
    Settings,
}

impl Section {
    pub const ALL: [Section; 8] = [
        Section::Collections,
        Section::Environments,
        Section::History,
        Section::Sequences,
        Section::Reports,
        Section::Docs,
        Section::Streams,
        Section::Settings,
    ];

    pub fn label(&self) -> &'static str {
        match self {
            Section::Collections => "Collections",
            Section::Environments => "Environments",
            Section::History => "History",
            Section::Sequences => "Sequences",
            Section::Reports => "Reports",
            Section::Docs => "Docs",
            Section::Streams => "Streams",
            Section::Settings => "Settings",
        }
    }

    pub fn short_rail_label(&self) -> &'static str {
        match self {
            Section::Collections => "Collections",
            Section::Environments => "Env",
            Section::History => "History",
            Section::Sequences => "Sequences",
            Section::Reports => "Reports",
            Section::Docs => "Docs",
            Section::Streams => "Streams",
            Section::Settings => "Settings",
        }
    }

    pub fn icon(&self) -> IconName {
        match self {
            Section::Collections => IconName::Folder,
            Section::Environments => IconName::LayoutDashboard,
            Section::History => IconName::RotateCw,
            Section::Sequences => IconName::Network,
            Section::Reports => IconName::ChartPie,
            Section::Docs => IconName::BookOpen,
            Section::Streams => IconName::Globe,
            Section::Settings => IconName::Settings2,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RequestTab {
    Params,
    Headers,
    Auth,
    Body,
    Scripts,
    Code,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ScriptEditorTab {
    PostResponse,
    PreRequest,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ResponseTab {
    Body,
    Paths,
    Diff,
    Headers,
    Scripts,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SeqInspectorTab {
    General,
    Extract,
    Assert,
    Result,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReportExportFormat {
    Markdown,
    Html,
    JunitXml,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KvKind {
    Query,
    Header,
    UrlEncoded,
    EnvVar,
}

#[derive(Debug, Clone)]
pub struct StreamEvent {
    pub timestamp: String,
    pub event_type: String,
    pub data: String,
}

pub struct PerseidApp {
    pub focus_handle: FocusHandle,
    pub workspace_path: PathBuf,
    pub workspace: WorkspaceData,
    pub history: Vec<HistoryEntry>,
    pub run_reports: Vec<RunReport>,
    pub dark: bool,
    pub section: Section,
    pub dirty: bool,
    pub dirty_request_ids: HashSet<String>,
    pub notice: Option<(String, bool)>,

    // Collections & workbench state
    pub open_request_ids: Vec<String>,
    pub selected_request_id: Option<String>,
    pub collapsed_ids: HashSet<String>,
    pub request_tab: RequestTab,
    pub script_editor_tab: ScriptEditorTab,
    pub response_tab: ResponseTab,
    pub split_layout: bool,
    pub sending: bool,
    pub responses: HashMap<String, ResponseSummary>,
    pub previous_responses: HashMap<String, ResponseSummary>,
    pub script_results: HashMap<String, ScriptExecutionSummary>,

    // Popovers & overlays
    pub method_menu_open: bool,
    pub env_menu_open: bool,
    pub palette_open: bool,
    pub import_open: bool,
    pub active_var_popover: Option<String>,
    pub var_popover_pinned: bool,
    pub var_popover_as_secret: bool,
    pub revealed_secret_ids: HashSet<String>,
    pub snippet_lang: SnippetLanguage,
    pub resolve_snippet_vars: bool,

    // Secondary views state
    pub selected_env_id: Option<String>,
    pub selected_history_id: Option<String>,
    pub selected_sequence_id: Option<String>,
    pub active_step_id: Option<String>,
    pub seq_inspector_tab: SeqInspectorTab,
    pub seq_last_report: Option<RunReport>,
    pub selected_report_id: Option<String>,
    pub running_sequence: bool,

    // Streams (SSE) state
    pub stream_connected: bool,
    pub stream_stop_flag: Arc<AtomicBool>,
    pub stream_events: Vec<StreamEvent>,

    // Native text/code inputs
    pub filter_input: Entity<InputState>,
    pub palette_input: Entity<InputState>,
    pub var_popover_input: Entity<InputState>,
    pub import_name_input: Entity<InputState>,
    pub import_editor: Entity<EditorState>,
    pub env_name_input: Entity<InputState>,
    pub seq_name_input: Entity<InputState>,
    pub step_delay_input: Entity<InputState>,
    pub step_retry_input: Entity<InputState>,
    pub step_field_inputs: HashMap<String, (Entity<InputState>, Entity<InputState>)>,
    pub step_field_subs: HashMap<String, Vec<Subscription>>,
    pub history_filter_input: Entity<InputState>,
    pub stream_url_input: Entity<InputState>,
    pub settings_timeout_input: Entity<InputState>,
    pub settings_history_input: Entity<InputState>,
    pub settings_retention_input: Entity<InputState>,
    pub settings_proxy_input: Entity<InputState>,

    pub request_name_input: Entity<InputState>,
    pub request_desc_input: Entity<InputState>,
    pub url_input: Entity<InputState>,
    pub timeout_input: Entity<InputState>,
    pub body_editor: Entity<EditorState>,
    pub pre_script_editor: Entity<EditorState>,
    pub post_script_editor: Entity<EditorState>,
    pub response_editor: Entity<EditorState>,
    pub kv_inputs: HashMap<String, (Entity<InputState>, Entity<InputState>)>,
    pub kv_subscriptions: HashMap<String, Vec<Subscription>>,
    _subscriptions: Vec<Subscription>,
}

impl PerseidApp {
    pub fn new(window: &mut Window, cx: &mut Context<Self>) -> Self {
        let workspace_path = default_workspace_path();
        let (workspace, existed) = match load_workspace(&workspace_path) {
            Ok(res) => res,
            Err(err) => {
                eprintln!("Failed to load workspace: {err}");
                (WorkspaceData::create_starter_workspace(), false)
            }
        };
        let history = load_history(&workspace_path).unwrap_or_default();
        let run_reports = load_run_reports(&workspace_path).unwrap_or_default();
        let first_req_id = workspace.first_request_id();
        let open_request_ids = first_req_id.clone().into_iter().collect::<Vec<_>>();
        let selected_env_id = workspace
            .settings
            .active_environment_id
            .clone()
            .or_else(|| workspace.environments.first().map(|e| e.id.clone()));
        let selected_history_id = history.first().map(|h| h.id.clone());
        let selected_sequence_id = workspace.sequences.first().map(|s| s.id.clone());
        let selected_report_id = run_reports.first().map(|r| r.id.clone());

        let filter_input = cx.new(|cx| InputState::new(window, cx).placeholder("Filter requests…"));
        let palette_input = cx.new(|cx| {
            InputState::new(window, cx)
                .placeholder("Jump to request, environment, section, or action…")
        });
        let var_popover_input =
            cx.new(|cx| InputState::new(window, cx).placeholder("Enter variable value…"));
        let import_name_input = cx.new(|cx| {
            InputState::new(window, cx).placeholder("Collection name override (optional)")
        });
        let import_editor = cx.new(|cx| {
            EditorState::new(window, cx)
                .language("json")
                .soft_wrap(true)
        });
        let env_name_input =
            cx.new(|cx| InputState::new(window, cx).placeholder("Environment name"));
        let seq_name_input =
            cx.new(|cx| InputState::new(window, cx).placeholder("Sequence name"));
        let step_delay_input =
            cx.new(|cx| InputState::new(window, cx).placeholder("0"));
        let step_retry_input =
            cx.new(|cx| InputState::new(window, cx).placeholder("0"));
        let history_filter_input =
            cx.new(|cx| InputState::new(window, cx).placeholder("Filter history by URL/method…"));
        let stream_url_input = cx.new(|cx| {
            InputState::new(window, cx)
                .placeholder("http://127.0.0.1:8787/api/events (SSE stream URL)")
                .default_value("http://127.0.0.1:8787/api/events")
        });

        let settings_timeout_input = cx.new(|cx| {
            InputState::new(window, cx)
                .default_value(workspace.settings.request_timeout_ms.to_string())
        });
        let settings_history_input = cx.new(|cx| {
            InputState::new(window, cx)
                .default_value(workspace.settings.history_limit.to_string())
        });
        let settings_retention_input = cx.new(|cx| {
            InputState::new(window, cx)
                .default_value(workspace.settings.report_retention.to_string())
        });
        let settings_proxy_input = cx.new(|cx| {
            InputState::new(window, cx)
                .placeholder("http://127.0.0.1:8888 (optional)")
                .default_value(workspace.settings.proxy_url.clone().unwrap_or_default())
        });

        let request_name_input =
            cx.new(|cx| InputState::new(window, cx).placeholder("Untitled request"));
        let request_desc_input =
            cx.new(|cx| InputState::new(window, cx).placeholder("Add request note…"));
        let url_input = cx.new(|cx| {
            InputState::new(window, cx)
                .placeholder("https://api.example.com/users (supports {{variables}} or paste cURL)")
        });
        let timeout_input = cx.new(|cx| InputState::new(window, cx).placeholder("30000"));
        let body_editor = cx.new(|cx| {
            EditorState::new(window, cx)
                .language("json")
                .soft_wrap(true)
        });
        let pre_script_editor = cx.new(|cx| {
            EditorState::new(window, cx)
                .language("javascript")
                .soft_wrap(true)
        });
        let post_script_editor = cx.new(|cx| {
            EditorState::new(window, cx)
                .language("javascript")
                .soft_wrap(true)
        });
        let response_editor = cx.new(|cx| {
            EditorState::new(window, cx)
                .language("json")
                .soft_wrap(true)
        });

        let mut subscriptions = Vec::new();

        for input in [&filter_input, &palette_input, &history_filter_input] {
            subscriptions.push(cx.subscribe(input, |_, _, event: &InputEvent, cx| {
                if matches!(event, InputEvent::Change) {
                    cx.notify();
                }
            }));
        }

        subscriptions.push(cx.subscribe(&import_editor, |_, _, event: &InputEvent, cx| {
            if matches!(event, InputEvent::Change) {
                cx.notify();
            }
        }));

        subscriptions.push(cx.subscribe(
            &env_name_input,
            |this, state, event: &InputEvent, cx| {
                if matches!(event, InputEvent::Change) {
                    let val = state.read(cx).value().to_string();
                    if let Some(eid) = this.selected_env_id.clone() {
                        if let Some(env) =
                            this.workspace.environments.iter_mut().find(|e| e.id == eid)
                        {
                            env.name = val;
                            this.dirty = true;
                            cx.notify();
                        }
                    }
                }
            },
        ));

        subscriptions.push(cx.subscribe(
            &seq_name_input,
            |this, state, event: &InputEvent, cx| {
                if matches!(event, InputEvent::Change) {
                    let val = state.read(cx).value().to_string();
                    if let Some(sid) = this.selected_sequence_id.clone() {
                        if let Some(seq) =
                            this.workspace.sequences.iter_mut().find(|s| s.id == sid)
                        {
                            seq.name = val;
                            this.dirty = true;
                            cx.notify();
                        }
                    }
                }
            },
        ));

        subscriptions.push(cx.subscribe(
            &step_delay_input,
            |this, state, event: &InputEvent, cx| {
                if matches!(event, InputEvent::Change) {
                    let raw = state.read(cx).value().trim().to_string();
                    let val = raw.parse::<u64>().unwrap_or(0).min(300_000);
                    this.mutate_active_step(cx, |st| st.delay_ms = val);
                }
            },
        ));

        subscriptions.push(cx.subscribe(
            &step_retry_input,
            |this, state, event: &InputEvent, cx| {
                if matches!(event, InputEvent::Change) {
                    let raw = state.read(cx).value().trim().to_string();
                    let val = raw.parse::<u32>().unwrap_or(0).min(10);
                    this.mutate_active_step(cx, |st| st.retry_count = val);
                }
            },
        ));

        subscriptions.push(cx.subscribe_in(
            &var_popover_input,
            window,
            |this, state, event: &InputEvent, window, cx| {
                if matches!(event, InputEvent::PressEnter { .. }) {
                    if let Some(key) = this.active_var_popover.clone() {
                        let new_val = state.read(cx).value().to_string();
                        let as_secret = this.var_popover_as_secret;
                        cx.defer_in(window, move |this, window, cx| {
                            this.upsert_active_env_variable_with_secret(
                                &key,
                                new_val,
                                Some(as_secret),
                                window,
                                cx,
                            );
                            this.active_var_popover = None;
                            this.var_popover_pinned = false;
                            cx.notify();
                        });
                    }
                }
            },
        ));

        subscriptions.push(cx.subscribe(
            &settings_timeout_input,
            |this, state, event: &InputEvent, cx| {
                if matches!(event, InputEvent::Change) {
                    if let Ok(ms) = state.read(cx).value().trim().parse::<u64>() {
                        this.workspace.settings.request_timeout_ms = ms.clamp(100, 300_000);
                        this.dirty = true;
                        cx.notify();
                    }
                }
            },
        ));

        subscriptions.push(cx.subscribe(
            &settings_history_input,
            |this, state, event: &InputEvent, cx| {
                if matches!(event, InputEvent::Change) {
                    if let Ok(n) = state.read(cx).value().trim().parse::<usize>() {
                        this.workspace.settings.history_limit = n.clamp(1, 5000);
                        this.dirty = true;
                        cx.notify();
                    }
                }
            },
        ));

        subscriptions.push(cx.subscribe(
            &settings_retention_input,
            |this, state, event: &InputEvent, cx| {
                if matches!(event, InputEvent::Change) {
                    if let Ok(n) = state.read(cx).value().trim().parse::<usize>() {
                        this.workspace.settings.report_retention = n.clamp(1, 1000);
                        this.dirty = true;
                        cx.notify();
                    }
                }
            },
        ));

        subscriptions.push(cx.subscribe(
            &settings_proxy_input,
            |this, state, event: &InputEvent, cx| {
                if matches!(event, InputEvent::Change) {
                    let v = state.read(cx).value().trim().to_string();
                    this.workspace.settings.proxy_url = if v.is_empty() { None } else { Some(v) };
                    this.dirty = true;
                    cx.notify();
                }
            },
        ));

        subscriptions.push(cx.subscribe(
            &request_name_input,
            |this, state, event: &InputEvent, cx| {
                if matches!(event, InputEvent::Change) {
                    let val = state.read(cx).value().to_string();
                    this.mutate_selected_request(cx, |req| req.name = val);
                }
            },
        ));

        subscriptions.push(cx.subscribe(
            &request_desc_input,
            |this, state, event: &InputEvent, cx| {
                if matches!(event, InputEvent::Change) {
                    let val = state.read(cx).value().to_string();
                    this.mutate_selected_request(cx, |req| req.description = Some(val));
                }
            },
        ));

        subscriptions.push(cx.subscribe_in(
            &url_input,
            window,
            |this, state, event: &InputEvent, window, cx| match event {
                InputEvent::Change => {
                    let val = state.read(cx).value().to_string();
                    if perseid_core::import::is_curl_command(&val) {
                        if let Ok(parsed) = perseid_core::import::parse_curl_command(&val) {
                            this.mutate_selected_request(cx, |req| {
                                req.method = parsed.method;
                                req.url = parsed.url.clone();
                                if !parsed.headers.is_empty() {
                                    req.headers = parsed.headers.clone();
                                }
                                if !matches!(parsed.body, RequestBody::None) {
                                    req.body = parsed.body.clone();
                                }
                            });
                            this.notice =
                                Some(("Parsed cURL command into request.".to_string(), false));
                            // Defer input sync so we never re-entrantly update `url_input` inside its own Change handler.
                            cx.defer_in(window, |this, window, cx| {
                                this.sync_inputs_from_selected_request(window, cx);
                                cx.notify();
                            });
                            return;
                        }
                    }
                    this.mutate_selected_request(cx, |req| req.url = val);
                }
                InputEvent::PressEnter { .. } => {
                    // Defer send so `url_input` finishes its Enter handling before any state/input updates occur.
                    cx.defer_in(window, |this, window, cx| {
                        this.send_active_request(window, cx);
                    });
                }
                _ => {}
            },
        ));

        subscriptions.push(cx.subscribe(
            &timeout_input,
            |this, state, event: &InputEvent, cx| {
                if matches!(event, InputEvent::Change) {
                    let raw = state.read(cx).value().to_string();
                    if let Ok(ms) = raw.trim().parse::<u64>() {
                        this.mutate_selected_request(cx, |req| {
                            req.timeout_ms = ms.clamp(100, 300_000)
                        });
                    }
                }
            },
        ));

        subscriptions.push(cx.subscribe(
            &body_editor,
            |this, state, event: &InputEvent, cx| {
                if matches!(event, InputEvent::Change) {
                    let content = state.read(cx).value().to_string();
                    this.mutate_selected_request(cx, |req| {
                        if let RequestBody::Raw { content: dst, .. } = &mut req.body {
                            *dst = content;
                        }
                    });
                }
            },
        ));

        subscriptions.push(cx.subscribe(
            &pre_script_editor,
            |this, state, event: &InputEvent, cx| {
                if matches!(event, InputEvent::Change) {
                    let code = state.read(cx).value().to_string();
                    this.mutate_selected_request(cx, |req| {
                        let scripts = req.scripts.get_or_insert_with(RequestScripts::default);
                        scripts.pre_request = if code.is_empty() { None } else { Some(code) };
                    });
                }
            },
        ));

        subscriptions.push(cx.subscribe(
            &post_script_editor,
            |this, state, event: &InputEvent, cx| {
                if matches!(event, InputEvent::Change) {
                    let code = state.read(cx).value().to_string();
                    this.mutate_selected_request(cx, |req| {
                        let scripts = req.scripts.get_or_insert_with(RequestScripts::default);
                        scripts.post_response = if code.is_empty() { None } else { Some(code) };
                    });
                }
            },
        ));

        let notice = if existed {
            None
        } else {
            Some((
                format!(
                    "Started with sample workspace (will save to {})",
                    workspace_path.display()
                ),
                false,
            ))
        };

        let mut app = Self {
            focus_handle: cx.focus_handle(),
            workspace_path,
            workspace,
            history,
            run_reports,
            dark: true,
            section: Section::Collections,
            dirty: !existed,
            dirty_request_ids: HashSet::new(),
            notice,
            open_request_ids,
            selected_request_id: first_req_id,
            collapsed_ids: HashSet::new(),
            request_tab: RequestTab::Params,
            script_editor_tab: ScriptEditorTab::PostResponse,
            response_tab: ResponseTab::Body,
            split_layout: true,
            sending: false,
            responses: HashMap::new(),
            previous_responses: HashMap::new(),
            script_results: HashMap::new(),
            method_menu_open: false,
            env_menu_open: false,
            palette_open: false,
            import_open: false,
            active_var_popover: None,
            var_popover_pinned: false,
            var_popover_as_secret: false,
            revealed_secret_ids: HashSet::new(),
            snippet_lang: SnippetLanguage::Curl,
            resolve_snippet_vars: false,
            selected_env_id,
            selected_history_id,
            selected_sequence_id,
            active_step_id: None,
            seq_inspector_tab: SeqInspectorTab::General,
            seq_last_report: None,
            selected_report_id,
            running_sequence: false,
            stream_connected: false,
            stream_stop_flag: Arc::new(AtomicBool::new(false)),
            stream_events: Vec::new(),
            filter_input,
            palette_input,
            var_popover_input,
            import_name_input,
            import_editor,
            env_name_input,
            seq_name_input,
            step_delay_input,
            step_retry_input,
            step_field_inputs: HashMap::new(),
            step_field_subs: HashMap::new(),
            history_filter_input,
            stream_url_input,
            settings_timeout_input,
            settings_history_input,
            settings_retention_input,
            settings_proxy_input,
            request_name_input,
            request_desc_input,
            url_input,
            timeout_input,
            body_editor,
            pre_script_editor,
            post_script_editor,
            response_editor,
            kv_inputs: HashMap::new(),
            kv_subscriptions: HashMap::new(),
            _subscriptions: subscriptions,
        };

        app.sync_inputs_from_selected_request(window, cx);
        app.sync_env_inputs(window, cx);
        app.sync_sequence_name_input(window, cx);
        app
    }

    pub fn palette(&self) -> PerseidPalette {
        PerseidPalette::for_mode(self.dark)
    }

    pub fn toggle_theme(&mut self, cx: &mut Context<Self>) {
        self.dark = !self.dark;
        apply_perseid_theme(self.dark, cx);
        cx.notify();
    }

    pub fn save_workspace_now(&mut self, cx: &mut Context<Self>) {
        match save_workspace(&self.workspace_path, &self.workspace) {
            Ok(()) => {
                self.dirty = false;
                self.dirty_request_ids.clear();
                self.notice = Some((
                    "Workspace saved locally (secrets encrypted via Windows DPAPI).".to_string(),
                    false,
                ));
            }
            Err(err) => {
                self.notice = Some((format!("Failed to save workspace: {err}"), true));
            }
        }
        cx.notify();
    }

    pub fn reload_workspace_from_disk(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        match load_workspace(&self.workspace_path) {
            Ok((ws, _)) => {
                self.workspace = ws;
                self.history = load_history(&self.workspace_path).unwrap_or_default();
                self.run_reports = load_run_reports(&self.workspace_path).unwrap_or_default();
                self.dirty = false;
                self.dirty_request_ids.clear();
                self.kv_inputs.clear();
                self.kv_subscriptions.clear();
                self.sync_inputs_from_selected_request(window, cx);
                self.sync_env_inputs(window, cx);
                self.notice = Some(("Workspace reloaded from disk.".to_string(), false));
            }
            Err(err) => {
                self.notice = Some((format!("Failed to reload workspace: {err}"), true));
            }
        }
        cx.notify();
    }

    pub fn mutate_selected_request(
        &mut self,
        cx: &mut Context<Self>,
        mutator: impl FnOnce(&mut RequestDefinition),
    ) {
        let Some(req_id) = self.selected_request_id.clone() else {
            return;
        };
        if let Some(req) = self.workspace.find_request_mut(&req_id) {
            mutator(req);
            self.dirty = true;
            self.dirty_request_ids.insert(req_id);
            cx.notify();
        }
    }

    pub fn select_request(&mut self, id: String, window: &mut Window, cx: &mut Context<Self>) {
        if !self.open_request_ids.contains(&id) {
            self.open_request_ids.push(id.clone());
        }
        self.selected_request_id = Some(id);
        self.import_open = false;
        self.method_menu_open = false;
        self.active_var_popover = None;
        self.sync_inputs_from_selected_request(window, cx);
        self.sync_response_editor(window, cx);
        cx.notify();
    }

    pub fn close_request_tab(&mut self, id: &str, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(pos) = self.open_request_ids.iter().position(|x| x == id) {
            self.open_request_ids.remove(pos);
            if self.selected_request_id.as_deref() == Some(id) {
                let next = if pos < self.open_request_ids.len() {
                    Some(self.open_request_ids[pos].clone())
                } else {
                    self.open_request_ids.last().cloned()
                };
                self.selected_request_id = next;
                self.sync_inputs_from_selected_request(window, cx);
                self.sync_response_editor(window, cx);
            }
            cx.notify();
        }
    }

    pub fn sync_inputs_from_selected_request(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(req_id) = self.selected_request_id.as_deref() else {
            return;
        };
        let Some(req) = self.workspace.find_request(req_id).cloned() else {
            return;
        };

        self.request_name_input
            .update(cx, |s, cx| s.set_value(req.name.clone(), window, cx));
        self.request_desc_input.update(cx, |s, cx| {
            s.set_value(req.description.clone().unwrap_or_default(), window, cx)
        });
        self.url_input
            .update(cx, |s, cx| s.set_value(req.url.clone(), window, cx));
        self.timeout_input.update(cx, |s, cx| {
            s.set_value(req.timeout_ms.to_string(), window, cx)
        });

        let body_text = match &req.body {
            RequestBody::Raw { content, .. } => content.clone(),
            _ => String::new(),
        };
        self.body_editor
            .update(cx, |s, cx| s.set_value(body_text, window, cx));
        let pre_code = req
            .scripts
            .as_ref()
            .and_then(|s| s.pre_request.clone())
            .unwrap_or_default();
        let post_code = req
            .scripts
            .as_ref()
            .and_then(|s| s.post_response.clone())
            .unwrap_or_default();
        self.pre_script_editor
            .update(cx, |s, cx| s.set_value(pre_code, window, cx));
        self.post_script_editor
            .update(cx, |s, cx| s.set_value(post_code, window, cx));

        for row in &req.query {
            self.ensure_kv_input_pair(&row.id, &row.key, &row.value, KvKind::Query, window, cx);
        }
        for row in &req.headers {
            self.ensure_kv_input_pair(&row.id, &row.key, &row.value, KvKind::Header, window, cx);
        }
        if let RequestBody::Urlencoded { fields } = &req.body {
            for row in fields {
                self.ensure_kv_input_pair(
                    &row.id,
                    &row.key,
                    &row.value,
                    KvKind::UrlEncoded,
                    window,
                    cx,
                );
            }
        }
    }

    pub fn sync_env_inputs(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(eid) = self.selected_env_id.as_deref() {
            if let Some(env) = self.workspace.environments.iter().find(|e| e.id == eid) {
                let name = env.name.clone();
                self.env_name_input
                    .update(cx, |s, cx| s.set_value(name, window, cx));
            }
        }
        let envs = self.workspace.environments.clone();
        for env in envs {
            for var in env.variables {
                self.ensure_kv_input_pair(
                    &var.id,
                    &var.key,
                    &var.value,
                    KvKind::EnvVar,
                    window,
                    cx,
                );
            }
        }
    }

    pub fn sync_sequence_name_input(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(sid) = self.selected_sequence_id.as_deref() {
            if let Some(seq) = self.workspace.sequences.iter().find(|s| s.id == sid) {
                let name = seq.name.clone();
                self.seq_name_input
                    .update(cx, |s, cx| s.set_value(name, window, cx));
            }
        }
    }

    pub fn ensure_kv_input_pair(
        &mut self,
        row_id: &str,
        key: &str,
        value: &str,
        kind: KvKind,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.kv_inputs.contains_key(row_id) {
            return;
        }
        let key_str = key.to_string();
        let val_str = value.to_string();
        let key_input = cx.new(|cx| {
            InputState::new(window, cx)
                .placeholder("Key")
                .default_value(key_str)
        });
        let val_input = cx.new(|cx| {
            InputState::new(window, cx)
                .placeholder(if kind == KvKind::EnvVar {
                    "Value (or enter new secret)"
                } else {
                    "Value / {{variables}}"
                })
                .default_value(val_str)
        });

        let id_k = row_id.to_string();
        let sub_k = cx.subscribe(&key_input, move |this, state, event: &InputEvent, cx| {
            if matches!(event, InputEvent::Change) {
                let text = state.read(cx).value().to_string();
                this.update_kv_field(kind, &id_k, true, text, cx);
            }
        });

        let id_v = row_id.to_string();
        let sub_v = cx.subscribe(&val_input, move |this, state, event: &InputEvent, cx| {
            if matches!(event, InputEvent::Change) {
                let text = state.read(cx).value().to_string();
                this.update_kv_field(kind, &id_v, false, text, cx);
            }
        });

        self.kv_inputs
            .insert(row_id.to_string(), (key_input, val_input));
        self.kv_subscriptions
            .insert(row_id.to_string(), vec![sub_k, sub_v]);
    }

    fn update_kv_field(
        &mut self,
        kind: KvKind,
        row_id: &str,
        is_key: bool,
        text: String,
        cx: &mut Context<Self>,
    ) {
        match kind {
            KvKind::Query => {
                self.mutate_selected_request(cx, |req| {
                    if let Some(row) = req.query.iter_mut().find(|r| r.id == row_id) {
                        if is_key {
                            row.key = text;
                        } else {
                            row.value = text;
                        }
                    }
                });
            }
            KvKind::Header => {
                self.mutate_selected_request(cx, |req| {
                    if let Some(row) = req.headers.iter_mut().find(|r| r.id == row_id) {
                        if is_key {
                            row.key = text;
                        } else {
                            row.value = text;
                        }
                    }
                });
            }
            KvKind::UrlEncoded => {
                self.mutate_selected_request(cx, |req| {
                    if let RequestBody::Urlencoded { fields } = &mut req.body {
                        if let Some(row) = fields.iter_mut().find(|r| r.id == row_id) {
                            if is_key {
                                row.key = text;
                            } else {
                                row.value = text;
                            }
                        }
                    }
                });
            }
            KvKind::EnvVar => {
                for env in &mut self.workspace.environments {
                    if let Some(var) = env.variables.iter_mut().find(|v| v.id == row_id) {
                        if is_key {
                            var.key = text;
                        } else {
                            var.value = text;
                            if var.secret {
                                var.has_value = Some(!var.value.is_empty());
                                // User entered a new secret value: replace old ciphertext on next save.
                                if !var.value.is_empty() {
                                    var.encrypted_value = None;
                                }
                            }
                        }
                        self.dirty = true;
                        cx.notify();
                        break;
                    }
                }
            }
        }
    }

    pub fn upsert_active_env_variable_with_secret(
        &mut self,
        key: &str,
        value: String,
        as_secret: Option<bool>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let trimmed = key.trim();
        if trimmed.is_empty() {
            return;
        }
        let target_id = if let Some(id) = self.workspace.settings.active_environment_id.clone() {
            id
        } else if let Some(first) = self.workspace.environments.first() {
            let id = first.id.clone();
            self.workspace.settings.active_environment_id = Some(id.clone());
            id
        } else {
            let env = Environment {
                id: create_id(),
                name: "Default".to_string(),
                variables: Vec::new(),
            };
            let id = env.id.clone();
            self.workspace.environments.push(env);
            self.workspace.settings.active_environment_id = Some(id.clone());
            self.selected_env_id = Some(id.clone());
            id
        };

        let mut updated_var_id: Option<String> = None;
        if let Some(env) = self
            .workspace
            .environments
            .iter_mut()
            .find(|e| e.id == target_id)
        {
            if let Some(existing) = env.variables.iter_mut().find(|v| v.key.trim() == trimmed) {
                existing.enabled = true;
                existing.value = value.clone();
                if existing.secret {
                    existing.has_value = Some(!value.is_empty());
                    existing.encrypted_value = None;
                }
                updated_var_id = Some(existing.id.clone());
            } else {
                let vid = create_id();
                let secret_flag = as_secret.unwrap_or(false);
                env.variables.push(EnvironmentVariable {
                    id: vid.clone(),
                    key: trimmed.to_string(),
                    value: value.clone(),
                    enabled: true,
                    secret: secret_flag,
                    has_value: if secret_flag {
                        Some(!value.is_empty())
                    } else {
                        None
                    },
                    encrypted_value: None,
                });
                updated_var_id = Some(vid);
            }
        }

        if let Some(vid) = updated_var_id {
            if let Some((_, val_input)) = self.kv_inputs.get(&vid).cloned() {
                val_input.update(cx, |s, cx| s.set_value(value.clone(), window, cx));
            } else {
                self.ensure_kv_input_pair(&vid, trimmed, &value, KvKind::EnvVar, window, cx);
            }
        }

        self.dirty = true;
        self.notice = Some((format!("Updated {{{{{trimmed}}}}} in active environment."), false));
        cx.notify();
    }

    pub fn open_variable_popover(
        &mut self,
        var_name: String,
        pin: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if pin && self.var_popover_pinned && self.active_var_popover.as_deref() == Some(var_name.as_str()) {
            self.active_var_popover = None;
            self.var_popover_pinned = false;
            cx.notify();
            return;
        }
        let changed_var = self.active_var_popover.as_deref() != Some(var_name.as_str());
        if changed_var {
            let env_match = self.workspace.active_environment().and_then(|env| {
                env.variables
                    .iter()
                    .find(|v| v.key.trim() == var_name.as_str())
            });
            let current_val = env_match
                .filter(|v| !v.secret)
                .map(|v| v.value.clone())
                .unwrap_or_default();
            self.var_popover_as_secret = env_match.is_some_and(|v| v.secret);
            self.var_popover_input
                .update(cx, |s, cx| s.set_value(current_val, window, cx));
        }
        self.active_var_popover = Some(var_name);
        if pin {
            self.var_popover_pinned = true;
        }
        cx.notify();
    }

    pub fn sync_response_editor(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let formatted = self
            .selected_request_id
            .as_deref()
            .and_then(|id| self.responses.get(id))
            .map(|resp| {
                if let Some(err) = &resp.error {
                    format!("Error: {err}")
                } else {
                    pretty_format_body(&resp.body_preview)
                }
            })
            .unwrap_or_default();

        self.response_editor
            .update(cx, |s, cx| s.set_value(formatted, window, cx));
    }

    pub fn send_active_request(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.sending {
            return;
        }
        let Some(req_id) = self.selected_request_id.clone() else {
            return;
        };
        let Some(mut req) = self.workspace.find_request(&req_id).cloned() else {
            return;
        };

        let normalized = normalize_http_url(&req.url);
        if normalized != req.url {
            req.url = normalized.clone();
            self.mutate_selected_request(cx, |draft| draft.url = normalized.clone());
            let norm_for_input = normalized;
            cx.defer_in(window, move |this, window, cx| {
                this.url_input
                    .update(cx, |s, cx| s.set_value(norm_for_input, window, cx));
            });
        }

        if let Some(prev) = self.responses.get(&req_id).cloned() {
            if prev.error.is_none() {
                self.previous_responses.insert(req_id.clone(), prev);
            }
        }

        let effective = resolve_effective_request(&req, &self.workspace.collections);
        let mut runtime = RuntimeContext::from_environment(
            self.workspace.active_environment(),
            &self.workspace.settings,
        );
        let mut secret_keys: HashSet<String> = self
            .workspace
            .active_environment()
            .map(|e| {
                e.variables
                    .iter()
                    .filter(|v| v.secret && !v.key.trim().is_empty())
                    .map(|v| v.key.trim().to_string())
                    .collect()
            })
            .unwrap_or_default();
        let mut secret_values: Vec<String> = runtime.secrets_by_id.values().cloned().collect();
        let ws_path = self.workspace_path.clone();
        let history_limit = self.workspace.settings.history_limit;

        self.sending = true;
        self.notice = None;
        cx.notify();

        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let mut script_summary = ScriptExecutionSummary::default();
            let mut all_mutations: Vec<EnvironmentMutation> = Vec::new();

            // 1. Pre-request script
            if let Some(pre_code) = effective
                .scripts
                .as_ref()
                .and_then(|s| s.pre_request.as_deref())
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                let pre_out = run_request_script(
                    ScriptPhase::PreRequest,
                    pre_code,
                    &effective,
                    None,
                    &runtime.variables,
                    &secret_keys,
                    &secret_values,
                );
                for m in &pre_out.mutations {
                    if m.action == "unset" {
                        runtime.variables.remove(&m.key);
                    } else {
                        let val = m.value.clone().unwrap_or_default();
                        runtime.variables.insert(m.key.clone(), val.clone());
                        if m.secret == Some(true) {
                            secret_keys.insert(m.key.clone());
                            if !val.is_empty() && !secret_values.contains(&val) {
                                secret_values.push(val);
                            }
                        }
                    }
                }
                all_mutations.extend(pre_out.mutations);
                script_summary.pre_request = Some(pre_out.result);
            }

            // 2. Execute HTTP request
            let summary = execute_http_request(&effective, &runtime);

            // 3. Post-response script
            if let Some(post_code) = effective
                .scripts
                .as_ref()
                .and_then(|s| s.post_response.as_deref())
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                let post_out = run_request_script(
                    ScriptPhase::PostResponse,
                    post_code,
                    &effective,
                    Some(&summary),
                    &runtime.variables,
                    &secret_keys,
                    &secret_values,
                );
                all_mutations.extend(post_out.mutations);
                script_summary.post_response = Some(post_out.result);
            }

            let entry = HistoryEntry {
                id: create_id(),
                request: effective,
                response: Some(summary.clone()),
                started_at: Utc::now().to_rfc3339(),
            };
            let updated_history = append_history_entry(&ws_path, entry, history_limit).ok();
            let _ = tx.send((summary, script_summary, all_mutations, updated_history));
        });

        cx.spawn_in(window, async move |this, cx| {
            let (summary, script_summary, all_mutations, updated_history) = loop {
                match rx.try_recv() {
                    Ok(res) => break res,
                    Err(std::sync::mpsc::TryRecvError::Empty) => {
                        cx.background_executor()
                            .timer(std::time::Duration::from_millis(25))
                            .await;
                    }
                    Err(std::sync::mpsc::TryRecvError::Disconnected) => {
                        let _ = this.update_in(cx, |this, _, cx| {
                            this.sending = false;
                            this.notice = Some((
                                "HTTP worker terminated unexpectedly.".to_string(),
                                true,
                            ));
                            cx.notify();
                        });
                        return;
                    }
                }
            };
            let _ = this.update_in(cx, |this, window, cx| {
                this.sending = false;
                this.responses.insert(req_id.clone(), summary);
                if script_summary.pre_request.is_some() || script_summary.post_response.is_some() {
                    this.script_results.insert(req_id.clone(), script_summary);
                } else {
                    this.script_results.remove(&req_id);
                }
                if !all_mutations.is_empty() {
                    this.apply_script_mutations(all_mutations, window, cx);
                }
                if let Some(entries) = updated_history {
                    this.history = entries;
                    if this.selected_history_id.is_none() {
                        this.selected_history_id = this.history.first().map(|h| h.id.clone());
                    }
                }
                this.sync_response_editor(window, cx);
                cx.notify();
            });
        })
        .detach();
    }

    pub fn apply_script_mutations(
        &mut self,
        mutations: Vec<EnvironmentMutation>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if mutations.is_empty() {
            return;
        }
        let target_id = if let Some(id) = self.workspace.settings.active_environment_id.clone() {
            id
        } else if let Some(first) = self.workspace.environments.first() {
            let id = first.id.clone();
            self.workspace.settings.active_environment_id = Some(id.clone());
            id
        } else {
            let env = Environment {
                id: create_id(),
                name: "Default".to_string(),
                variables: Vec::new(),
            };
            let id = env.id.clone();
            self.workspace.environments.push(env);
            self.workspace.settings.active_environment_id = Some(id.clone());
            self.selected_env_id = Some(id.clone());
            id
        };

        let mut synced_updates: Vec<(String, String, String)> = Vec::new();
        let mut removed_ids: Vec<String> = Vec::new();

        if let Some(env) = self
            .workspace
            .environments
            .iter_mut()
            .find(|e| e.id == target_id)
        {
            for m in mutations {
                let key = m.key.trim().to_string();
                if key.is_empty() {
                    continue;
                }
                if m.action == "unset" {
                    for v in &env.variables {
                        if v.key.trim() == key {
                            removed_ids.push(v.id.clone());
                        }
                    }
                    env.variables.retain(|v| v.key.trim() != key);
                } else {
                    let val = m.value.unwrap_or_default();
                    if let Some(existing) = env.variables.iter_mut().find(|v| v.key.trim() == key) {
                        existing.enabled = true;
                        existing.value = val.clone();
                        if let Some(sec) = m.secret {
                            existing.secret = sec;
                        }
                        if existing.secret {
                            existing.has_value = Some(!val.is_empty());
                            existing.encrypted_value = None;
                        }
                        synced_updates.push((existing.id.clone(), key, val));
                    } else {
                        let vid = create_id();
                        let is_secret = m.secret.unwrap_or(false);
                        env.variables.push(EnvironmentVariable {
                            id: vid.clone(),
                            key: key.clone(),
                            value: val.clone(),
                            enabled: true,
                            secret: is_secret,
                            has_value: if is_secret {
                                Some(!val.is_empty())
                            } else {
                                None
                            },
                            encrypted_value: None,
                        });
                        synced_updates.push((vid, key, val));
                    }
                }
            }
        }

        for rid in removed_ids {
            self.kv_inputs.remove(&rid);
            self.kv_subscriptions.remove(&rid);
            self.revealed_secret_ids.remove(&rid);
        }
        for (vid, key, val) in synced_updates {
            if let Some((_, val_input)) = self.kv_inputs.get(&vid).cloned() {
                val_input.update(cx, |s, cx| s.set_value(val, window, cx));
            } else {
                self.ensure_kv_input_pair(&vid, &key, &val, KvKind::EnvVar, window, cx);
            }
        }

        self.dirty = true;
    }

    pub fn insert_script_snippet(
        &mut self,
        phase: ScriptPhase,
        snippet: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let editor = match phase {
            ScriptPhase::PreRequest => self.pre_script_editor.clone(),
            ScriptPhase::PostResponse => self.post_script_editor.clone(),
        };
        let existing = editor.read(cx).value().to_string();
        let next = if existing.trim().is_empty() {
            snippet.to_string()
        } else {
            format!("{}\n\n{}", existing.trim_end(), snippet)
        };
        editor.update(cx, |s, cx| s.set_value(next.clone(), window, cx));
        self.mutate_selected_request(cx, |req| {
            let scripts = req.scripts.get_or_insert_with(RequestScripts::default);
            match phase {
                ScriptPhase::PreRequest => scripts.pre_request = Some(next),
                ScriptPhase::PostResponse => scripts.post_response = Some(next),
            }
        });
        self.request_tab = RequestTab::Scripts;
        self.script_editor_tab = match phase {
            ScriptPhase::PreRequest => ScriptEditorTab::PreRequest,
            ScriptPhase::PostResponse => ScriptEditorTab::PostResponse,
        };
        cx.notify();
    }

    pub fn run_selected_sequence(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.running_sequence {
            return;
        }
        let Some(seq_id) = self.selected_sequence_id.clone() else {
            return;
        };
        let Some(sequence) = self
            .workspace
            .sequences
            .iter()
            .find(|s| s.id == seq_id)
            .cloned()
        else {
            return;
        };
        let workspace_snapshot = self.workspace.clone();
        let ws_path = self.workspace_path.clone();
        let retention = self.workspace.settings.report_retention;

        self.running_sequence = true;
        self.notice = Some((format!("Running sequence \"{}\"…", sequence.name), false));
        cx.notify();

        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let report = execute_sequence(&sequence, &workspace_snapshot);
            let reports = append_run_report(&ws_path, report.clone(), retention).ok();
            let _ = tx.send((report, reports));
        });

        cx.spawn_in(window, async move |this, cx| {
            let (report, reports) = loop {
                match rx.try_recv() {
                    Ok(res) => break res,
                    Err(std::sync::mpsc::TryRecvError::Empty) => {
                        cx.background_executor()
                            .timer(std::time::Duration::from_millis(40))
                            .await;
                    }
                    Err(std::sync::mpsc::TryRecvError::Disconnected) => {
                        let _ = this.update_in(cx, |this, _, cx| {
                            this.running_sequence = false;
                            this.notice = Some((
                                "Sequence worker terminated unexpectedly.".to_string(),
                                true,
                            ));
                            cx.notify();
                        });
                        return;
                    }
                }
            };
            let _ = this.update_in(cx, |this, _, cx| {
                this.running_sequence = false;
                let ok = report.status == "passed";
                let report_id = report.id.clone();
                this.seq_last_report = Some(report.clone());
                if let Some(list) = reports {
                    this.run_reports = list;
                } else {
                    this.run_reports.insert(0, report);
                }
                this.selected_report_id = Some(report_id);
                this.notice = Some((
                    if ok {
                        "Sequence run passed — view details in Reports.".to_string()
                    } else {
                        "Sequence run failed — inspect step breakdown in Reports.".to_string()
                    },
                    !ok,
                ));
                cx.notify();
            });
        })
        .detach();
    }

    pub fn commit_import(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let raw = self.import_editor.read(cx).value().to_string();
        let name_override = self.import_name_input.read(cx).value().to_string();
        match import_content(&raw, Some(name_override.as_str())) {
            Ok(res) => {
                let first_id = res
                    .collections
                    .first()
                    .and_then(|c| c.requests.first().map(|r| r.id.clone()));
                let count = res.request_count;
                let fmt = res.format.label();
                self.workspace.collections.extend(res.collections);
                self.dirty = true;
                self.import_open = false;
                self.import_editor
                    .update(cx, |s, cx| s.set_value("", window, cx));
                self.import_name_input
                    .update(cx, |s, cx| s.set_value("", window, cx));
                if let Some(req_id) = first_id {
                    self.select_request(req_id, window, cx);
                }
                self.notice = Some((format!("Imported {count} request(s) from {fmt}."), false));
                cx.notify();
            }
            Err(err) => {
                self.notice = Some((err, true));
                cx.notify();
            }
        }
    }

    pub fn create_new_collection(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let mut col = Collection::new(format!(
            "Collection {}",
            self.workspace.collections.len() + 1
        ));
        let req = RequestDefinition::new_default(self.workspace.settings.request_timeout_ms);
        let req_id = req.id.clone();
        col.requests.push(req);
        self.workspace.collections.push(col);
        self.dirty = true;
        self.select_request(req_id, window, cx);
    }

    pub fn create_new_request_in_collection(
        &mut self,
        collection_idx: usize,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.workspace.collections.is_empty() {
            self.create_new_collection(window, cx);
            return;
        }
        let idx = collection_idx.min(self.workspace.collections.len() - 1);
        let req = RequestDefinition::new_default(self.workspace.settings.request_timeout_ms);
        let req_id = req.id.clone();
        self.workspace.collections[idx].requests.push(req);
        self.dirty = true;
        self.select_request(req_id, window, cx);
    }

    pub fn duplicate_selected_request(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(req_id) = self.selected_request_id.clone() else {
            return;
        };
        let Some(orig) = self.workspace.find_request(&req_id).cloned() else {
            return;
        };
        let copy = orig.clone_with_fresh_ids(true);
        let copy_id = copy.id.clone();
        if let Some(col) = self.workspace.collections.first_mut() {
            col.requests.push(copy);
            self.dirty = true;
            self.select_request(copy_id, window, cx);
        }
    }

    pub fn delete_selected_request(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(req_id) = self.selected_request_id.clone() else {
            return;
        };
        if self.workspace.remove_request(&req_id) {
            self.dirty = true;
            self.dirty_request_ids.remove(&req_id);
            self.responses.remove(&req_id);
            self.close_request_tab(&req_id, window, cx);
        }
    }

    pub fn add_kv_row(&mut self, kind: KvKind, window: &mut Window, cx: &mut Context<Self>) {
        match kind {
            KvKind::Query => {
                let row = KeyValue::new("", "");
                let row_id = row.id.clone();
                self.mutate_selected_request(cx, |req| req.query.push(row));
                self.ensure_kv_input_pair(&row_id, "", "", KvKind::Query, window, cx);
            }
            KvKind::Header => {
                let row = KeyValue::new("", "");
                let row_id = row.id.clone();
                self.mutate_selected_request(cx, |req| req.headers.push(row));
                self.ensure_kv_input_pair(&row_id, "", "", KvKind::Header, window, cx);
            }
            KvKind::UrlEncoded => {
                let row = KeyValue::new("", "");
                let row_id = row.id.clone();
                self.mutate_selected_request(cx, |req| {
                    if let RequestBody::Urlencoded { fields } = &mut req.body {
                        fields.push(row);
                    }
                });
                self.ensure_kv_input_pair(&row_id, "", "", KvKind::UrlEncoded, window, cx);
            }
            KvKind::EnvVar => {
                if let Some(env_id) = self.selected_env_id.clone() {
                    let var = EnvironmentVariable {
                        id: create_id(),
                        key: String::new(),
                        value: String::new(),
                        enabled: true,
                        secret: false,
                        has_value: None,
                        encrypted_value: None,
                    };
                    let var_id = var.id.clone();
                    if let Some(env) = self
                        .workspace
                        .environments
                        .iter_mut()
                        .find(|e| e.id == env_id)
                    {
                        env.variables.push(var);
                        self.dirty = true;
                        self.ensure_kv_input_pair(&var_id, "", "", KvKind::EnvVar, window, cx);
                        cx.notify();
                    }
                }
            }
        }
    }

    pub fn format_request_json(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let current = self.body_editor.read(cx).value().to_string();
        match serde_json::from_str::<serde_json::Value>(&current) {
            Ok(val) => {
                if let Ok(pretty) = serde_json::to_string_pretty(&val) {
                    self.body_editor
                        .update(cx, |s, cx| s.set_value(pretty.clone(), window, cx));
                    self.mutate_selected_request(cx, |req| {
                        if let RequestBody::Raw { content, .. } = &mut req.body {
                            *content = pretty;
                        }
                    });
                }
            }
            Err(err) => {
                self.notice = Some((format!("Invalid JSON: {err}"), true));
                cx.notify();
            }
        }
    }

    pub fn create_new_sequence(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let seq = SequenceDefinition {
            id: create_id(),
            name: format!("Sequence {}", self.workspace.sequences.len() + 1),
            description: Some(String::new()),
            steps: Vec::new(),
            extra: BTreeMap::new(),
        };
        let sid = seq.id.clone();
        self.workspace.sequences.push(seq);
        self.selected_sequence_id = Some(sid);
        self.active_step_id = None;
        self.seq_last_report = None;
        self.dirty = true;
        self.sync_sequence_name_input(window, cx);
        cx.notify();
    }

    pub fn select_sequence_step(
        &mut self,
        step_id: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.active_step_id = Some(step_id.clone());
        let parsed = self
            .selected_sequence_id
            .as_deref()
            .and_then(|sid| self.workspace.sequences.iter().find(|s| s.id == sid))
            .and_then(|seq| {
                seq.steps
                    .iter()
                    .filter_map(parse_step)
                    .find(|st| st.id == step_id)
            });

        if let Some(st) = parsed {
            self.step_delay_input
                .update(cx, |s, cx| s.set_value(st.delay_ms.to_string(), window, cx));
            self.step_retry_input.update(cx, |s, cx| {
                s.set_value(st.retry_count.to_string(), window, cx)
            });
            for ext in &st.extractions {
                self.ensure_step_field_pair(
                    &ext.id,
                    &ext.variable,
                    &ext.path,
                    true,
                    window,
                    cx,
                );
            }
            for rule in &st.assertions {
                let exp_str = match &rule.expected {
                    serde_json::Value::String(s) => s.clone(),
                    serde_json::Value::Null => String::new(),
                    other => other.to_string(),
                };
                self.ensure_step_field_pair(&rule.id, &rule.path, &exp_str, false, window, cx);
            }
        }
        cx.notify();
    }

    pub fn mutate_active_step(
        &mut self,
        cx: &mut Context<Self>,
        mutator: impl FnOnce(&mut ParsedSequenceStep),
    ) {
        let (Some(sid), Some(step_id)) = (
            self.selected_sequence_id.clone(),
            self.active_step_id.clone(),
        ) else {
            return;
        };
        let Some(seq) = self.workspace.sequences.iter_mut().find(|s| s.id == sid) else {
            return;
        };
        for raw in &mut seq.steps {
            if let Some(mut parsed) = parse_step(raw) {
                if parsed.id == step_id {
                    mutator(&mut parsed);
                    if let Ok(updated_val) = serde_json::to_value(&parsed) {
                        *raw = updated_val;
                        self.dirty = true;
                        cx.notify();
                    }
                    break;
                }
            }
        }
    }

    pub fn add_sequence_step(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(sid) = self.selected_sequence_id.clone() else {
            return;
        };
        let Some(first_req_id) = self.workspace.first_request_id() else {
            self.notice = Some((
                "Create at least one saved request in Collections first.".to_string(),
                true,
            ));
            cx.notify();
            return;
        };
        let step_id = create_id();
        let step = ParsedSequenceStep {
            id: step_id.clone(),
            request_id: first_req_id,
            delay_ms: 0,
            retry_count: 0,
            retry_delay_ms: 0,
            continue_on_failure: false,
            extractions: Vec::new(),
            assertions: vec![AssertionRule {
                id: create_id(),
                source: "status".to_string(),
                path: String::new(),
                operator: "equals".to_string(),
                expected: serde_json::json!(200),
            }],
        };
        if let Some(seq) = self.workspace.sequences.iter_mut().find(|s| s.id == sid) {
            if let Ok(val) = serde_json::to_value(&step) {
                seq.steps.push(val);
                self.dirty = true;
                self.seq_inspector_tab = SeqInspectorTab::General;
                self.select_sequence_step(step_id, window, cx);
            }
        }
    }

    pub fn add_step_extraction(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let ext = ExtractionRule {
            id: create_id(),
            variable: "extractedVar".to_string(),
            path: "data.id".to_string(),
            source: "json".to_string(),
            secret: false,
        };
        let eid = ext.id.clone();
        self.mutate_active_step(cx, |st| st.extractions.push(ext));
        self.ensure_step_field_pair(&eid, "extractedVar", "data.id", true, window, cx);
        cx.notify();
    }

    pub fn add_step_assertion(
        &mut self,
        source: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let (path, operator, expected) = match source {
            "status" => ("", "equals", serde_json::json!(200)),
            "responseTime" => ("", "lessThan", serde_json::json!(500)),
            "header" => ("content-type", "contains", serde_json::json!("application/json")),
            "body" => ("", "contains", serde_json::json!("ok")),
            _ => ("id", "exists", serde_json::Value::Null),
        };
        let rule = AssertionRule {
            id: create_id(),
            source: source.to_string(),
            path: path.to_string(),
            operator: operator.to_string(),
            expected: expected.clone(),
        };
        let rid = rule.id.clone();
        let exp_str = match &expected {
            serde_json::Value::String(s) => s.clone(),
            serde_json::Value::Null => String::new(),
            other => other.to_string(),
        };
        self.mutate_active_step(cx, |st| st.assertions.push(rule));
        self.ensure_step_field_pair(&rid, path, &exp_str, false, window, cx);
        cx.notify();
    }

    pub fn ensure_step_field_pair(
        &mut self,
        item_id: &str,
        first_val: &str,
        second_val: &str,
        is_extraction: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.step_field_inputs.contains_key(item_id) {
            return;
        }
        let f1 = first_val.to_string();
        let f2 = second_val.to_string();
        let in1 = cx.new(|cx| {
            InputState::new(window, cx)
                .placeholder(if is_extraction { "Variable name" } else { "Path / Header" })
                .default_value(f1)
        });
        let in2 = cx.new(|cx| {
            InputState::new(window, cx)
                .placeholder(if is_extraction {
                    "JSON path or header (e.g. data.jwt)"
                } else {
                    "Expected value"
                })
                .default_value(f2)
        });

        let id_a = item_id.to_string();
        let sub_a = cx.subscribe(&in1, move |this, state, event: &InputEvent, cx| {
            if matches!(event, InputEvent::Change) {
                let text = state.read(cx).value().to_string();
                let target = id_a.clone();
                this.mutate_active_step(cx, |st| {
                    if is_extraction {
                        if let Some(e) = st.extractions.iter_mut().find(|e| e.id == target) {
                            e.variable = text;
                        }
                    } else if let Some(a) = st.assertions.iter_mut().find(|a| a.id == target) {
                        a.path = text;
                    }
                });
            }
        });

        let id_b = item_id.to_string();
        let sub_b = cx.subscribe(&in2, move |this, state, event: &InputEvent, cx| {
            if matches!(event, InputEvent::Change) {
                let text = state.read(cx).value().to_string();
                let target = id_b.clone();
                this.mutate_active_step(cx, |st| {
                    if is_extraction {
                        if let Some(e) = st.extractions.iter_mut().find(|e| e.id == target) {
                            e.path = text;
                        }
                    } else if let Some(a) = st.assertions.iter_mut().find(|a| a.id == target) {
                        a.expected = if a.source == "status" || a.source == "responseTime" {
                            text.trim()
                                .parse::<u64>()
                                .map(serde_json::Value::from)
                                .unwrap_or(serde_json::Value::String(text))
                        } else {
                            serde_json::from_str::<serde_json::Value>(&text)
                                .unwrap_or(serde_json::Value::String(text))
                        };
                    }
                });
            }
        });

        self.step_field_inputs.insert(item_id.to_string(), (in1, in2));
        self.step_field_subs
            .insert(item_id.to_string(), vec![sub_a, sub_b]);
    }

    pub fn export_report_file(
        &mut self,
        report: RunReport,
        fmt: ReportExportFormat,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let slug = slugify(&report.sequence_name);
        let (filename, content, label) = match fmt {
            ReportExportFormat::Markdown => (
                format!("{slug}-report.md"),
                export_report_as_markdown(&report),
                "Markdown",
            ),
            ReportExportFormat::Html => (
                format!("{slug}-report.html"),
                export_report_as_html(&report),
                "HTML",
            ),
            ReportExportFormat::JunitXml => (
                format!("{slug}-junit.xml"),
                export_report_as_junit_xml(&report),
                "JUnit XML",
            ),
        };

        let default_dir = std::env::var_os("USERPROFILE")
            .map(|p| PathBuf::from(p).join("Downloads"))
            .filter(|p| p.is_dir())
            .or_else(|| self.workspace_path.parent().map(|p| p.to_path_buf()))
            .unwrap_or_else(|| PathBuf::from("."));

        let rx = cx.prompt_for_new_path(&default_dir, Some(&filename));
        cx.spawn_in(window, async move |this, cx| {
            let chosen = match rx.await {
                Ok(Ok(Some(path))) => path,
                Ok(Ok(None)) => return,
                Ok(Err(err)) => {
                    let _ = this.update(cx, |app, cx| {
                        app.notice = Some((format!("Export dialog error: {err}"), true));
                        cx.notify();
                    });
                    return;
                }
                Err(_) => return,
            };

            let write_res = std::fs::write(&chosen, content.as_bytes());
            let _ = this.update(cx, |app, cx| {
                match write_res {
                    Ok(()) => {
                        app.notice = Some((
                            format!("Exported {label} report to {}", chosen.display()),
                            false,
                        ));
                    }
                    Err(err) => {
                        app.notice = Some((
                            format!("Failed to write {label} report: {err}"),
                            true,
                        ));
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub fn toggle_sse_stream(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.stream_connected {
            self.stream_stop_flag.store(true, Ordering::Relaxed);
            self.stream_connected = false;
            self.notice = Some(("Stream disconnected.".to_string(), false));
            cx.notify();
            return;
        }

        let url = normalize_http_url(&self.stream_url_input.read(cx).value());
        if url.is_empty() {
            self.notice = Some(("Enter a stream / SSE URL first.".to_string(), true));
            cx.notify();
            return;
        }

        self.stream_stop_flag = Arc::new(AtomicBool::new(false));
        let stop = self.stream_stop_flag.clone();
        self.stream_connected = true;
        self.stream_events.insert(
            0,
            StreamEvent {
                timestamp: Utc::now().format("%H:%M:%S").to_string(),
                event_type: "connecting".to_string(),
                data: format!("GET {url}"),
            },
        );
        cx.notify();

        let (tx, rx) = std::sync::mpsc::channel::<StreamEvent>();
        std::thread::spawn(move || {
            let tls = ureq::tls::TlsConfig::builder()
                .provider(ureq::tls::TlsProvider::NativeTls)
                .root_certs(ureq::tls::RootCerts::PlatformVerifier)
                .build();
            let agent: ureq::Agent = ureq::Agent::config_builder()
                .http_status_as_error(false)
                .tls_config(tls)
                .build()
                .into();
            match agent.get(&url).header("Accept", "text/event-stream").call() {
                Ok(resp) => {
                    let status = resp.status().as_u16();
                    let _ = tx.send(StreamEvent {
                        timestamp: Utc::now().format("%H:%M:%S").to_string(),
                        event_type: "connected".to_string(),
                        data: format!("HTTP {status} stream open"),
                    });
                    use std::io::BufRead;
                    let reader = std::io::BufReader::new(resp.into_body().into_reader());
                    let mut cur_event = "message".to_string();
                    for line in reader.lines() {
                        if stop.load(Ordering::Relaxed) {
                            break;
                        }
                        match line {
                            Ok(l) => {
                                if let Some(ev) = l.strip_prefix("event:") {
                                    cur_event = ev.trim().to_string();
                                } else if let Some(data) = l.strip_prefix("data:") {
                                    let _ = tx.send(StreamEvent {
                                        timestamp: Utc::now().format("%H:%M:%S").to_string(),
                                        event_type: cur_event.clone(),
                                        data: data.trim().to_string(),
                                    });
                                } else if !l.trim().is_empty() && !l.starts_with(':') {
                                    let _ = tx.send(StreamEvent {
                                        timestamp: Utc::now().format("%H:%M:%S").to_string(),
                                        event_type: "raw".to_string(),
                                        data: l,
                                    });
                                }
                            }
                            Err(err) => {
                                let _ = tx.send(StreamEvent {
                                    timestamp: Utc::now().format("%H:%M:%S").to_string(),
                                    event_type: "error".to_string(),
                                    data: err.to_string(),
                                });
                                break;
                            }
                        }
                    }
                }
                Err(err) => {
                    let _ = tx.send(StreamEvent {
                        timestamp: Utc::now().format("%H:%M:%S").to_string(),
                        event_type: "error".to_string(),
                        data: err.to_string(),
                    });
                }
            }
            let _ = tx.send(StreamEvent {
                timestamp: Utc::now().format("%H:%M:%S").to_string(),
                event_type: "closed".to_string(),
                data: "Stream closed.".to_string(),
            });
        });

        cx.spawn_in(window, async move |this, cx| {
            loop {
                cx.background_executor()
                    .timer(std::time::Duration::from_millis(120))
                    .await;
                let mut batch = Vec::new();
                let mut closed = false;
                while let Ok(ev) = rx.try_recv() {
                    if ev.event_type == "closed" {
                        closed = true;
                    }
                    batch.push(ev);
                }
                if !batch.is_empty() || closed {
                    let cont = this
                        .update_in(cx, |this, _, cx| {
                            for ev in batch {
                                this.stream_events.insert(0, ev);
                            }
                            if this.stream_events.len() > 200 {
                                this.stream_events.truncate(200);
                            }
                            if closed {
                                this.stream_connected = false;
                            }
                            cx.notify();
                            this.stream_connected
                        })
                        .unwrap_or(false);
                    if !cont || closed {
                        break;
                    }
                }
            }
        })
        .detach();
    }

    // =========================================================================
    // Shell Rendering: Topbar, Polished Activity Rail, Command Palette
    // =========================================================================

    fn render_topbar(&self, p: PerseidPalette, cx: &mut Context<Self>) -> impl IntoElement {
        let active_env_name = self
            .workspace
            .active_environment()
            .map(|e| e.name.clone())
            .unwrap_or_else(|| "No environment".to_string());

        h_flex()
            .h(px(44.0))
            .w_full()
            .flex_none()
            .items_center()
            .justify_between()
            .px(px(12.0))
            .bg(p.paper_2)
            .border_b_1()
            .border_color(p.rule)
            .child(
                h_flex()
                    .items_center()
                    .gap(px(10.0))
                    .child(
                        h_flex()
                            .items_center()
                            .gap(px(8.0))
                            .child(svg().path(PERSEID_ICON_PATH).size(px(22.0)))
                            .child(
                                div()
                                    .text_size(px(14.0))
                                    .font_weight(FontWeight::BOLD)
                                    .text_color(p.ink)
                                    .child("Perseid"),
                            ),
                    )
                    .child(div().w(px(1.0)).h(px(16.0)).bg(p.rule_2))
                    .child(
                        div()
                            .text_size(px(13.0))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(p.ink_2)
                            .child(self.section.label()),
                    ),
            )
            .child(
                h_flex()
                    .items_center()
                    .gap(px(10.0))
                    .child(
                        // Quick Jump Ctrl+K trigger matching Electron topbar
                        h_flex()
                            .id("palette-trigger")
                            .h(px(30.0))
                            .px(px(10.0))
                            .gap(px(10.0))
                            .items_center()
                            .rounded(px(4.0))
                            .bg(p.paper)
                            .border_1()
                            .border_color(p.rule_2)
                            .cursor_pointer()
                            .hover(|s| s.border_color(p.muted).bg(p.paper_3))
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.palette_open = !this.palette_open;
                                cx.notify();
                            }))
                            .child(
                                h_flex()
                                    .items_center()
                                    .gap(px(6.0))
                                    .child(
                                        Icon::new(IconName::Search)
                                            .size(px(12.0))
                                            .text_color(p.muted),
                                    )
                                    .child(
                                        div()
                                            .text_size(px(12.0))
                                            .text_color(p.muted)
                                            .child("Quick jump…"),
                                    ),
                            )
                            .child(
                                div()
                                    .px(px(5.0))
                                    .py(px(1.0))
                                    .rounded(px(3.0))
                                    .bg(p.paper_2)
                                    .border_1()
                                    .border_color(p.rule)
                                    .text_size(px(10.5))
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(p.muted)
                                    .child("Ctrl+K"),
                            ),
                    )
                    .child(
                        h_flex()
                            .items_center()
                            .gap(px(6.0))
                            .child(
                                div()
                                    .text_size(px(12.0))
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(p.muted)
                                    .child("Env"),
                            )
                            .child(
                                div()
                                    .id("env-picker-trigger")
                                    .h(px(30.0))
                                    .px(px(10.0))
                                    .flex()
                                    .items_center()
                                    .gap(px(6.0))
                                    .rounded(px(4.0))
                                    .bg(p.paper)
                                    .border_1()
                                    .border_color(if self.env_menu_open {
                                        p.accent
                                    } else {
                                        p.rule_2
                                    })
                                    .text_size(px(12.0))
                                    .text_color(p.ink)
                                    .cursor_pointer()
                                    .hover(|s| s.border_color(p.muted).bg(p.paper_3))
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.env_menu_open = !this.env_menu_open;
                                        cx.notify();
                                    }))
                                    .child(active_env_name)
                                    .child(
                                        Icon::new(IconName::ChevronDown)
                                            .size(px(14.0))
                                            .text_color(p.ink),
                                    ),
                            ),
                    )
                    .child(
                        div()
                            .id("theme-toggle")
                            .h(px(30.0))
                            .px(px(10.0))
                            .flex()
                            .items_center()
                            .gap(px(6.0))
                            .rounded(px(4.0))
                            .bg(p.paper)
                            .border_1()
                            .border_color(p.rule_2)
                            .text_size(px(12.0))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(p.ink_2)
                            .cursor_pointer()
                            .hover(|s| s.bg(p.paper_3).border_color(p.muted).text_color(p.ink))
                            .on_click(cx.listener(|this, _, _, cx| this.toggle_theme(cx)))
                            .child(
                                Icon::new(if self.dark {
                                    IconName::Sun
                                } else {
                                    IconName::Moon
                                })
                                .size(px(13.0))
                                .text_color(p.accent),
                            )
                            .child(if self.dark { "Light" } else { "Dark" }),
                    )
                    .child(
                        div()
                            .px(px(8.0))
                            .py(px(4.0))
                            .rounded(px(4.0))
                            .border_1()
                            .border_color(if self.dirty { p.warn } else { p.rule })
                            .bg(if self.dirty { p.warn_soft } else { p.paper_2 })
                            .text_size(px(11.5))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(if self.dirty { p.warn } else { p.muted })
                            .child(if self.dirty { "Unsaved" } else { "Saved" }),
                    )
                    .child(
                        Button::new("save-workspace")
                            .small()
                            .when(self.dirty, |b| b.primary())
                            .when(!self.dirty, |b| b.secondary())
                            .label("Save")
                            .on_click(cx.listener(|this, _, _, cx| this.save_workspace_now(cx))),
                    ),
            )
    }

    fn render_env_dropdown_bar(
        &self,
        p: PerseidPalette,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let active_id = self.workspace.settings.active_environment_id.clone();
        h_flex()
            .w_full()
            .flex_none()
            .items_center()
            .justify_end()
            .gap(px(6.0))
            .px(px(12.0))
            .py(px(6.0))
            .bg(p.paper_2)
            .border_b_1()
            .border_color(p.rule)
            .child(
                div()
                    .text_size(px(11.5))
                    .text_color(p.muted)
                    .mr(px(4.0))
                    .child("Active environment:"),
            )
            .child(
                div()
                    .id("env-opt-none")
                    .px(px(8.0))
                    .py(px(3.0))
                    .rounded(px(4.0))
                    .border_1()
                    .border_color(if active_id.is_none() {
                        p.accent
                    } else {
                        p.rule
                    })
                    .bg(if active_id.is_none() {
                        p.accent_soft
                    } else {
                        p.paper
                    })
                    .text_size(px(12.0))
                    .text_color(p.ink)
                    .cursor_pointer()
                    .on_click(cx.listener(|this, _, _, cx| {
                        this.workspace.settings.active_environment_id = None;
                        this.dirty = true;
                        this.env_menu_open = false;
                        cx.notify();
                    }))
                    .child("No environment"),
            )
            .children(self.workspace.environments.iter().map(|env| {
                let id = env.id.clone();
                let is_active = active_id.as_deref() == Some(id.as_str());
                div()
                    .id(SharedString::from(format!("env-opt-{id}")))
                    .px(px(8.0))
                    .py(px(3.0))
                    .rounded(px(4.0))
                    .border_1()
                    .border_color(if is_active { p.accent } else { p.rule })
                    .bg(if is_active { p.accent_soft } else { p.paper })
                    .text_size(px(12.0))
                    .text_color(p.ink)
                    .cursor_pointer()
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.workspace.settings.active_environment_id = Some(id.clone());
                        this.dirty = true;
                        this.env_menu_open = false;
                        cx.notify();
                    }))
                    .child(env.name.clone())
            }))
    }

    /// Slim 76px Postman-density Activity Rail — crisp icon+label alignment, zero clipping/wrapping.
    fn render_activity_rail(&self, p: PerseidPalette, cx: &mut Context<Self>) -> impl IntoElement {
        v_flex()
            .w(px(76.0))
            .h_full()
            .flex_none()
            .justify_between()
            .bg(p.paper_2)
            .border_r_1()
            .border_color(p.rule)
            .child(
                v_flex()
                    .gap(px(2.0))
                    .px(px(6.0))
                    .py(px(8.0))
                    .children(Section::ALL.iter().map(|&sec| {
                        let active = self.section == sec;
                        div()
                            .id(SharedString::from(format!("nav-{}", sec.label())))
                            .relative()
                            .w_full()
                            .h(px(46.0))
                            .rounded(px(5.0))
                            .flex()
                            .flex_col()
                            .items_center()
                            .justify_center()
                            .gap(px(3.0))
                            .cursor_pointer()
                            .bg(if active {
                                p.accent_soft
                            } else {
                                gpui_kit::transparent_black()
                            })
                            .hover(|s| {
                                if active {
                                    s.bg(p.accent_soft)
                                } else {
                                    s.bg(p.paper_3)
                                }
                            })
                            .on_click(cx.listener(move |this, _, window, cx| {
                                this.section = sec;
                                if sec == Section::Environments {
                                    this.sync_env_inputs(window, cx);
                                } else if sec == Section::Sequences {
                                    this.sync_sequence_name_input(window, cx);
                                }
                                cx.notify();
                            }))
                            .when(active, |el| {
                                el.child(
                                    div()
                                        .absolute()
                                        .left_0()
                                        .top(px(8.0))
                                        .bottom(px(8.0))
                                        .w(px(2.5))
                                        .rounded(px(999.0))
                                        .bg(p.accent),
                                )
                            })
                            .child(
                                Icon::new(sec.icon())
                                    .size(px(15.0))
                                    .text_color(if active { p.accent } else { p.muted }),
                            )
                            .child(
                                div()
                                    .text_size(px(10.0))
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(if active { p.ink } else { p.muted })
                                    .whitespace_nowrap()
                                    .child(sec.short_rail_label()),
                            )
                    })),
            )
            .child(
                v_flex()
                    .items_center()
                    .gap(px(2.0))
                    .py(px(8.0))
                    .px(px(4.0))
                    .border_t_1()
                    .border_color(p.rule)
                    .child(
                        div()
                            .text_size(px(10.0))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(p.ok)
                            .whitespace_nowrap()
                            .child("Local"),
                    )
                    .child(
                        div()
                            .text_size(px(9.5))
                            .text_color(p.muted)
                            .whitespace_nowrap()
                            .child("v0.1.0"),
                    ),
            )
    }

    fn render_command_palette(&self, p: PerseidPalette, cx: &mut Context<Self>) -> impl IntoElement {
        let query = self.palette_input.read(cx).value().trim().to_lowercase();
        let requests: Vec<(String, RequestDefinition)> = self
            .workspace
            .flatten_requests()
            .into_iter()
            .filter(|(path, r)| {
                query.is_empty()
                    || r.name.to_lowercase().contains(&query)
                    || r.url.to_lowercase().contains(&query)
                    || r.method.as_str().to_lowercase().contains(&query)
                    || path.to_lowercase().contains(&query)
            })
            .take(12)
            .collect();

        div()
            .id("palette-backdrop")
            .absolute()
            .inset_0()
            .bg(gpui_kit::hsla(0.0, 0.0, 0.0, 0.55))
            .flex()
            .items_start()
            .justify_center()
            .pt(px(72.0))
            .on_click(cx.listener(|this, _, _, cx| {
                this.palette_open = false;
                cx.notify();
            }))
            .child(
                v_flex()
                    .id("palette-dialog")
                    .w(px(580.0))
                    .max_h(px(520.0))
                    .rounded(px(6.0))
                    .border_1()
                    .border_color(p.rule_2)
                    .bg(p.paper_2)
                    .overflow_hidden()
                    .on_click(|_, _, cx| cx.stop_propagation())
                    .child(
                        h_flex()
                            .p(px(10.0))
                            .gap(px(8.0))
                            .items_center()
                            .border_b_1()
                            .border_color(p.rule)
                            .child(
                                Icon::new(IconName::Search)
                                    .size(px(15.0))
                                    .text_color(p.accent),
                            )
                            .child(
                                div()
                                    .flex_1()
                                    .child(Input::new(&self.palette_input).appearance(false)),
                            )
                            .child(
                                div()
                                    .px(px(6.0))
                                    .py(px(2.0))
                                    .rounded(px(3.0))
                                    .bg(p.paper)
                                    .border_1()
                                    .border_color(p.rule)
                                    .text_size(px(10.5))
                                    .text_color(p.muted)
                                    .child("ESC"),
                            ),
                    )
                    .child(
                        div()
                            .id("palette-results-scroll")
                            .flex_1()
                            .overflow_y_scroll()
                            .p(px(8.0))
                            .child(
                                v_flex()
                                    .gap(px(4.0))
                                    .child(
                                        div()
                                            .px(px(6.0))
                                            .py(px(3.0))
                                            .text_size(px(10.5))
                                            .font_weight(FontWeight::BOLD)
                                            .text_color(p.muted)
                                            .child("QUICK ACTIONS"),
                                    )
                                    .child(
                                        h_flex()
                                            .gap(px(8.0))
                                            .px(px(6.0))
                                            .pb(px(8.0))
                                            .child(
                                                Button::new("pal-new-req")
                                                    .small()
                                                    .secondary()
                                                    .label("+ New Request")
                                                    .on_click(cx.listener(|this, _, window, cx| {
                                                        this.palette_open = false;
                                                        this.section = Section::Collections;
                                                        this.create_new_request_in_collection(
                                                            0, window, cx,
                                                        );
                                                    })),
                                            )
                                            .child(
                                                Button::new("pal-import")
                                                    .small()
                                                    .secondary()
                                                    .label("Import Collection")
                                                    .on_click(cx.listener(|this, _, _, cx| {
                                                        this.palette_open = false;
                                                        this.section = Section::Collections;
                                                        this.import_open = true;
                                                        cx.notify();
                                                    })),
                                            )
                                            .child(
                                                Button::new("pal-theme")
                                                    .small()
                                                    .secondary()
                                                    .label("Toggle Theme")
                                                    .on_click(cx.listener(|this, _, _, cx| {
                                                        this.palette_open = false;
                                                        this.toggle_theme(cx);
                                                    })),
                                            )
                                            .child(
                                                Button::new("pal-save")
                                                    .small()
                                                    .primary()
                                                    .label("Save Workspace")
                                                    .on_click(cx.listener(|this, _, _, cx| {
                                                        this.palette_open = false;
                                                        this.save_workspace_now(cx);
                                                    })),
                                            ),
                                    )
                                    .child(
                                        div()
                                            .px(px(6.0))
                                            .py(px(3.0))
                                            .text_size(px(10.5))
                                            .font_weight(FontWeight::BOLD)
                                            .text_color(p.muted)
                                            .child(format!("REQUESTS ({})", requests.len())),
                                    )
                                    .children(requests.into_iter().map(|(path, req)| {
                                        let rid = req.id.clone();
                                        h_flex()
                                            .id(SharedString::from(format!("pal-req-{rid}")))
                                            .px(px(8.0))
                                            .py(px(6.0))
                                            .gap(px(8.0))
                                            .rounded(px(4.0))
                                            .items_center()
                                            .cursor_pointer()
                                            .hover(|s| s.bg(p.accent_soft))
                                            .on_click(cx.listener(move |this, _, window, cx| {
                                                this.palette_open = false;
                                                this.section = Section::Collections;
                                                this.select_request(rid.clone(), window, cx);
                                            }))
                                            .child(
                                                div()
                                                    .w(px(40.0))
                                                    .flex_none()
                                                    .text_size(px(11.0))
                                                    .font_weight(FontWeight::BOLD)
                                                    .text_color(p.method_color(req.method))
                                                    .child(req.method.short_label()),
                                            )
                                            .child(
                                                div()
                                                    .flex_1()
                                                    .min_w_0()
                                                    .text_size(px(12.5))
                                                    .text_color(p.ink)
                                                    .truncate()
                                                    .child(req.name),
                                            )
                                            .child(
                                                div()
                                                    .text_size(px(11.0))
                                                    .text_color(p.muted)
                                                    .child(path),
                                            )
                                    })),
                            ),
                    ),
            )
    }
}

impl Focusable for PerseidApp {
    fn focus_handle(&self, _cx: &App) -> FocusHandle {
        self.focus_handle.clone()
    }
}

impl Render for PerseidApp {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let p = self.palette();

        div()
            .relative()
            .size_full()
            .bg(p.paper)
            .text_color(p.ink)
            .track_focus(&self.focus_handle)
            .on_action(cx.listener(|this, _: &SaveWorkspace, _, cx| {
                this.save_workspace_now(cx);
            }))
            .on_action(cx.listener(|this, _: &SendActiveRequest, window, cx| {
                this.send_active_request(window, cx);
            }))
            .on_action(cx.listener(|this, _: &OpenCommandPalette, _, cx| {
                this.palette_open = !this.palette_open;
                cx.notify();
            }))
            .on_action(cx.listener(|this, _: &ToggleTheme, _, cx| {
                this.toggle_theme(cx);
            }))
            .on_action(cx.listener(|this, _: &CloseOverlay, _, cx| {
                this.palette_open = false;
                this.method_menu_open = false;
                this.env_menu_open = false;
                this.active_var_popover = None;
                this.var_popover_pinned = false;
                cx.notify();
            }))
            .child(
                v_flex()
                    .size_full()
                    .child(self.render_topbar(p, cx))
                    .when(self.env_menu_open, |el| {
                        el.child(self.render_env_dropdown_bar(p, cx))
                    })
                    .when_some(self.notice.clone(), |el, (msg, is_err)| {
                        el.child(
                            h_flex()
                                .w_full()
                                .flex_none()
                                .items_center()
                                .justify_between()
                                .px(px(12.0))
                                .py(px(6.0))
                                .border_b_1()
                                .border_color(if is_err { p.bad } else { p.ok })
                                .bg(if is_err { p.bad_soft } else { p.ok_soft })
                                .text_size(px(12.5))
                                .font_weight(FontWeight::SEMIBOLD)
                                .text_color(if is_err { p.bad } else { p.ok })
                                .child(msg)
                                .child(
                                    div()
                                        .id("dismiss-notice")
                                        .px(px(6.0))
                                        .cursor_pointer()
                                        .on_click(cx.listener(|this, _, _, cx| {
                                            this.notice = None;
                                            cx.notify();
                                        }))
                                        .child("×"),
                                ),
                        )
                    })
                    .child(
                        h_flex()
                            .flex_1()
                            .min_h_0()
                            .w_full()
                            .child(self.render_activity_rail(p, cx))
                            .child(div().flex_1().min_w_0().h_full().child(
                                match self.section {
                                    Section::Collections => {
                                        self.render_collections_workbench(p, cx).into_any_element()
                                    }
                                    Section::Environments => {
                                        self.render_environments_view(p, cx).into_any_element()
                                    }
                                    Section::History => {
                                        self.render_history_view(p, cx).into_any_element()
                                    }
                                    Section::Sequences => {
                                        self.render_sequences_view(p, cx).into_any_element()
                                    }
                                    Section::Reports => {
                                        self.render_reports_view(p, cx).into_any_element()
                                    }
                                    Section::Docs => {
                                        self.render_docs_view(p, cx).into_any_element()
                                    }
                                    Section::Streams => {
                                        self.render_streams_view(p, cx).into_any_element()
                                    }
                                    Section::Settings => {
                                        self.render_settings_view(p, cx).into_any_element()
                                    }
                                },
                            )),
                    ),
            )
            .when(self.palette_open, |el| {
                el.child(self.render_command_palette(p, cx))
            })
            .when(self.section == Section::Collections, |el| {
                el.when_some(self.active_var_popover.clone(), |el, var_name| {
                    el.child(self.render_floating_variable_modal(&var_name, p, cx))
                })
            })
    }
}
