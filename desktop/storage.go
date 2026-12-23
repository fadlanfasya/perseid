package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"

	"github.com/google/uuid"
	"gopkg.in/yaml.v3"
)

const (
	currentStorageVersion = 1
	folderManifestName    = "perseid.yaml"
)

type storageEnvelope[T any] struct {
	Version int `json:"version"`
	Data    T   `json:"data"`
}

type historyFileData struct {
	Entries []HistoryEntry `json:"entries"`
}

type reportsFileData struct {
	Reports []RunReport `json:"reports"`
}

type appStorageConfig struct {
	Mode          string   `json:"mode"` // "local" | "folder"
	FolderPath    string   `json:"folderPath,omitempty"`
	RecentFolders []string `json:"recentFolders"`
}

type RuntimeEnvironment struct {
	Variables        map[string]string
	SecretsByID      map[string]string
	SecretKeys       map[string]bool
	SecretValues     []string
	HistoryLimit     int
	AllowInsecureTls bool
	ProxyURL         string
	EnableCookieJar  bool
}

type WorkspaceManager struct {
	mu          sync.Mutex
	userDataDir string
	configPath  string
	config      appStorageConfig
}

func NewWorkspaceManager(userDataDir string) *WorkspaceManager {
	_ = os.MkdirAll(userDataDir, 0o755)
	wm := &WorkspaceManager{
		userDataDir: userDataDir,
		configPath:  filepath.Join(userDataDir, "app-config.json"),
		config:      appStorageConfig{Mode: "local", RecentFolders: []string{}},
	}
	if raw, err := os.ReadFile(wm.configPath); err == nil {
		var parsed appStorageConfig
		if json.Unmarshal(raw, &parsed) == nil {
			if parsed.Mode == "folder" && parsed.FolderPath != "" {
				if st, err := os.Stat(parsed.FolderPath); err == nil && st.IsDir() {
					wm.config.Mode = "folder"
					wm.config.FolderPath = filepath.Clean(parsed.FolderPath)
				}
			}
			for _, f := range parsed.RecentFolders {
				if strings.TrimSpace(f) != "" {
					wm.config.RecentFolders = append(wm.config.RecentFolders, f)
				}
			}
			if len(wm.config.RecentFolders) > 8 {
				wm.config.RecentFolders = wm.config.RecentFolders[:8]
			}
		}
	}
	return wm
}

func atomicWriteFile(target string, data []byte, perm os.FileMode) error {
	if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
		return err
	}
	tmp := filepath.Join(filepath.Dir(target), "."+uuid.NewString()+".tmp")
	if err := os.WriteFile(tmp, data, perm); err != nil {
		return err
	}
	if err := os.Rename(tmp, target); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

func writeTextIfChanged(target string, content string) error {
	if existing, err := os.ReadFile(target); err == nil && string(existing) == content {
		return nil
	}
	return atomicWriteFile(target, []byte(content), 0o644)
}

func (wm *WorkspaceManager) localWorkspacePath() string {
	return filepath.Join(wm.userDataDir, "workspace.json")
}

func (wm *WorkspaceManager) vaultDirForFolder(folderPath string) string {
	abs, _ := filepath.Abs(folderPath)
	sum := sha256.Sum256([]byte(strings.ToLower(abs)))
	return filepath.Join(wm.userDataDir, "folder-vaults", hex.EncodeToString(sum[:])[:16])
}

func (wm *WorkspaceManager) activeVaultDirLocked() string {
	if wm.config.Mode == "folder" && wm.config.FolderPath != "" {
		return wm.vaultDirForFolder(wm.config.FolderPath)
	}
	return wm.userDataDir
}

func (wm *WorkspaceManager) activeWorkspacePathLocked() string {
	if wm.config.Mode == "folder" && wm.config.FolderPath != "" {
		return wm.config.FolderPath
	}
	return wm.localWorkspacePath()
}

func (wm *WorkspaceManager) persistConfigLocked() error {
	raw, err := json.MarshalIndent(wm.config, "", "  ")
	if err != nil {
		return err
	}
	return atomicWriteFile(wm.configPath, append(raw, '\n'), 0o600)
}

func toPublicWorkspace(stored WorkspaceData) WorkspaceData {
	out := stored
	if out.Collections == nil {
		out.Collections = []Collection{}
	}
	if out.Sequences == nil {
		out.Sequences = []SequenceDefinition{}
	}
	envs := make([]Environment, len(stored.Environments))
	for i, env := range stored.Environments {
		vars := make([]EnvironmentVariable, len(env.Variables))
		for j, v := range env.Variables {
			pub := EnvironmentVariable{
				ID:      v.ID,
				Key:     v.Key,
				Enabled: v.Enabled,
				Secret:  v.Secret,
			}
			if v.Secret {
				has := v.EncryptedValue != ""
				pub.HasValue = &has
				pub.Value = ""
			} else {
				pub.Value = v.Value
			}
			vars[j] = pub
		}
		envs[i] = Environment{ID: env.ID, Name: env.Name, Variables: vars}
	}
	out.Environments = envs
	return out
}

func normalizeWorkspaceSlices(ws *WorkspaceData) {
	if ws.Collections == nil {
		ws.Collections = []Collection{}
	}
	for i := range ws.Collections {
		normalizeCollection(&ws.Collections[i])
	}
	if ws.Environments == nil {
		ws.Environments = []Environment{}
	}
	for i := range ws.Environments {
		if ws.Environments[i].Variables == nil {
			ws.Environments[i].Variables = []EnvironmentVariable{}
		}
	}
	if ws.Sequences == nil {
		ws.Sequences = []SequenceDefinition{}
	}
	for i := range ws.Sequences {
		if ws.Sequences[i].Steps == nil {
			ws.Sequences[i].Steps = []SequenceStep{}
		}
		for j := range ws.Sequences[i].Steps {
			if ws.Sequences[i].Steps[j].Extractions == nil {
				ws.Sequences[i].Steps[j].Extractions = []Extraction{}
			}
			if ws.Sequences[i].Steps[j].Assertions == nil {
				ws.Sequences[i].Steps[j].Assertions = []Assertion{}
			}
		}
	}
	if ws.Settings.RequestTimeoutMs <= 0 {
		ws.Settings.RequestTimeoutMs = 30000
	}
	if ws.Settings.HistoryLimit <= 0 {
		ws.Settings.HistoryLimit = 100
	}
	if ws.Settings.ReportRetention <= 0 {
		ws.Settings.ReportRetention = 50
	}
}

