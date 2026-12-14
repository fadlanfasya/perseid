use crate::domain::{
    CURRENT_STORAGE_VERSION, HistoryData, HistoryEntry, StorageEnvelope, WorkspaceData,
};
use crate::secrets::{decrypt_secret, encrypt_secret};
use crate::sequence::{RunReport, RunReportsData};
use std::fs;
use std::path::{Path, PathBuf};
use thiserror::Error;
use uuid::Uuid;

#[derive(Debug, Error)]
pub enum StorageError {
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("JSON parse/serialize error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("Unsupported storage schema version {0} (expected {CURRENT_STORAGE_VERSION})")]
    UnsupportedVersion(u32),
}

/// Resolves the same `workspace.json` location Electron uses on Windows (`%APPDATA%/perseid/workspace.json`).
pub fn default_workspace_path() -> PathBuf {
    if let Ok(override_path) = std::env::var("PERSEID_WORKSPACE") {
        let trimmed = override_path.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    let base = dirs::config_dir().unwrap_or_else(|| PathBuf::from("."));
    base.join("perseid").join("workspace.json")
}

pub fn history_path_for(workspace_path: &Path) -> PathBuf {
    workspace_path
        .parent()
        .unwrap_or_else(|| Path::new("."))
        .join("history.json")
}

pub fn reports_path_for(workspace_path: &Path) -> PathBuf {
    workspace_path
        .parent()
        .unwrap_or_else(|| Path::new("."))
        .join("run-reports.json")
}

pub fn load_workspace(path: &Path) -> Result<(WorkspaceData, bool), StorageError> {
    if !path.exists() {
        return Ok((WorkspaceData::create_starter_workspace(), false));
    }
    let raw = fs::read_to_string(path)?;
    let mut envelope: StorageEnvelope<WorkspaceData> = serde_json::from_str(&raw)?;
    if envelope.version != CURRENT_STORAGE_VERSION {
        return Err(StorageError::UnsupportedVersion(envelope.version));
    }
    // Decrypt any native DPAPI secret values into memory for seamless editing & runtime use.
    for env in &mut envelope.data.environments {
        for var in &mut env.variables {
            if var.secret {
                if let Some(enc) = var.encrypted_value.as_deref() {
                    if let Ok(Some(plain)) = decrypt_secret(enc) {
                        var.value = plain;
                        var.has_value = Some(!var.value.is_empty());
                    } else {
                        var.has_value = Some(!enc.is_empty());
                    }
                } else {
                    var.has_value = Some(!var.value.is_empty());
                }
            }
        }
    }
    Ok((envelope.data, true))
}

pub fn save_workspace(path: &Path, workspace: &WorkspaceData) -> Result<(), StorageError> {
    let mut to_store = workspace.clone();
    // Never write secret plaintext to disk: encrypt via OS DPAPI (or preserve existing Electron ciphertext).
    for env in &mut to_store.environments {
        for var in &mut env.variables {
            if var.secret {
                if !var.value.is_empty() {
                    if let Ok(cipher) = encrypt_secret(&var.value) {
                        var.encrypted_value = Some(cipher);
                        var.has_value = Some(true);
                    }
                    var.value.clear();
                } else if var.encrypted_value.is_some() {
                    var.has_value = Some(true);
                } else {
                    var.has_value = Some(false);
                }
            } else {
                var.encrypted_value = None;
                var.has_value = None;
            }
        }
    }
    let envelope = StorageEnvelope::new(&to_store);
    let json = serde_json::to_string_pretty(&envelope)?;
    atomic_write(path, json.as_bytes())
}

pub fn load_run_reports(workspace_path: &Path) -> Result<Vec<RunReport>, StorageError> {
    let path = reports_path_for(workspace_path);
    if !path.exists() {
        return Ok(Vec::new());
    }
    let raw = fs::read_to_string(&path)?;
    let envelope: StorageEnvelope<RunReportsData> = serde_json::from_str(&raw)?;
    if envelope.version != CURRENT_STORAGE_VERSION {
        return Err(StorageError::UnsupportedVersion(envelope.version));
    }
    Ok(envelope.data.reports)
}

pub fn append_run_report(
    workspace_path: &Path,
    report: RunReport,
    retention: usize,
) -> Result<Vec<RunReport>, StorageError> {
    let mut reports = load_run_reports(workspace_path).unwrap_or_default();
    reports.insert(0, report);
    if retention > 0 && reports.len() > retention {
        reports.truncate(retention);
    }
    let envelope = StorageEnvelope::new(RunReportsData {
        reports: reports.clone(),
    });
    let json = serde_json::to_string_pretty(&envelope)?;
    atomic_write(&reports_path_for(workspace_path), json.as_bytes())?;
    Ok(reports)
}

pub fn clear_run_reports(workspace_path: &Path) -> Result<(), StorageError> {
    let envelope = StorageEnvelope::new(RunReportsData {
        reports: Vec::new(),
    });
    let json = serde_json::to_string_pretty(&envelope)?;
    atomic_write(&reports_path_for(workspace_path), json.as_bytes())
}

pub fn clear_history(workspace_path: &Path) -> Result<(), StorageError> {
    let envelope = StorageEnvelope::new(HistoryData {
        entries: Vec::new(),
    });
    let json = serde_json::to_string_pretty(&envelope)?;
    atomic_write(&history_path_for(workspace_path), json.as_bytes())
}

pub fn load_history(workspace_path: &Path) -> Result<Vec<HistoryEntry>, StorageError> {
    let path = history_path_for(workspace_path);
    if !path.exists() {
        return Ok(Vec::new());
    }
    let raw = fs::read_to_string(&path)?;
    let envelope: StorageEnvelope<HistoryData> = serde_json::from_str(&raw)?;
    if envelope.version != CURRENT_STORAGE_VERSION {
        return Err(StorageError::UnsupportedVersion(envelope.version));
    }
    Ok(envelope.data.entries)
}

pub fn append_history_entry(
    workspace_path: &Path,
    entry: HistoryEntry,
    limit: usize,
) -> Result<Vec<HistoryEntry>, StorageError> {
    let mut entries = load_history(workspace_path).unwrap_or_default();
    entries.insert(0, entry);
    if limit > 0 && entries.len() > limit {
        entries.truncate(limit);
    }
    let envelope = StorageEnvelope::new(HistoryData {
        entries: entries.clone(),
    });
    let json = serde_json::to_string_pretty(&envelope)?;
    atomic_write(&history_path_for(workspace_path), json.as_bytes())?;
    Ok(entries)
}

fn atomic_write(path: &Path, bytes: &[u8]) -> Result<(), StorageError> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let tmp_name = format!(
        ".{}.{}.tmp",
        path.file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("perseid"),
        Uuid::new_v4()
    );
    let tmp_path = path
        .parent()
        .unwrap_or_else(|| Path::new("."))
        .join(tmp_name);
    fs::write(&tmp_path, bytes)?;
    // On Windows, fs::rename fails if target exists in some filesystems; fallback to remove+rename.
    if fs::rename(&tmp_path, path).is_err() {
        if path.exists() {
            let _ = fs::remove_file(path);
        }
        fs::rename(&tmp_path, path)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domain::{Collection, HttpMethod, RequestDefinition};

    #[test]
    fn roundtrips_electron_workspace_envelope() {
        let dir = std::env::temp_dir().join(format!("perseid-core-test-{}", Uuid::new_v4()));
        let file = dir.join("workspace.json");

        let mut ws = WorkspaceData::create_starter_workspace();
        let mut col = Collection::new("Extra");
        let mut req = RequestDefinition::new_default(15_000);
        req.method = HttpMethod::Patch;
        col.requests.push(req);
        ws.collections.push(col);

        save_workspace(&file, &ws).unwrap();
        let (loaded, existed) = load_workspace(&file).unwrap();
        assert!(existed);
        assert_eq!(loaded.collections.len(), 2);
        assert_eq!(loaded.collections[1].requests[0].method, HttpMethod::Patch);

        let _ = fs::remove_dir_all(&dir);
    }
}
