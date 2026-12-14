use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use uuid::Uuid;

pub const CURRENT_STORAGE_VERSION: u32 = 1;
pub const DEFAULT_TIMEOUT_MS: u64 = 30_000;
pub const DEFAULT_HISTORY_LIMIT: usize = 100;
pub const DEFAULT_REPORT_RETENTION: usize = 50;

pub fn create_id() -> String {
    Uuid::new_v4().to_string()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "UPPERCASE")]
pub enum HttpMethod {
    Get,
    Post,
    Put,
    Patch,
    Delete,
    Head,
    Options,
}

impl HttpMethod {
    pub const ALL: [HttpMethod; 7] = [
        HttpMethod::Get,
        HttpMethod::Post,
        HttpMethod::Put,
        HttpMethod::Patch,
        HttpMethod::Delete,
        HttpMethod::Head,
        HttpMethod::Options,
    ];

    pub fn as_str(&self) -> &'static str {
        match self {
            HttpMethod::Get => "GET",
            HttpMethod::Post => "POST",
            HttpMethod::Put => "PUT",
            HttpMethod::Patch => "PATCH",
            HttpMethod::Delete => "DELETE",
            HttpMethod::Head => "HEAD",
            HttpMethod::Options => "OPTIONS",
        }
    }

    pub fn short_label(&self) -> &'static str {
        match self {
            HttpMethod::Get => "GET",
            HttpMethod::Post => "POST",
            HttpMethod::Put => "PUT",
            HttpMethod::Patch => "PATCH",
            HttpMethod::Delete => "DEL",
            HttpMethod::Head => "HEAD",
            HttpMethod::Options => "OPT",
        }
    }
}