func normalizeCollection(c *Collection) {
	if c.Folders == nil {
		c.Folders = []CollectionFolder{}
	}
	if c.Requests == nil {
		c.Requests = []RequestDefinition{}
	}
	for i := range c.Requests {
		normalizeRequest(&c.Requests[i])
	}
	for i := range c.Folders {
		normalizeFolder(&c.Folders[i])
	}
}

func normalizeFolder(f *CollectionFolder) {
	if f.Folders == nil {
		f.Folders = []CollectionFolder{}
	}
	if f.Requests == nil {
		f.Requests = []RequestDefinition{}
	}
	for i := range f.Requests {
		normalizeRequest(&f.Requests[i])
	}
	for i := range f.Folders {
		normalizeFolder(&f.Folders[i])
	}
}

func normalizeRequest(r *RequestDefinition) {
	if r.Query == nil {
		r.Query = []KeyValue{}
	}
	if r.Headers == nil {
		r.Headers = []KeyValue{}
	}
	if r.Auth.Type == "" {
		r.Auth.Type = "none"
	}
	if r.Body.Type == "" {
		r.Body.Type = "none"
	}
	if r.TimeoutMs <= 0 {
		r.TimeoutMs = 30000
	}
}

func (wm *WorkspaceManager) readLocalStoredLocked() (WorkspaceData, error) {
	raw, err := os.ReadFile(wm.localWorkspacePath())
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return defaultWorkspace(), nil
		}
		return defaultWorkspace(), err
	}
	var env storageEnvelope[WorkspaceData]
	if err := json.Unmarshal(raw, &env); err != nil {
		return defaultWorkspace(), err
	}
	normalizeWorkspaceSlices(&env.Data)
	return env.Data, nil
}

func (wm *WorkspaceManager) writeLocalStoredLocked(ws WorkspaceData) error {
	normalizeWorkspaceSlices(&ws)
	raw, err := json.MarshalIndent(storageEnvelope[WorkspaceData]{
		Version: currentStorageVersion,
		Data:    ws,
	}, "", "  ")
	if err != nil {
		return err
	}
	return atomicWriteFile(wm.localWorkspacePath(), append(raw, '\n'), 0o600)
}

// Vault secrets map for Git folder workspaces: secret variable ID -> encrypted DPAPI base64 string.
func (wm *WorkspaceManager) readFolderSecretsLocked(vaultDir string) map[string]string {
	raw, err := os.ReadFile(filepath.Join(vaultDir, "secrets.json"))
	if err != nil {
		return map[string]string{}
	}
	var out map[string]string
	if json.Unmarshal(raw, &out) != nil || out == nil {
		return map[string]string{}
	}
	return out
}

func (wm *WorkspaceManager) writeFolderSecretsLocked(vaultDir string, secrets map[string]string) error {
	raw, err := json.MarshalIndent(secrets, "", "  ")
	if err != nil {
		return err
	}
	return atomicWriteFile(filepath.Join(vaultDir, "secrets.json"), append(raw, '\n'), 0o600)
}

func (wm *WorkspaceManager) readStoredLocked() (WorkspaceData, error) {
	if wm.config.Mode == "folder" && wm.config.FolderPath != "" {
		ws, err := readFolderWorkspace(wm.config.FolderPath)
		if err != nil {
			return defaultWorkspace(), err
		}
		vaultSecrets := wm.readFolderSecretsLocked(wm.vaultDirForFolder(wm.config.FolderPath))
		for i := range ws.Environments {
			for j := range ws.Environments[i].Variables {
				v := &ws.Environments[i].Variables[j]
				if v.Secret {
					v.EncryptedValue = vaultSecrets[v.ID]
				}
			}
		}
		normalizeWorkspaceSlices(&ws)
		return ws, nil
	}
	return wm.readLocalStoredLocked()
}

func (wm *WorkspaceManager) LoadPublic() (WorkspaceData, error) {
	wm.mu.Lock()
	defer wm.mu.Unlock()
	stored, err := wm.readStoredLocked()
	if err != nil {
		return defaultWorkspace(), err
	}
	return toPublicWorkspace(stored), nil
}

func (wm *WorkspaceManager) Save(input SaveWorkspaceInput) (WorkspaceData, error) {
	wm.mu.Lock()
	defer wm.mu.Unlock()

	existing, err := wm.readStoredLocked()
	if err != nil {
		existing = defaultWorkspace()
	}

	existingSecrets := map[string]string{}
	for _, env := range existing.Environments {
		for _, v := range env.Variables {
			if v.EncryptedValue != "" {
				existingSecrets[v.ID] = v.EncryptedValue
			}
		}
	}

	nextSecrets := map[string]string{}
	nextEnvs := make([]Environment, len(input.Environments))
	for i, env := range input.Environments {
		vars := make([]EnvironmentVariable, len(env.Variables))
		for j, v := range env.Variables {
			nv := EnvironmentVariable{
				ID:      v.ID,
				Key:     v.Key,
				Enabled: v.Enabled,
				Secret:  v.Secret,
			}
			if v.Secret {
				nv.Value = ""
				if change, hasChange := input.SecretChanges[v.ID]; hasChange {
					if change != nil && *change != "" {
						enc, err := EncryptSecret(*change)
						if err != nil {
							return defaultWorkspace(), err
						}
						nv.EncryptedValue = enc
					}
				} else if prev, ok := existingSecrets[v.ID]; ok {
					nv.EncryptedValue = prev
				}
				if nv.EncryptedValue != "" {
					nextSecrets[v.ID] = nv.EncryptedValue
				}
			} else {
				nv.Value = v.Value
			}
			vars[j] = nv
		}
		nextEnvs[i] = Environment{ID: env.ID, Name: env.Name, Variables: vars}
	}

	stored := WorkspaceData{
		Settings:     input.Settings,
		Collections:  input.Collections,
		Environments: nextEnvs,
		Sequences:    input.Sequences,
	}
	normalizeWorkspaceSlices(&stored)

	if wm.config.Mode == "folder" && wm.config.FolderPath != "" {
		if err := writeFolderWorkspace(wm.config.FolderPath, stored); err != nil {
			return defaultWorkspace(), err
		}
		if err := wm.writeFolderSecretsLocked(wm.vaultDirForFolder(wm.config.FolderPath), nextSecrets); err != nil {
			return defaultWorkspace(), err
		}
	} else {
		if err := wm.writeLocalStoredLocked(stored); err != nil {
			return defaultWorkspace(), err
		}
	}

	return toPublicWorkspace(stored), nil
}

func (wm *WorkspaceManager) GetRuntimeEnvironment() (RuntimeEnvironment, WorkspaceData, error) {
	wm.mu.Lock()
	defer wm.mu.Unlock()
	ws, err := wm.readStoredLocked()
	if err != nil {
		return RuntimeEnvironment{}, defaultWorkspace(), err
	}

	rt := RuntimeEnvironment{
		Variables:        map[string]string{},
		SecretsByID:      map[string]string{},
		SecretKeys:       map[string]bool{},
		SecretValues:     []string{},
		HistoryLimit:     ws.Settings.HistoryLimit,
		AllowInsecureTls: ws.Settings.AllowInsecureTls,
		ProxyURL:         strings.TrimSpace(ws.Settings.ProxyURL),
		EnableCookieJar:  ws.Settings.EnableCookieJar == nil || *ws.Settings.EnableCookieJar,
	}

	var activeEnv *Environment
	if ws.Settings.ActiveEnvironmentID != nil {
		for i := range ws.Environments {
			if ws.Environments[i].ID == *ws.Settings.ActiveEnvironmentID {
				activeEnv = &ws.Environments[i]
				break
			}
		}
	}

	if activeEnv != nil {
		for _, v := range activeEnv.Variables {
			if v.Secret && strings.TrimSpace(v.Key) != "" {
				rt.SecretKeys[strings.TrimSpace(v.Key)] = true
			}
			if !v.Enabled {
				continue
			}
			if v.Secret {
				if v.EncryptedValue == "" {
					continue
				}
				plain, err := DecryptSecret(v.EncryptedValue)
				if err != nil {
					continue
				}
				rt.Variables[v.Key] = plain
				rt.SecretsByID[v.ID] = plain
				if plain != "" {
					rt.SecretValues = append(rt.SecretValues, plain)
				}
			} else {
				rt.Variables[v.Key] = v.Value
			}
		}
	}

	return rt, ws, nil
}

func (wm *WorkspaceManager) CountSecrets() int {
	wm.mu.Lock()
	defer wm.mu.Unlock()
	ws, err := wm.readStoredLocked()
	if err != nil {
		return 0
	}
	count := 0
	for _, env := range ws.Environments {
		for _, v := range env.Variables {
			if v.Secret {
				count++
			}
		}
	}
	return count
}

func (wm *WorkspaceManager) ListVaultSecrets(includePlaintext bool) ([]VaultSecretItem, error) {
	wm.mu.Lock()
	defer wm.mu.Unlock()
	ws, err := wm.readStoredLocked()
	if err != nil {
		return nil, err
	}
	items := []VaultSecretItem{}
	for _, env := range ws.Environments {
		for _, v := range env.Variables {
			if !v.Secret {
				continue
			}
			item := VaultSecretItem{
				EnvironmentID:   env.ID,
				EnvironmentName: env.Name,
				VariableID:      v.ID,
				Key:             v.Key,
				Enabled:         v.Enabled,
				HasValue:        v.EncryptedValue != "",
			}
			if includePlaintext && v.EncryptedValue != "" {
				if plain, err := DecryptSecret(v.EncryptedValue); err == nil {
					item.Value = plain
				} else {
					item.Value = ""
				}
			}
			items = append(items, item)
		}
	}
	return items, nil
}

func (wm *WorkspaceManager) DecryptSecretByID(variableID string) (string, bool, error) {
	wm.mu.Lock()
	defer wm.mu.Unlock()
	ws, err := wm.readStoredLocked()
	if err != nil {
		return "", false, err
	}
	for _, env := range ws.Environments {
		for _, v := range env.Variables {
			if v.ID == variableID && v.Secret {
				if v.EncryptedValue == "" {
					return "", true, nil
				}
				plain, err := DecryptSecret(v.EncryptedValue)
				return plain, true, err
			}
		}
	}
	return "", false, nil
}

type EnvMutation struct {
	Action string // "set" | "unset"
	Key    string
	Value  string
	Secret *bool
}