impl std::fmt::Display for HttpMethod {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyValue {
    pub id: String,
    pub key: String,
    pub value: String,
    pub enabled: bool,
}

impl KeyValue {
    pub fn new(key: impl Into<String>, value: impl Into<String>) -> Self {
        Self {
            id: create_id(),
            key: key.into(),
            value: value.into(),
            enabled: true,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum FileEncodingMode {
    File,
    Base64,
    DataUrl,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum MultipartField {
    #[serde(rename_all = "camelCase")]
    Text {
        id: String,
        key: String,
        value: String,
        enabled: bool,
    },
    #[serde(rename_all = "camelCase")]
    File {
        id: String,
        key: String,
        file_path: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        encoding: Option<FileEncodingMode>,
        enabled: bool,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestFileBinding {
    pub id: String,
    pub enabled: bool,
    pub file_path: String,
    pub encoding: FileEncodingMode,
    pub variable: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub body_field: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RawFormat {
    Json,
    Text,
    Xml,
}

impl RawFormat {
    pub fn as_str(&self) -> &'static str {
        match self {
            RawFormat::Json => "json",
            RawFormat::Text => "text",
            RawFormat::Xml => "xml",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum RequestBody {
    None,
    #[serde(rename_all = "camelCase")]
    Raw {
        format: RawFormat,
        content: String,
    },
    #[serde(rename_all = "camelCase")]
    Graphql {
        query: String,
        variables: String,
    },
    #[serde(rename_all = "camelCase")]
    Urlencoded {
        fields: Vec<KeyValue>,
    },
    #[serde(rename_all = "camelCase")]
    Multipart {
        fields: Vec<MultipartField>,
    },
}

impl Default for RequestBody {
    fn default() -> Self {
        Self::None
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ApiKeyPlacement {
    Header,
    Query,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum AuthConfig {
    None,
    Inherit,
    #[serde(rename_all = "camelCase")]
    Basic {
        username: String,
        password_secret_id: String,
    },
    #[serde(rename_all = "camelCase")]
    Bearer {
        token_secret_id: String,
    },
    #[serde(rename_all = "camelCase")]
    ApiKey {
        key: String,
        placement: ApiKeyPlacement,
        value_secret_id: String,
    },
}

impl Default for AuthConfig {
    fn default() -> Self {
        Self::None
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestScripts {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pre_request: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub post_response: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestDefinition {
    pub id: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub method: HttpMethod,
    pub url: String,
    #[serde(default)]
    pub query: Vec<KeyValue>,
    #[serde(default)]
    pub headers: Vec<KeyValue>,
    #[serde(default)]
    pub auth: AuthConfig,
    #[serde(default)]
    pub body: RequestBody,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub files: Option<Vec<RequestFileBinding>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scripts: Option<RequestScripts>,
    #[serde(default = "default_timeout_ms")]
    pub timeout_ms: u64,
}

fn default_timeout_ms() -> u64 {
    DEFAULT_TIMEOUT_MS
}

impl RequestDefinition {
    pub fn new_default(timeout_ms: u64) -> Self {
        Self {
            id: create_id(),
            name: "New request".to_string(),
            description: Some(String::new()),
            method: HttpMethod::Get,
            url: "http://127.0.0.1:8787/api/health".to_string(),
            query: Vec::new(),
            headers: Vec::new(),
            auth: AuthConfig::None,
            body: RequestBody::None,
            files: None,
            scripts: None,
            timeout_ms,
        }
    }

    pub fn clone_with_fresh_ids(&self, append_copy_suffix: bool) -> Self {
        let mut cloned = self.clone();
        cloned.id = create_id();
        if append_copy_suffix {
            cloned.name = format!("{} copy", self.name);
        }
        for kv in &mut cloned.query {
            kv.id = create_id();
        }
        for kv in &mut cloned.headers {
            kv.id = create_id();
        }
        match &mut cloned.body {
            RequestBody::Urlencoded { fields } => {
                for kv in fields {
                    kv.id = create_id();
                }
            }
            RequestBody::Multipart { fields } => {
                for field in fields {
                    match field {
                        MultipartField::Text { id, .. } | MultipartField::File { id, .. } => {
                            *id = create_id();
                        }
                    }
                }
            }
            _ => {}
        }
        cloned
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResponseSummary {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<u16>,
    #[serde(default)]
    pub headers: BTreeMap<String, String>,
    pub body_preview: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub body_data_url: Option<String>,
    pub size_bytes: usize,
    pub duration_ms: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub truncated: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CollectionFolder {
    pub id: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auth: Option<AuthConfig>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub headers: Option<Vec<KeyValue>>,
    #[serde(default)]
    pub folders: Vec<CollectionFolder>,
    #[serde(default)]
    pub requests: Vec<RequestDefinition>,
}

impl CollectionFolder {
    pub fn new(name: impl Into<String>) -> Self {
        Self {
            id: create_id(),
            name: name.into(),
            auth: None,
            headers: None,
            folders: Vec::new(),
            requests: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Collection {
    pub id: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auth: Option<AuthConfig>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub headers: Option<Vec<KeyValue>>,
    #[serde(default)]
    pub folders: Vec<CollectionFolder>,
    #[serde(default)]
    pub requests: Vec<RequestDefinition>,
}

impl Collection {
    pub fn new(name: impl Into<String>) -> Self {
        Self {
            id: create_id(),
            name: name.into(),
            description: Some(String::new()),
            auth: None,
            headers: None,
            folders: Vec::new(),
            requests: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvironmentVariable {
    pub id: String,
    pub key: String,
    #[serde(default)]
    pub value: String,
    pub enabled: bool,
    pub secret: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub has_value: Option<bool>,
    /// Preserved untouched for full compatibility with Electron `safeStorage` workspaces.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub encrypted_value: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Environment {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub variables: Vec<EnvironmentVariable>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryEntry {
    pub id: String,
    pub request: RequestDefinition,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub response: Option<ResponseSummary>,
    pub started_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceSettings {
    pub active_environment_id: Option<String>,
    #[serde(default = "default_timeout_ms")]
    pub request_timeout_ms: u64,
    #[serde(default = "default_history_limit")]
    pub history_limit: usize,
    #[serde(default = "default_report_retention")]
    pub report_retention: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auto_save: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub enable_cookie_jar: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub allow_insecure_tls: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub proxy_url: Option<String>,
}

fn default_history_limit() -> usize {
    DEFAULT_HISTORY_LIMIT
}

fn default_report_retention() -> usize {
    DEFAULT_REPORT_RETENTION
}

impl Default for WorkspaceSettings {
    fn default() -> Self {
        Self {
            active_environment_id: None,
            request_timeout_ms: DEFAULT_TIMEOUT_MS,
            history_limit: DEFAULT_HISTORY_LIMIT,
            report_retention: DEFAULT_REPORT_RETENTION,
            auto_save: None,
            enable_cookie_jar: None,
            allow_insecure_tls: None,
            proxy_url: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageEnvelope<T> {
    pub version: u32,
    pub data: T,
}

impl<T> StorageEnvelope<T> {
    pub fn new(data: T) -> Self {
        Self {
            version: CURRENT_STORAGE_VERSION,
            data,
        }
    }
}

/// Lossless sequence definition preserved in Phase 1 and expanded in Phase 2.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SequenceDefinition {
    pub id: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default)]
    pub steps: Vec<serde_json::Value>,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceData {
    #[serde(default)]
    pub settings: WorkspaceSettings,
    #[serde(default)]
    pub collections: Vec<Collection>,
    #[serde(default)]
    pub environments: Vec<Environment>,
    #[serde(default)]
    pub sequences: Vec<SequenceDefinition>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryData {
    #[serde(default)]
    pub entries: Vec<HistoryEntry>,
}

// Workspace tree helpers matching src/renderer/src/workspace-utils.ts

impl WorkspaceData {
    pub fn find_request(&self, id: &str) -> Option<&RequestDefinition> {
        for collection in &self.collections {
            if let Some(req) = find_request_in_collection(collection, id) {
                return Some(req);
            }
        }
        None
    }

    pub fn find_request_mut(&mut self, id: &str) -> Option<&mut RequestDefinition> {
        for collection in &mut self.collections {
            if let Some(req) = find_request_in_collection_mut(collection, id) {
                return Some(req);
            }
        }
        None
    }

    pub fn first_request_id(&self) -> Option<String> {
        for collection in &self.collections {
            if let Some(req) = first_request_in_collection(collection) {
                return Some(req.id.clone());
            }
        }
        None
    }

    pub fn remove_request(&mut self, id: &str) -> bool {
        for collection in &mut self.collections {
            if remove_request_in_collection(collection, id) {
                return true;
            }
        }
        false
    }

    pub fn active_environment(&self) -> Option<&Environment> {
        let active_id = self.settings.active_environment_id.as_deref()?;
        self.environments.iter().find(|env| env.id == active_id)
    }

    pub fn flatten_requests(&self) -> Vec<(String, RequestDefinition)> {
        let mut out = Vec::new();
        for col in &self.collections {
            collect_requests_from_collection(col, &mut out);
        }
        out
    }

    pub fn create_starter_workspace() -> Self {
        let mut col = Collection::new("Local Fixture API");
        col.description = Some("Starter requests targeting Perseid's local fixture server (npm run test:server).".to_string());

        let mut health = RequestDefinition::new_default(DEFAULT_TIMEOUT_MS);
        health.name = "Health Check".to_string();
        health.method = HttpMethod::Get;
        health.url = "{{baseUrl}}/api/health".to_string();

        let mut echo = RequestDefinition::new_default(DEFAULT_TIMEOUT_MS);
        echo.name = "Echo POST JSON".to_string();
        echo.method = HttpMethod::Post;
        echo.url = "{{baseUrl}}/api/echo".to_string();
        echo.headers = vec![KeyValue::new("X-Client", "Perseid-GPUI")];
        echo.body = RequestBody::Raw {
            format: RawFormat::Json,
            content: "{\n  \"message\": \"Hello from Perseid GPUI\",\n  \"requestId\": \"{{$uuid}}\"\n}".to_string(),
        };

        let mut users = RequestDefinition::new_default(DEFAULT_TIMEOUT_MS);
        users.name = "List Users".to_string();
        users.method = HttpMethod::Get;
        users.url = "{{baseUrl}}/api/users".to_string();

        col.requests = vec![health, echo, users];

        let env_id = create_id();
        let env = Environment {
            id: env_id.clone(),
            name: "Local Dev".to_string(),
            variables: vec![EnvironmentVariable {
                id: create_id(),
                key: "baseUrl".to_string(),
                value: "http://127.0.0.1:8787".to_string(),
                enabled: true,
                secret: false,
                has_value: None,
                encrypted_value: None,
            }],
        };

        Self {
            settings: WorkspaceSettings {
                active_environment_id: Some(env_id),
                ..WorkspaceSettings::default()
            },
            collections: vec![col],
            environments: vec![env],
            sequences: Vec::new(),
        }
    }
}

fn find_request_in_collection<'a>(collection: &'a Collection, id: &str) -> Option<&'a RequestDefinition> {
    if let Some(req) = collection.requests.iter().find(|r| r.id == id) {
        return Some(req);
    }
    for folder in &collection.folders {
        if let Some(req) = find_request_in_folder(folder, id) {
            return Some(req);
        }
    }
    None
}

fn find_request_in_folder<'a>(folder: &'a CollectionFolder, id: &str) -> Option<&'a RequestDefinition> {
    if let Some(req) = folder.requests.iter().find(|r| r.id == id) {
        return Some(req);
    }
    for nested in &folder.folders {
        if let Some(req) = find_request_in_folder(nested, id) {
            return Some(req);
        }
    }
    None
}

fn find_request_in_collection_mut<'a>(collection: &'a mut Collection, id: &str) -> Option<&'a mut RequestDefinition> {
    if let Some(req) = collection.requests.iter_mut().find(|r| r.id == id) {
        return Some(req);
    }
    for folder in &mut collection.folders {
        if let Some(req) = find_request_in_folder_mut(folder, id) {
            return Some(req);
        }
    }
    None
}

fn find_request_in_folder_mut<'a>(folder: &'a mut CollectionFolder, id: &str) -> Option<&'a mut RequestDefinition> {
    if let Some(req) = folder.requests.iter_mut().find(|r| r.id == id) {
        return Some(req);
    }
    for nested in &mut folder.folders {
        if let Some(req) = find_request_in_folder_mut(nested, id) {
            return Some(req);
        }
    }
    None
}

fn first_request_in_collection(collection: &Collection) -> Option<&RequestDefinition> {
    if let Some(req) = collection.requests.first() {
        return Some(req);
    }
    for folder in &collection.folders {
        if let Some(req) = first_request_in_folder(folder) {
            return Some(req);
        }
    }
    None
}

fn first_request_in_folder(folder: &CollectionFolder) -> Option<&RequestDefinition> {
    if let Some(req) = folder.requests.first() {
        return Some(req);
    }
    for nested in &folder.folders {
        if let Some(req) = first_request_in_folder(nested) {
            return Some(req);
        }
    }
    None
}

fn remove_request_in_collection(collection: &mut Collection, id: &str) -> bool {
    if let Some(pos) = collection.requests.iter().position(|r| r.id == id) {
        collection.requests.remove(pos);
        return true;
    }
    for folder in &mut collection.folders {
        if remove_request_in_folder(folder, id) {
            return true;
        }
    }
    false
}

fn remove_request_in_folder(folder: &mut CollectionFolder, id: &str) -> bool {
    if let Some(pos) = folder.requests.iter().position(|r| r.id == id) {
        folder.requests.remove(pos);
        return true;
    }
    for nested in &mut folder.folders {
        if remove_request_in_folder(nested, id) {
            return true;
        }
    }
    false
}

fn collect_requests_from_collection(col: &Collection, out: &mut Vec<(String, RequestDefinition)>) {
    for req in &col.requests {
        out.push((col.name.clone(), req.clone()));
    }
    for folder in &col.folders {
        collect_requests_from_folder(folder, &col.name, out);
    }
}

fn collect_requests_from_folder(
    folder: &CollectionFolder,
    prefix: &str,
    out: &mut Vec<(String, RequestDefinition)>,
) {
    let path = format!("{prefix} / {}", folder.name);
    for req in &folder.requests {
        out.push((path.clone(), req.clone()));
    }
    for sub in &folder.folders {
        collect_requests_from_folder(sub, &path, out);
    }
}