func (wm *WorkspaceManager) ApplyEnvironmentMutations(mutations []EnvMutation) (bool, string, error) {
	if len(mutations) == 0 {
		return false, "", nil
	}
	wm.mu.Lock()
	defer wm.mu.Unlock()

	ws, err := wm.readStoredLocked()
	if err != nil {
		return false, "", err
	}

	envIdx := -1
	if ws.Settings.ActiveEnvironmentID != nil {
		for i := range ws.Environments {
			if ws.Environments[i].ID == *ws.Settings.ActiveEnvironmentID {
				envIdx = i
				break
			}
		}
	}

	hasSet := false
	for _, m := range mutations {
		if m.Action == "set" {
			hasSet = true
			break
		}
	}
	if envIdx < 0 {
		if !hasSet {
			return false, "", nil
		}
		if len(ws.Environments) == 1 {
			envIdx = 0
		} else {
			for i := range ws.Environments {
				if ws.Environments[i].Name == "Default" {
					envIdx = i
					break
				}
			}
			if envIdx < 0 {
				ws.Environments = append(ws.Environments, Environment{
					ID:        uuid.NewString(),
					Name:      "Default",
					Variables: []EnvironmentVariable{},
				})
				envIdx = len(ws.Environments) - 1
			}
		}
		id := ws.Environments[envIdx].ID
		ws.Settings.ActiveEnvironmentID = &id
	}

	changed := false
	env := &ws.Environments[envIdx]
	for _, m := range mutations {
		key := strings.TrimSpace(m.Key)
		if key == "" {
			continue
		}
		varIdx := -1
		for i := range env.Variables {
			if env.Variables[i].Key == key {
				varIdx = i
				break
			}
		}
		if m.Action == "unset" {
			if varIdx >= 0 {
				env.Variables = append(env.Variables[:varIdx], env.Variables[varIdx+1:]...)
				changed = true
			}
			continue
		}
		isSecret := false
		if m.Secret != nil {
			isSecret = *m.Secret
		} else if varIdx >= 0 {
			isSecret = env.Variables[varIdx].Secret
		}

		if varIdx >= 0 {
			v := &env.Variables[varIdx]
			v.Enabled = true
			v.Secret = isSecret
			if isSecret {
				v.Value = ""
				if m.Value != "" {
					enc, err := EncryptSecret(m.Value)
					if err != nil {
						return false, "", err
					}
					v.EncryptedValue = enc
				} else {
					v.EncryptedValue = ""
				}
			} else {
				v.Value = m.Value
				v.EncryptedValue = ""
			}
			changed = true
		} else {
			nv := EnvironmentVariable{
				ID:      uuid.NewString(),
				Key:     key,
				Enabled: true,
				Secret:  isSecret,
			}
			if isSecret {
				if m.Value != "" {
					enc, err := EncryptSecret(m.Value)
					if err != nil {
						return false, "", err
					}
					nv.EncryptedValue = enc
				}
			} else {
				nv.Value = m.Value
			}
			env.Variables = append(env.Variables, nv)
			changed = true
		}
	}

	if !changed {
		return false, env.Name, nil
	}

	if wm.config.Mode == "folder" && wm.config.FolderPath != "" {
		if err := writeFolderWorkspace(wm.config.FolderPath, ws); err != nil {
			return false, "", err
		}
		secrets := map[string]string{}
		for _, e := range ws.Environments {
			for _, v := range e.Variables {
				if v.EncryptedValue != "" {
					secrets[v.ID] = v.EncryptedValue
				}
			}
		}
		if err := wm.writeFolderSecretsLocked(wm.vaultDirForFolder(wm.config.FolderPath), secrets); err != nil {
			return false, "", err
		}
	} else {
		if err := wm.writeLocalStoredLocked(ws); err != nil {
			return false, "", err
		}
	}

	return true, env.Name, nil
}

// History persistence
func (wm *WorkspaceManager) LoadHistory() ([]HistoryEntry, error) {
	wm.mu.Lock()
	defer wm.mu.Unlock()
	path := filepath.Join(wm.activeVaultDirLocked(), "history.json")
	raw, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return []HistoryEntry{}, nil
		}
		return nil, err
	}
	var env storageEnvelope[historyFileData]
	if err := json.Unmarshal(raw, &env); err != nil {
		return []HistoryEntry{}, nil
	}
	if env.Data.Entries == nil {
		return []HistoryEntry{}, nil
	}
	return env.Data.Entries, nil
}

func (wm *WorkspaceManager) AppendHistory(entry HistoryEntry, secrets []string, limit int) error {
	wm.mu.Lock()
	defer wm.mu.Unlock()
	path := filepath.Join(wm.activeVaultDirLocked(), "history.json")
	var entries []HistoryEntry
	if raw, err := os.ReadFile(path); err == nil {
		var env storageEnvelope[historyFileData]
		if json.Unmarshal(raw, &env) == nil && env.Data.Entries != nil {
			entries = env.Data.Entries
		}
	}
	clean := RedactStruct(entry, secrets)
	entries = append([]HistoryEntry{clean}, entries...)
	if limit <= 0 {
		limit = 100
	}
	if len(entries) > limit {
		entries = entries[:limit]
	}
	raw, err := json.MarshalIndent(storageEnvelope[historyFileData]{
		Version: currentStorageVersion,
		Data:    historyFileData{Entries: entries},
	}, "", "  ")
	if err != nil {
		return err
	}
	return atomicWriteFile(path, append(raw, '\n'), 0o600)
}

func (wm *WorkspaceManager) AppendHistoryBatch(batch []HistoryEntry, secrets []string, limit int) error {
	if len(batch) == 0 {
		return nil
	}
	wm.mu.Lock()
	defer wm.mu.Unlock()
	path := filepath.Join(wm.activeVaultDirLocked(), "history.json")
	var existing []HistoryEntry
	if raw, err := os.ReadFile(path); err == nil {
		var env storageEnvelope[historyFileData]
		if json.Unmarshal(raw, &env) == nil && env.Data.Entries != nil {
			existing = env.Data.Entries
		}
	}
	if limit <= 0 {
		limit = 100
	}
	// Keep newest entries first (batch is chronological, so reverse it)
	entries := make([]HistoryEntry, 0, limit)
	for i := len(batch) - 1; i >= 0 && len(entries) < limit; i-- {
		entries = append(entries, RedactStruct(batch[i], secrets))
	}
	for _, old := range existing {
		if len(entries) >= limit {
			break
		}
		entries = append(entries, old)
	}
	raw, err := json.MarshalIndent(storageEnvelope[historyFileData]{
		Version: currentStorageVersion,
		Data:    historyFileData{Entries: entries},
	}, "", "  ")
	if err != nil {
		return err
	}
	return atomicWriteFile(path, append(raw, '\n'), 0o600)
}

func (wm *WorkspaceManager) ClearHistory() error {
	wm.mu.Lock()
	defer wm.mu.Unlock()
	path := filepath.Join(wm.activeVaultDirLocked(), "history.json")
	raw, _ := json.MarshalIndent(storageEnvelope[historyFileData]{
		Version: currentStorageVersion,
		Data:    historyFileData{Entries: []HistoryEntry{}},
	}, "", "  ")
	return atomicWriteFile(path, append(raw, '\n'), 0o600)
}

// Run reports persistence
func (wm *WorkspaceManager) LoadRunReports() ([]RunReport, error) {
	wm.mu.Lock()
	defer wm.mu.Unlock()
	path := filepath.Join(wm.activeVaultDirLocked(), "run-reports.json")
	raw, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return []RunReport{}, nil
		}
		return nil, err
	}
	var env storageEnvelope[reportsFileData]
	if err := json.Unmarshal(raw, &env); err != nil || env.Data.Reports == nil {
		return []RunReport{}, nil
	}
	for i := range env.Data.Reports {
		if env.Data.Reports[i].Steps == nil {
			env.Data.Reports[i].Steps = []StepReport{}
		}
		for j := range env.Data.Reports[i].Steps {
			if env.Data.Reports[i].Steps[j].Assertions == nil {
				env.Data.Reports[i].Steps[j].Assertions = []AssertionResult{}
			}
			if env.Data.Reports[i].Steps[j].Extractions == nil {
				env.Data.Reports[i].Steps[j].Extractions = []ExtractionResult{}
			}
		}
	}
	return env.Data.Reports, nil
}

func (wm *WorkspaceManager) AppendRunReport(report RunReport, secrets []string, retention int) error {
	wm.mu.Lock()
	defer wm.mu.Unlock()
	path := filepath.Join(wm.activeVaultDirLocked(), "run-reports.json")
	var reports []RunReport
	if raw, err := os.ReadFile(path); err == nil {
		var env storageEnvelope[reportsFileData]
		if json.Unmarshal(raw, &env) == nil && env.Data.Reports != nil {
			reports = env.Data.Reports
		}
	}
	clean := RedactStruct(report, secrets)
	reports = append([]RunReport{clean}, reports...)
	if retention <= 0 {
		retention = 50
	}
	// Keep up to retention reports per sequence
	counts := map[string]int{}
	kept := make([]RunReport, 0, len(reports))
	for _, r := range reports {
		counts[r.SequenceID]++
		if counts[r.SequenceID] <= retention {
			kept = append(kept, r)
		}
	}
	raw, err := json.MarshalIndent(storageEnvelope[reportsFileData]{
		Version: currentStorageVersion,
		Data:    reportsFileData{Reports: kept},
	}, "", "  ")
	if err != nil {
		return err
	}
	return atomicWriteFile(path, append(raw, '\n'), 0o600)
}

func (wm *WorkspaceManager) ClearRunReports() error {
	wm.mu.Lock()
	defer wm.mu.Unlock()
	path := filepath.Join(wm.activeVaultDirLocked(), "run-reports.json")
	raw, _ := json.MarshalIndent(storageEnvelope[reportsFileData]{
		Version: currentStorageVersion,
		Data:    reportsFileData{Reports: []RunReport{}},
	}, "", "  ")
	return atomicWriteFile(path, append(raw, '\n'), 0o600)
}

// Storage mode & Git inspection
type gitInspection struct {
	FolderPath   string
	HasManifest  bool
	IsEmpty      bool
	IsGitRepo    bool
	Branch       string
	ChangedFiles int
}

func inspectGitFolder(folderPath string) gitInspection {
	abs, _ := filepath.Abs(folderPath)
	info := gitInspection{FolderPath: abs}
	if _, err := os.Stat(filepath.Join(abs, folderManifestName)); err == nil {
		info.HasManifest = true
	}
	if entries, err := os.ReadDir(abs); err == nil {
		nonDot := 0
		for _, e := range entries {
			if !strings.HasPrefix(e.Name(), ".") {
				nonDot++
			}
		}
		info.IsEmpty = nonDot == 0
	}
	cmd := exec.Command("git", "-C", abs, "symbolic-ref", "--short", "HEAD")
	hideCmdWindow(cmd)
	out, err := cmd.Output()
	if err != nil {
		fallback := exec.Command("git", "-C", abs, "rev-parse", "--abbrev-ref", "HEAD")
		hideCmdWindow(fallback)
		out, err = fallback.Output()
	}
	if err == nil {
		info.IsGitRepo = true
		info.Branch = strings.TrimSpace(string(out))
		stCmd := exec.Command("git", "-C", abs, "-c", "core.quotepath=false", "status", "--porcelain=v1", "-uall", "--", ".")
		hideCmdWindow(stCmd)
		if stOut, err := stCmd.Output(); err == nil {
			trimmed := strings.TrimRight(strings.ReplaceAll(string(stOut), "\r\n", "\n"), "\n")
			if trimmed == "" {
				info.ChangedFiles = 0
			} else {
				info.ChangedFiles = len(strings.Split(trimmed, "\n"))
			}
		}
	}
	return info
}

func (wm *WorkspaceManager) GetStorageInfo() WorkspaceStorageInfo {
	wm.mu.Lock()
	cfg := wm.config
	localPath := wm.localWorkspacePath()
	wm.mu.Unlock()

	recent := cfg.RecentFolders
	if recent == nil {
		recent = []string{}
	}
	if cfg.Mode == "folder" && cfg.FolderPath != "" {
		insp := inspectGitFolder(cfg.FolderPath)
		return WorkspaceStorageInfo{
			Mode:            "folder",
			Path:            cfg.FolderPath,
			FolderPath:      cfg.FolderPath,
			RecentFolders:   recent,
			IsGitRepo:       insp.IsGitRepo,
			GitBranch:       insp.Branch,
			GitChangedFiles: insp.ChangedFiles,
		}
	}
	return WorkspaceStorageInfo{
		Mode:          "local",
		Path:          localPath,
		RecentFolders: recent,
	}
}

func (wm *WorkspaceManager) SwitchStorage(input SwitchWorkspaceStorageInput) (WorkspaceReloadResult, error) {
	wm.mu.Lock()
	defer wm.mu.Unlock()

	if input.Mode == "local" {
		wm.config.Mode = "local"
		wm.config.FolderPath = ""
		_ = wm.persistConfigLocked()
		stored, err := wm.readStoredLocked()
		if err != nil {
			return WorkspaceReloadResult{}, err
		}
		return WorkspaceReloadResult{
			Storage: WorkspaceStorageInfo{
				Mode:          "local",
				Path:          wm.localWorkspacePath(),
				RecentFolders: wm.config.RecentFolders,
			},
			Workspace: toPublicWorkspace(stored),
		}, nil
	}

	target := strings.TrimSpace(input.FolderPath)
	if target == "" {
		return WorkspaceReloadResult{}, errors.New("a folder path is required for Git-native workspace mode")
	}
	abs, _ := filepath.Abs(target)
	insp := inspectGitFolder(abs)
	if !insp.HasManifest {
		var seed WorkspaceData
		var secrets map[string]string
		if input.ExportCurrent {
			cur, err := wm.readStoredLocked()
			if err == nil {
				seed = cur
				secrets = map[string]string{}
				for _, env := range cur.Environments {
					for _, v := range env.Variables {
						if v.EncryptedValue != "" {
							secrets[v.ID] = v.EncryptedValue
						}
					}
				}
			} else {
				seed = defaultWorkspace()
			}
		} else {
			seed = defaultWorkspace()
		}
		if err := writeFolderWorkspace(abs, seed); err != nil {
			return WorkspaceReloadResult{}, err
		}
		if len(secrets) > 0 {
			_ = wm.writeFolderSecretsLocked(wm.vaultDirForFolder(abs), secrets)
		}
	}

	nextRecent := []string{abs}
	for _, r := range wm.config.RecentFolders {
		if !strings.EqualFold(filepath.Clean(r), abs) {
			nextRecent = append(nextRecent, r)
		}
		if len(nextRecent) >= 8 {
			break
		}
	}
	wm.config.Mode = "folder"
	wm.config.FolderPath = abs
	wm.config.RecentFolders = nextRecent
	_ = wm.persistConfigLocked()

	stored, err := wm.readStoredLocked()
	if err != nil {
		return WorkspaceReloadResult{}, err
	}
	postInsp := inspectGitFolder(abs)
	return WorkspaceReloadResult{
		Storage: WorkspaceStorageInfo{
			Mode:            "folder",
			Path:            abs,
			FolderPath:      abs,
			RecentFolders:   wm.config.RecentFolders,
			IsGitRepo:       postInsp.IsGitRepo,
			GitBranch:       postInsp.Branch,
			GitChangedFiles: postInsp.ChangedFiles,
		},
		Workspace: toPublicWorkspace(stored),
	}, nil
}

// --- Git-native YAML folder serialization (compatible with src/main/folder-workspace.ts & perseid-cli) ---

type folderManifest struct {
	Version           int               `yaml:"version"`
	Format            string            `yaml:"format"`
	Settings          WorkspaceSettings `yaml:"settings"`
	CollectionsOrder  []string          `yaml:"collectionsOrder,omitempty"`
	EnvironmentsOrder []string          `yaml:"environmentsOrder,omitempty"`
	SequencesOrder    []string          `yaml:"sequencesOrder,omitempty"`
}

type storedCollectionMeta struct {
	ID            string      `yaml:"id"`
	Name          string      `yaml:"name"`
	Description   string      `yaml:"description,omitempty"`
	Auth          *AuthConfig `yaml:"auth,omitempty"`
	Headers       []KeyValue  `yaml:"headers,omitempty"`
	FoldersOrder  []string    `yaml:"foldersOrder,omitempty"`
	RequestsOrder []string    `yaml:"requestsOrder,omitempty"`
}

type storedFolderMeta struct {
	ID            string      `yaml:"id"`
	Name          string      `yaml:"name"`
	Auth          *AuthConfig `yaml:"auth,omitempty"`
	Headers       []KeyValue  `yaml:"headers,omitempty"`
	FoldersOrder  []string    `yaml:"foldersOrder,omitempty"`
	RequestsOrder []string    `yaml:"requestsOrder,omitempty"`
}

var nonAlnum = regexp.MustCompile(`[^a-z0-9]+`)
var reservedSlugs = map[string]bool{"collection": true, "folder": true, "perseid": true, "index": true}

func toSlug(name, fallback string) string {
	s := strings.ToLower(name)
	s = nonAlnum.ReplaceAllString(s, "-")
	s = strings.Trim(s, "-")
	if len(s) > 48 {
		s = s[:48]
	}
	if s == "" {
		s = fallback
	}
	if reservedSlugs[s] {
		s += "-item"
	}
	return s
}

func allocSlug(base string, used map[string]bool) string {
	cand := base
	n := 2
	for used[cand] {
		cand = fmt.Sprintf("%s-%d", base, n)
		n++
	}
	used[cand] = true
	return cand
}

func isYamlFile(name string) bool {
	l := strings.ToLower(name)
	return strings.HasSuffix(l, ".yaml") || strings.HasSuffix(l, ".yml")
}

func sortByIDOrder[T any](items []T, getID func(T) string, getName func(T) string, order []string) []T {
	idx := map[string]int{}
	for i, id := range order {
		idx[id] = i
	}
	out := make([]T, len(items))
	copy(out, items)
	sort.SliceStable(out, func(i, j int) bool {
		ai, aok := idx[getID(out[i])]
		bi, bok := idx[getID(out[j])]
		if aok && bok {
			return ai < bi
		}
		if aok {
			return true
		}
		if bok {
			return false
		}
		return strings.Compare(getName(out[i]), getName(out[j])) < 0
	})
	return out
}

func marshalYaml(v any) (string, error) {
	b, err := yaml.Marshal(v)
	return string(b), err
}

func writeFolderTree(dir string, f CollectionFolder, written map[string]bool) error {
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	fOrder := make([]string, len(f.Folders))
	for i, sub := range f.Folders {
		fOrder[i] = sub.ID
	}
	rOrder := make([]string, len(f.Requests))
	for i, r := range f.Requests {
		rOrder[i] = r.ID
	}
	meta := storedFolderMeta{
		ID:            f.ID,
		Name:          f.Name,
		Auth:          f.Auth,
		Headers:       f.Headers,
		FoldersOrder:  fOrder,
		RequestsOrder: rOrder,
	}
	metaStr, err := marshalYaml(meta)
	if err != nil {
		return err
	}
	metaPath := filepath.Join(dir, "folder.yaml")
	if err := writeTextIfChanged(metaPath, metaStr); err != nil {
		return err
	}
	absMeta, _ := filepath.Abs(metaPath)
	written[strings.ToLower(absMeta)] = true

	usedFiles := map[string]bool{}
	for _, r := range f.Requests {
		slug := allocSlug(toSlug(r.Name, "request"), usedFiles)
		p := filepath.Join(dir, slug+".yaml")
		s, err := marshalYaml(r)
		if err != nil {
			return err
		}
		if err := writeTextIfChanged(p, s); err != nil {
			return err
		}
		absP, _ := filepath.Abs(p)
		written[strings.ToLower(absP)] = true
	}
	usedDirs := map[string]bool{}
	for _, sub := range f.Folders {
		slug := allocSlug(toSlug(sub.Name, "folder"), usedDirs)
		if err := writeFolderTree(filepath.Join(dir, slug), sub, written); err != nil {
			return err
		}
	}
	return nil
}

func writeFolderWorkspace(root string, ws WorkspaceData) error {
	absRoot, _ := filepath.Abs(root)
	if err := os.MkdirAll(absRoot, 0o755); err != nil {
		return err
	}
	written := map[string]bool{}

	cOrder := make([]string, len(ws.Collections))
	for i, c := range ws.Collections {
		cOrder[i] = c.ID
	}
	eOrder := make([]string, len(ws.Environments))
	for i, e := range ws.Environments {
		eOrder[i] = e.ID
	}
	sOrder := make([]string, len(ws.Sequences))
	for i, s := range ws.Sequences {
		sOrder[i] = s.ID
	}

	manifest := folderManifest{
		Version:           currentStorageVersion,
		Format:            "perseid-folder",
		Settings:          ws.Settings,
		CollectionsOrder:  cOrder,
		EnvironmentsOrder: eOrder,
		SequencesOrder:    sOrder,
	}
	mStr, err := marshalYaml(manifest)
	if err != nil {
		return err
	}
	mPath := filepath.Join(absRoot, folderManifestName)
	if err := writeTextIfChanged(mPath, mStr); err != nil {
		return err
	}
	written[strings.ToLower(mPath)] = true

	// Collections
	colRoot := filepath.Join(absRoot, "collections")
	usedColDirs := map[string]bool{}
	for _, col := range ws.Collections {
		slug := allocSlug(toSlug(col.Name, "collection"), usedColDirs)
		colDir := filepath.Join(colRoot, slug)
		if err := os.MkdirAll(colDir, 0o755); err != nil {
			return err
		}
		fOrder := make([]string, len(col.Folders))
		for i, sub := range col.Folders {
			fOrder[i] = sub.ID
		}
		rOrder := make([]string, len(col.Requests))
		for i, r := range col.Requests {
			rOrder[i] = r.ID
		}
		meta := storedCollectionMeta{
			ID:            col.ID,
			Name:          col.Name,
			Description:   col.Description,
			Auth:          col.Auth,
			Headers:       col.Headers,
			FoldersOrder:  fOrder,
			RequestsOrder: rOrder,
		}
		metaStr, err := marshalYaml(meta)
		if err != nil {
			return err
		}
		metaPath := filepath.Join(colDir, "collection.yaml")
		if err := writeTextIfChanged(metaPath, metaStr); err != nil {
			return err
		}
		written[strings.ToLower(metaPath)] = true

		usedFiles := map[string]bool{}
		for _, r := range col.Requests {
			rSlug := allocSlug(toSlug(r.Name, "request"), usedFiles)
			rp := filepath.Join(colDir, rSlug+".yaml")
			rs, err := marshalYaml(r)
			if err != nil {
				return err
			}
			if err := writeTextIfChanged(rp, rs); err != nil {
				return err
			}
			written[strings.ToLower(rp)] = true
		}
		usedSub := map[string]bool{}
		for _, sub := range col.Folders {
			sSlug := allocSlug(toSlug(sub.Name, "folder"), usedSub)
			if err := writeFolderTree(filepath.Join(colDir, sSlug), sub, written); err != nil {
				return err
			}
		}
	}

	// Environments (never write secret plaintext or ciphertext into YAML)
	envRoot := filepath.Join(absRoot, "environments")
	usedEnv := map[string]bool{}
	for _, env := range ws.Environments {
		slug := allocSlug(toSlug(env.Name, "environment"), usedEnv)
		cleanEnv := Environment{ID: env.ID, Name: env.Name, Variables: make([]EnvironmentVariable, len(env.Variables))}
		for i, v := range env.Variables {
			cleanEnv.Variables[i] = EnvironmentVariable{
				ID:      v.ID,
				Key:     v.Key,
				Value:   func() string { if v.Secret { return "" }; return v.Value }(),
				Enabled: v.Enabled,
				Secret:  v.Secret,
			}
		}
		ep := filepath.Join(envRoot, slug+".yaml")
		es, err := marshalYaml(cleanEnv)
		if err != nil {
			return err
		}
		if err := writeTextIfChanged(ep, es); err != nil {
			return err
		}
		written[strings.ToLower(ep)] = true
	}

	// Sequences
	seqRoot := filepath.Join(absRoot, "sequences")
	usedSeq := map[string]bool{}
	for _, seq := range ws.Sequences {
		slug := allocSlug(toSlug(seq.Name, "sequence"), usedSeq)
		sp := filepath.Join(seqRoot, slug+".yaml")
		ss, err := marshalYaml(seq)
		if err != nil {
			return err
		}
		if err := writeTextIfChanged(sp, ss); err != nil {
			return err
		}
		written[strings.ToLower(sp)] = true
	}

	// Prune stale YAML files in collections/, environments/, sequences/
	for _, sub := range []string{colRoot, envRoot, seqRoot} {
		pruneStaleYaml(sub, written)
	}
	return nil
}

func pruneStaleYaml(dir string, written map[string]bool) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	for _, e := range entries {
		full := filepath.Join(dir, e.Name())
		if e.IsDir() {
			pruneStaleYaml(full, written)
			if rem, err := os.ReadDir(full); err == nil && len(rem) == 0 {
				_ = os.Remove(full)
			}
		} else if isYamlFile(e.Name()) {
			abs, _ := filepath.Abs(full)
			if !written[strings.ToLower(abs)] {
				_ = os.Remove(full)
			}
		}
	}
}

func readFolderTree(dir string) (*CollectionFolder, error) {
	metaRaw, err := os.ReadFile(filepath.Join(dir, "folder.yaml"))
	if err != nil {
		return nil, nil
	}
	var meta storedFolderMeta
	if err := yaml.Unmarshal(metaRaw, &meta); err != nil || meta.ID == "" {
		return nil, nil
	}
	entries, _ := os.ReadDir(dir)
	folders := []CollectionFolder{}
	requests := []RequestDefinition{}
	for _, e := range entries {
		full := filepath.Join(dir, e.Name())
		if e.IsDir() {
			if sub, _ := readFolderTree(full); sub != nil {
				folders = append(folders, *sub)
			}
		} else if isYamlFile(e.Name()) && !strings.EqualFold(e.Name(), "folder.yaml") {
			if raw, err := os.ReadFile(full); err == nil {
				var r RequestDefinition
				if yaml.Unmarshal(raw, &r) == nil && r.ID != "" {
					normalizeRequest(&r)
					requests = append(requests, r)
				}
			}
		}
	}
	return &CollectionFolder{
		ID:       meta.ID,
		Name:     meta.Name,
		Auth:     meta.Auth,
		Headers:  meta.Headers,
		Folders:  sortByIDOrder(folders, func(f CollectionFolder) string { return f.ID }, func(f CollectionFolder) string { return f.Name }, meta.FoldersOrder),
		Requests: sortByIDOrder(requests, func(r RequestDefinition) string { return r.ID }, func(r RequestDefinition) string { return r.Name }, meta.RequestsOrder),
	}, nil
}

func readFolderWorkspace(root string) (WorkspaceData, error) {
	absRoot, _ := filepath.Abs(root)
	mRaw, err := os.ReadFile(filepath.Join(absRoot, folderManifestName))
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return defaultWorkspace(), nil
		}
		return defaultWorkspace(), err
	}
	var manifest folderManifest
	if err := yaml.Unmarshal(mRaw, &manifest); err != nil || manifest.Format != "perseid-folder" {
		return defaultWorkspace(), fmt.Errorf("invalid Perseid folder workspace manifest in %s", absRoot)
	}

	cols := []Collection{}
	if entries, err := os.ReadDir(filepath.Join(absRoot, "collections")); err == nil {
		for _, e := range entries {
			if !e.IsDir() {
				continue
			}
			colDir := filepath.Join(absRoot, "collections", e.Name())
			metaRaw, err := os.ReadFile(filepath.Join(colDir, "collection.yaml"))
			if err != nil {
				continue
			}
			var meta storedCollectionMeta
			if yaml.Unmarshal(metaRaw, &meta) != nil || meta.ID == "" {
				continue
			}
			subEntries, _ := os.ReadDir(colDir)
			folders := []CollectionFolder{}
			reqs := []RequestDefinition{}
			for _, se := range subEntries {
				full := filepath.Join(colDir, se.Name())
				if se.IsDir() {
					if sub, _ := readFolderTree(full); sub != nil {
						folders = append(folders, *sub)
					}
				} else if isYamlFile(se.Name()) && !strings.EqualFold(se.Name(), "collection.yaml") {
					if raw, err := os.ReadFile(full); err == nil {
						var r RequestDefinition
						if yaml.Unmarshal(raw, &r) == nil && r.ID != "" {
							normalizeRequest(&r)
							reqs = append(reqs, r)
						}
					}
				}
			}
			cols = append(cols, Collection{
				ID:          meta.ID,
				Name:        meta.Name,
				Description: meta.Description,
				Auth:        meta.Auth,
				Headers:     meta.Headers,
				Folders:     sortByIDOrder(folders, func(f CollectionFolder) string { return f.ID }, func(f CollectionFolder) string { return f.Name }, meta.FoldersOrder),
				Requests:    sortByIDOrder(reqs, func(r RequestDefinition) string { return r.ID }, func(r RequestDefinition) string { return r.Name }, meta.RequestsOrder),
			})
		}
	}

	envs := []Environment{}
	if entries, err := os.ReadDir(filepath.Join(absRoot, "environments")); err == nil {
		for _, e := range entries {
			if e.IsDir() || !isYamlFile(e.Name()) {
				continue
			}
			if raw, err := os.ReadFile(filepath.Join(absRoot, "environments", e.Name())); err == nil {
				var env Environment
				if yaml.Unmarshal(raw, &env) == nil && env.ID != "" {
					envs = append(envs, env)
				}
			}
		}
	}

	seqs := []SequenceDefinition{}
	if entries, err := os.ReadDir(filepath.Join(absRoot, "sequences")); err == nil {
		for _, e := range entries {
			if e.IsDir() || !isYamlFile(e.Name()) {
				continue
			}
			if raw, err := os.ReadFile(filepath.Join(absRoot, "sequences", e.Name())); err == nil {
				var seq SequenceDefinition
				if yaml.Unmarshal(raw, &seq) == nil && seq.ID != "" {
					seqs = append(seqs, seq)
				}
			}
		}
	}

	ws := WorkspaceData{
		Settings:     manifest.Settings,
		Collections:  sortByIDOrder(cols, func(c Collection) string { return c.ID }, func(c Collection) string { return c.Name }, manifest.CollectionsOrder),
		Environments: sortByIDOrder(envs, func(e Environment) string { return e.ID }, func(e Environment) string { return e.Name }, manifest.EnvironmentsOrder),
		Sequences:    sortByIDOrder(seqs, func(s SequenceDefinition) string { return s.ID }, func(s SequenceDefinition) string { return s.Name }, manifest.SequencesOrder),
	}
	normalizeWorkspaceSlices(&ws)
	return ws, nil
}
