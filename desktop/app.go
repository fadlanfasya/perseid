package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	goruntime "runtime"
	"strings"
	"sync"
	"time"

	"github.com/wailsapp/wails/v2/pkg/runtime"
)

const appVersion = "0.2.0"

type App struct {
	ctx        context.Context
	store      *WorkspaceManager
	vault      *VaultManager
	cookieJar  *CookieJar
	realtime   *RealtimeManager
	mockServer *MockServerManager
	grpcClient *GrpcClientManager

	mu      sync.Mutex
	cancels map[string]context.CancelFunc
	prompts map[string]chan SequencePromptResponse
}

func NewApp() *App {
	cfgDir, err := os.UserConfigDir()
	if err != nil {
		cfgDir = os.TempDir()
	}
	// Shares the exact same %APPDATA%\perseid directory as Electron & perseid-cli!
	userDataDir := filepath.Join(cfgDir, "perseid")
	return &App{
		store:      NewWorkspaceManager(userDataDir),
		vault:      NewVaultManager(userDataDir),
		cookieJar:  NewCookieJar(),
		realtime:   NewRealtimeManager(),
		mockServer: NewMockServerManager(),
		grpcClient: NewGrpcClientManager(),
		cancels:    map[string]context.CancelFunc{},
		prompts:    map[string]chan SequencePromptResponse{},
	}
}

func (a *App) startup(ctx context.Context) {
	a.ctx = ctx
}

func (a *App) shutdown(ctx context.Context) {
	a.realtime.CloseAll()
	_ = a.mockServer.Stop()
	a.mu.Lock()
	for _, cancel := range a.cancels {
		cancel()
	}
	a.cancels = map[string]context.CancelFunc{}
	a.mu.Unlock()
}

func mustJSON(v any) string {
	b, err := json.Marshal(v)
	if err != nil {
		return "{}"
	}
	return string(b)
}

func (a *App) GetAppInfo() string {
	plat := goruntime.GOOS
	if plat == "windows" {
		plat = "win32"
	}
	return mustJSON(map[string]any{
		"name":     "Perseid",
		"version":  appVersion,
		"platform": plat,
	})
}

func (a *App) GetWorkspace() (string, error) {
	ws, err := a.store.LoadPublic()
	if err != nil {
		return "", err
	}
	return mustJSON(ws), nil
}

func (a *App) SaveWorkspace(raw string) (string, error) {
	var in SaveWorkspaceInput
	if err := json.Unmarshal([]byte(raw), &in); err != nil {
		return "", err
	}
	saved, err := a.store.Save(in)
	if err != nil {
		return "", err
	}
	return mustJSON(saved), nil
}

func (a *App) ExecuteRequest(raw string) (string, error) {
	var in ExecuteRequestInput
	if err := json.Unmarshal([]byte(raw), &in); err != nil {
		return "", err
	}
	rt, ws, err := a.store.GetRuntimeEnvironment()
	if err != nil {
		return "", err
	}

	effReq := ResolveEffectiveRequest(in.Request, ws.Collections)
	startedAt := time.Now().UTC().Format(time.RFC3339)

	runCtx, cancel := context.WithCancel(context.Background())
	a.mu.Lock()
	a.cancels[in.RunID] = cancel
	a.mu.Unlock()
	defer func() {
		cancel()
		a.mu.Lock()
		delete(a.cancels, in.RunID)
		a.mu.Unlock()
	}()

	var scriptSummary *ScriptExecutionSummary
	workspaceUpdated := false
	updatedEnvName := ""

	// Pre-request script
	if effReq.Scripts != nil && strings.TrimSpace(effReq.Scripts.PreRequest) != "" {
		preOut := RunRequestScript("preRequest", effReq.Scripts.PreRequest, effReq, nil, rt.Variables, rt.SecretKeys, rt.SecretValues)
		if scriptSummary == nil {
			scriptSummary = &ScriptExecutionSummary{}
		}
		preRes := preOut.Result
		rt.SecretValues = preOut.SecretValues
		if len(preOut.Mutations) > 0 {
			if ch, envName, mErr := a.store.ApplyEnvironmentMutations(preOut.Mutations); mErr != nil {
				preRes.Error = mErr.Error()
			} else if ch {
				workspaceUpdated = true
				updatedEnvName = envName
				if refreshedRT, _, rErr := a.store.GetRuntimeEnvironment(); rErr == nil {
					refreshedRT.SecretValues = append(refreshedRT.SecretValues, preOut.SecretValues...)
					rt = refreshedRT
				}
			}
		}
		for _, m := range preOut.Mutations {
			if m.Action == "unset" {
				delete(rt.Variables, m.Key)
			} else {
				rt.Variables[m.Key] = m.Value
			}
		}
		scriptSummary.PreRequest = &preRes
	}

	execRes := ExecuteHTTPRequest(runCtx, effReq, rt, a.cookieJar)

	// Post-response script (runs whenever request was not cancelled, matching Electron behavior)
	if effReq.Scripts != nil && strings.TrimSpace(effReq.Scripts.PostResponse) != "" && !execRes.Cancelled {
		postOut := RunRequestScript("postResponse", effReq.Scripts.PostResponse, effReq, &execRes.Response, rt.Variables, rt.SecretKeys, execRes.RedactionValues)
		if scriptSummary == nil {
			scriptSummary = &ScriptExecutionSummary{}
		}
		postRes := postOut.Result
		execRes.RedactionValues = postOut.SecretValues
		if len(postOut.Mutations) > 0 {
			if ch, envName, mErr := a.store.ApplyEnvironmentMutations(postOut.Mutations); mErr != nil {
				postRes.Error = mErr.Error()
			} else if ch {
				workspaceUpdated = true
				updatedEnvName = envName
			}
		}
		scriptSummary.PostResponse = &postRes
	}

	var histErr string
	if !execRes.Cancelled {
		respCopy := execRes.Response
		if err := a.store.AppendHistory(HistoryEntry{
			ID:        in.RunID,
			Request:   effReq,
			Response:  &respCopy,
			StartedAt: startedAt,
		}, execRes.RedactionValues, rt.HistoryLimit); err != nil {
			histErr = err.Error()
		}
	}

	return mustJSON(ExecuteRequestResult{
		RunID:                  in.RunID,
		StartedAt:              startedAt,
		Response:               execRes.Response,
		Cancelled:              execRes.Cancelled,
		HistoryError:           histErr,
		ScriptResult:           scriptSummary,
		WorkspaceUpdated:       workspaceUpdated,
		UpdatedEnvironmentName: updatedEnvName,
	}), nil
}

func (a *App) CancelRequest(runID string) bool {
	a.mu.Lock()
	cancel, ok := a.cancels[runID]
	ch, hasPrompt := a.prompts[runID]
	if hasPrompt {
		delete(a.prompts, runID)
	}
	a.mu.Unlock()
	if hasPrompt {
		select {
		case ch <- SequencePromptResponse{RunID: runID, Cancelled: true}:
		default:
		}
	}
	if ok {
		cancel()
	}
	return ok
}

func (a *App) GetHistory() (string, error) {
	items, err := a.store.LoadHistory()
	if err != nil {
		return "", err
	}
	return mustJSON(items), nil
}

func (a *App) ClearHistory() error {
	return a.store.ClearHistory()
}

func (a *App) GetCookies() string {
	return mustJSON(a.cookieJar.List())
}

func (a *App) ClearCookies() {
	a.cookieJar.Clear()
}

func (a *App) FetchOAuth2Token(raw string) (string, error) {
	var in FetchOAuth2TokenInput
	if err := json.Unmarshal([]byte(raw), &in); err != nil {
		return "", err
	}
	rt, _, err := a.store.GetRuntimeEnvironment()
	if err != nil {
		return "", err
	}
	res := FetchOAuth2TokenInteractive(context.Background(), in.Auth, rt, func(targetURL string) {
		if a.ctx != nil {
			runtime.BrowserOpenURL(a.ctx, targetURL)
		}
	})
	return mustJSON(res), nil
}

func (a *App) ClearOAuth2Tokens() {
	ClearOAuth2TokenCache()
}

func (a *App) RunSequenceLoadTest(raw string) (string, error) {
	var in SequenceLoadTestInput
	if err := json.Unmarshal([]byte(raw), &in); err != nil {
		return "", err
	}
	rt, ws, err := a.store.GetRuntimeEnvironment()
	if err != nil {
		return "", err
	}
	var target *SequenceDefinition
	for i := range ws.Sequences {
		if ws.Sequences[i].ID == in.SequenceID {
			s := ws.Sequences[i]
			target = &s
			break
		}
	}
	if target == nil {
		return "", fmt.Errorf("sequence %q not found", in.SequenceID)
	}

	runCtx, cancel := context.WithCancel(context.Background())
	a.mu.Lock()
	a.cancels[in.RunID] = cancel
	a.mu.Unlock()
	defer func() {
		cancel()
		a.mu.Lock()
		delete(a.cancels, in.RunID)
		a.mu.Unlock()
	}()

	res := ExecuteSequenceLoadTest(runCtx, in, *target, ws.Collections, rt, func(ev SequenceLoadProgressEvent) {
		if a.ctx != nil {
			runtime.EventsEmit(a.ctx, "sequence:load-progress", mustJSON(ev))
		}
	})
	return mustJSON(res), nil
}

func (a *App) StartMockServer(raw string) (string, error) {
	var in StartMockServerInput
	if err := json.Unmarshal([]byte(raw), &in); err != nil {
		return "", err
	}
	_, ws, err := a.store.GetRuntimeEnvironment()
	if err != nil {
		return "", err
	}
	var target *Collection
	for i := range ws.Collections {
		if ws.Collections[i].ID == in.CollectionID {
			c := ws.Collections[i]
			target = &c
			break
		}
	}
	if target == nil {
		return mustJSON(MockServerStatus{Running: false, Routes: []MockRouteSummary{}, RecentLogs: []MockRequestLog{}, Error: "Selected collection was not found."}), nil
	}
	st, startErr := a.mockServer.Start(*target, in, func(entry MockRequestLog) {
		if a.ctx != nil {
			runtime.EventsEmit(a.ctx, "mock:log", mustJSON(entry))
		}
	})
	if startErr != nil {
		st.Error = startErr.Error()
	}
	return mustJSON(st), nil
}

func (a *App) StopMockServer() (string, error) {
	_ = a.mockServer.Stop()
	return mustJSON(a.mockServer.Status()), nil
}

func (a *App) GetMockServerStatus() (string, error) {
	return mustJSON(a.mockServer.Status()), nil
}

func (a *App) GrpcLoadProto(raw string) (string, error) {
	var in GrpcLoadProtoInput
	if err := json.Unmarshal([]byte(raw), &in); err != nil {
		return "", err
	}
	return mustJSON(a.grpcClient.LoadProto(in)), nil
}

func (a *App) GrpcReflect(raw string) (string, error) {
	var in GrpcReflectInput
	if err := json.Unmarshal([]byte(raw), &in); err != nil {
		return "", err
	}
	rt, _, err := a.store.GetRuntimeEnvironment()
	if err != nil {
		return "", err
	}
	return mustJSON(a.grpcClient.Reflect(context.Background(), in, rt)), nil
}

func (a *App) GrpcInvoke(raw string) (string, error) {
	var in GrpcInvokeInput
	if err := json.Unmarshal([]byte(raw), &in); err != nil {
		return "", err
	}
	rt, _, err := a.store.GetRuntimeEnvironment()
	if err != nil {
		return "", err
	}
	return mustJSON(a.grpcClient.Invoke(context.Background(), in, rt)), nil
}

func (a *App) CheckForUpdates() (string, error) {
	rt, _, err := a.store.GetRuntimeEnvironment()
	if err != nil {
		rt = RuntimeEnvironment{Variables: map[string]string{}}
	}
	return mustJSON(CheckGitHubLatestRelease(context.Background(), githubLatestReleaseAPI, appVersion, rt)), nil
}

func (a *App) OpenExternalURL(targetURL string) bool {
	trimmed := strings.TrimSpace(targetURL)
	lower := strings.ToLower(trimmed)
	if !strings.HasPrefix(lower, "https://") && !strings.HasPrefix(lower, "http://") {
		return false
	}
	if a.ctx != nil {
		runtime.BrowserOpenURL(a.ctx, trimmed)
		return true
	}
	return false
}

func (a *App) ExecuteSequence(raw string) (string, error) {
	var in ExecuteSequenceInput
	if err := json.Unmarshal([]byte(raw), &in); err != nil {
		return "", err
	}
	rt, ws, err := a.store.GetRuntimeEnvironment()
	if err != nil {
		return "", err
	}

	var target *SequenceDefinition
	for i := range ws.Sequences {
		if ws.Sequences[i].ID == in.SequenceID {
			s := ws.Sequences[i]
			target = &s
			break
		}
	}
	if target == nil {
		return "", fmt.Errorf("sequence %q not found", in.SequenceID)
	}

	dataRows := in.DataRows
	if len(dataRows) == 0 && strings.TrimSpace(in.DataFilePath) != "" {
		parsed, _, _, loadErr := loadSequenceDataFile(strings.TrimSpace(in.DataFilePath))
		if loadErr != nil {
			return "", fmt.Errorf("failed to load data file: %w", loadErr)
		}
		dataRows = parsed.Rows
	}

	runCtx, cancel := context.WithCancel(context.Background())
	a.mu.Lock()
	a.cancels[in.RunID] = cancel
	a.mu.Unlock()
	defer func() {
		cancel()
		a.mu.Lock()
		delete(a.cancels, in.RunID)
		delete(a.prompts, in.RunID)
		a.mu.Unlock()
	}()

	isLargeBatch := len(dataRows) > 25
	var lastProgressEmit time.Time
	historyLimit := rt.HistoryLimit
	if historyLimit <= 0 {
		historyLimit = 100
	}
	var batchedHistory []HistoryEntry

	report, secrets := ExecuteSequenceRun(runCtx, in.RunID, *target, ws.Collections, rt, a.cookieJar, dataRows, SequenceCallbacks{
		StartStepIndex: in.StartStepIndex,
		EndStepIndex:   in.EndStepIndex,
		SeedVariables:  in.SeedVariables,
		OnProgress: func(ev SequenceStepProgressEvent) {
			if a.ctx == nil {
				return
			}
			if isLargeBatch && ev.Phase != "prompting" && ev.Phase != "waiting" && ev.Phase != "failed" && ev.Phase != "cancelled" {
				now := time.Now()
				isFinalIter := ev.IterationIndex != nil && ev.TotalIterations > 0 && *ev.IterationIndex >= ev.TotalIterations-1
				if !isFinalIter && now.Sub(lastProgressEmit) < 80*time.Millisecond {
					return
				}
				lastProgressEmit = now
			}
			runtime.EventsEmit(a.ctx, "sequence:progress", mustJSON(ev))
		},
		OnPrompt: func(req SequencePromptRequest) (*SequencePromptResponse, error) {
			if a.ctx == nil {
				return &SequencePromptResponse{RunID: req.RunID, StepID: req.StepID, Cancelled: true}, nil
			}
			ch := make(chan SequencePromptResponse, 1)
			a.mu.Lock()
			a.prompts[req.RunID] = ch
			a.mu.Unlock()
			runtime.EventsEmit(a.ctx, "sequence:prompt", mustJSON(req))
			select {
			case <-runCtx.Done():
				return &SequencePromptResponse{RunID: req.RunID, StepID: req.StepID, Cancelled: true}, nil
			case resp := <-ch:
				return &resp, nil
			}
		},
		OnHistory: func(entry HistoryEntry, sec []string) {
			if isLargeBatch {
				batchedHistory = append(batchedHistory, entry)
				if len(batchedHistory) > historyLimit*2 {
					batchedHistory = batchedHistory[len(batchedHistory)-historyLimit:]
				}
				return
			}
			_ = a.store.AppendHistory(entry, sec, rt.HistoryLimit)
		},
	})

	if isLargeBatch && len(batchedHistory) > 0 {
		_ = a.store.AppendHistoryBatch(batchedHistory, secrets, historyLimit)
	}
	_ = a.store.AppendRunReport(report, secrets, ws.Settings.ReportRetention)
	return mustJSON(report), nil
}

func (a *App) SubmitSequencePrompt(raw string) bool {
	var resp SequencePromptResponse
	if err := json.Unmarshal([]byte(raw), &resp); err != nil {
		return false
	}
	a.mu.Lock()
	ch, ok := a.prompts[resp.RunID]
	if ok {
		delete(a.prompts, resp.RunID)
	}
	a.mu.Unlock()
	if !ok {
		return false
	}
	select {
	case ch <- resp:
		return true
	default:
		return false
	}
}

func (a *App) RealtimeConnect(raw string) bool {
	var in RealtimeConnectInput
	if err := json.Unmarshal([]byte(raw), &in); err != nil {
		return false
	}
	a.realtime.Connect(in, func(ev RealtimeStreamEvent) {
		if a.ctx != nil {
			runtime.EventsEmit(a.ctx, "realtime:event", mustJSON(ev))
		}
	})
	return true
}

func (a *App) RealtimeSend(raw string) (bool, error) {
	var in RealtimeSendInput
	if err := json.Unmarshal([]byte(raw), &in); err != nil {
		return false, err
	}
	if err := a.realtime.Send(in); err != nil {
		return false, err
	}
	return true, nil
}

func (a *App) RealtimeDisconnect(sessionID string) bool {
	return a.realtime.Disconnect(sessionID)
}

func (a *App) GetRunReports() (string, error) {
	items, err := a.store.LoadRunReports()
	if err != nil {
		return "", err
	}
	return mustJSON(items), nil
}

func (a *App) ClearRunReports() error {
	return a.store.ClearRunReports()
}

func (a *App) GetWorkspaceStorage() string {
	return mustJSON(a.store.GetStorageInfo())
}

func (a *App) PickWorkspaceFolder() string {
	if a.ctx == nil {
		return mustJSON(PickWorkspaceFolderResult{Cancelled: true})
	}
	selected, err := runtime.OpenDirectoryDialog(a.ctx, runtime.OpenDialogOptions{
		Title: "Select Git-native Perseid workspace folder",
	})
	if err != nil || selected == "" {
		return mustJSON(PickWorkspaceFolderResult{Cancelled: true})
	}
	insp := inspectGitFolder(selected)
	return mustJSON(PickWorkspaceFolderResult{
		Cancelled:   false,
		FolderPath:  insp.FolderPath,
		HasManifest: insp.HasManifest,
		IsEmpty:     insp.IsEmpty,
		IsGitRepo:   insp.IsGitRepo,
		GitBranch:   insp.Branch,
	})
}

func (a *App) SwitchWorkspaceStorage(raw string) (string, error) {
	var in SwitchWorkspaceStorageInput
	if err := json.Unmarshal([]byte(raw), &in); err != nil {
		return "", err
	}
	res, err := a.store.SwitchStorage(in)
	if err != nil {
		return "", err
	}
	return mustJSON(res), nil
}

func (a *App) ReloadWorkspaceStorage() (string, error) {
	ws, err := a.store.LoadPublic()
	if err != nil {
		return "", err
	}
	return mustJSON(WorkspaceReloadResult{
		Storage:   a.store.GetStorageInfo(),
		Workspace: ws,
	}), nil
}

func (a *App) GetGitSyncStatus(raw string) string {
	var in struct {
		Fetch bool `json:"fetch"`
	}
	_ = json.Unmarshal([]byte(raw), &in)
	return mustJSON(a.store.GetGitSyncStatus(in.Fetch))
}

func (a *App) GitPull() string {
	return mustJSON(a.store.GitPull())
}

func (a *App) GitCommit(raw string) string {
	var in GitCommitInput
	if err := json.Unmarshal([]byte(raw), &in); err != nil {
		return mustJSON(GitActionResult{
			OK:     false,
			Error:  "Invalid Git commit payload.",
			Status: a.store.GetGitSyncStatus(false),
		})
	}
	return mustJSON(a.store.GitCommit(in))
}

func (a *App) GitPush() string {
	return mustJSON(a.store.GitPush())
}

func (a *App) OpenGitTerminal() string {
	return mustJSON(a.store.OpenGitTerminal())
}

func (a *App) PickFile(raw string) string {
	var in PickFileInput
	_ = json.Unmarshal([]byte(raw), &in)
	if a.ctx == nil {
		return mustJSON(PickedFileResult{Cancelled: true})
	}
	title := in.Title
	if title == "" {
		title = "Select file"
	}
	selected, err := runtime.OpenFileDialog(a.ctx, runtime.OpenDialogOptions{Title: title})
	if err != nil || selected == "" {
		return mustJSON(PickedFileResult{Cancelled: true})
	}
	info, err := os.Stat(selected)
	if err != nil {
		return mustJSON(PickedFileResult{Cancelled: false, FilePath: selected, Error: err.Error()})
	}
	res := PickedFileResult{
		Cancelled: false,
		FilePath:  selected,
		FileName:  filepath.Base(selected),
		MimeType:  detectMimeType(selected),
		SizeBytes: info.Size(),
	}
	if in.IncludePreview {
		fmtMode := in.Base64Format
		if fmtMode != "dataUrl" {
			fmtMode = "base64"
		}
		if enc, err := readFileEncoded(selected, fmtMode); err == nil {
			res.Base64Preview = formatBase64Preview(enc.Value, 96)
			res.Base64Length = len(enc.Value)
		}
	}
	return mustJSON(res)
}

func (a *App) EncodeFile(raw string) string {
	var in EncodeFileInput
	if err := json.Unmarshal([]byte(raw), &in); err != nil || strings.TrimSpace(in.FilePath) == "" {
		return mustJSON(EncodeFileResult{OK: false, Error: "File path is required."})
	}
	mode := in.Format
	if mode != "dataUrl" {
		mode = "base64"
	}
	enc, err := readFileEncoded(strings.TrimSpace(in.FilePath), mode)
	if err != nil {
		return mustJSON(EncodeFileResult{OK: false, Error: err.Error()})
	}
	res := EncodeFileResult{
		OK:        true,
		FileName:  enc.FileName,
		MimeType:  enc.MimeType,
		SizeBytes: enc.SizeBytes,
		Preview:   formatBase64Preview(enc.Value, 96),
		Length:    len(enc.Value),
	}
	if !in.PreviewOnly {
		res.Value = enc.Value
	}
	return mustJSON(res)
}

func (a *App) PickDataFile() string {
	if a.ctx == nil {
		return mustJSON(PickedDataFileResult{Cancelled: true})
	}
	selected, err := runtime.OpenFileDialog(a.ctx, runtime.OpenDialogOptions{
		Title: "Select CSV or JSON data file",
		Filters: []runtime.FileFilter{
			{DisplayName: "CSV & JSON Files (*.csv;*.json)", Pattern: "*.csv;*.json"},
			{DisplayName: "CSV Files (*.csv)", Pattern: "*.csv"},
			{DisplayName: "JSON Files (*.json)", Pattern: "*.json"},
			{DisplayName: "All Files (*.*)", Pattern: "*.*"},
		},
	})
	if err != nil || selected == "" {
		return mustJSON(PickedDataFileResult{Cancelled: true})
	}
	parsed, raw, sizeBytes, loadErr := loadSequenceDataFile(selected)
	if loadErr != nil {
		return mustJSON(PickedDataFileResult{
			Cancelled: false,
			FilePath:  selected,
			FileName:  filepath.Base(selected),
			SizeBytes: sizeBytes,
			Error:     loadErr.Error(),
		})
	}
	res := PickedDataFileResult{
		Cancelled: false,
		FilePath:  selected,
		FileName:  filepath.Base(selected),
		SizeBytes: sizeBytes,
		Format:    parsed.Format,
		Columns:   parsed.Columns,
		RowCount:  len(parsed.Rows),
		Preview:   buildTextPreview(raw, 6, 4096),
	}
	if sizeBytes <= maxInlineDataFileBytes {
		res.InlineText = string(raw)
	}
	return mustJSON(res)
}

func (a *App) PickTextFile(raw string) string {
	var in PickTextFileInput
	_ = json.Unmarshal([]byte(raw), &in)
	if a.ctx == nil {
		return mustJSON(PickedTextFileResult{Cancelled: true})
	}
	title := in.Title
	if title == "" {
		title = "Select file"
	}
	var filters []runtime.FileFilter
	if strings.TrimSpace(in.FilterGlob) != "" {
		label := in.FilterLabel
		if label == "" {
			label = "Supported Files"
		}
		filters = append(filters, runtime.FileFilter{DisplayName: label, Pattern: in.FilterGlob})
	}
	filters = append(filters, runtime.FileFilter{DisplayName: "All Files (*.*)", Pattern: "*.*"})

	selected, err := runtime.OpenFileDialog(a.ctx, runtime.OpenDialogOptions{
		Title:   title,
		Filters: filters,
	})
	if err != nil || selected == "" {
		return mustJSON(PickedTextFileResult{Cancelled: true})
	}
	info, err := os.Stat(selected)
	if err != nil {
		return mustJSON(PickedTextFileResult{
			Cancelled: false,
			FilePath:  selected,
			FileName:  filepath.Base(selected),
			Error:     err.Error(),
		})
	}
	maxBytes := in.MaxBytes
	if maxBytes <= 0 {
		maxBytes = 10 * 1024 * 1024
	}
	if info.Size() > maxBytes {
		return mustJSON(PickedTextFileResult{
			Cancelled: false,
			FilePath:  selected,
			FileName:  filepath.Base(selected),
			SizeBytes: info.Size(),
			Error:     fmt.Sprintf("File exceeds the %d MB limit.", maxBytes/(1024*1024)),
		})
	}
	data, err := os.ReadFile(selected)
	if err != nil {
		return mustJSON(PickedTextFileResult{
			Cancelled: false,
			FilePath:  selected,
			FileName:  filepath.Base(selected),
			SizeBytes: info.Size(),
			Error:     err.Error(),
		})
	}
	return mustJSON(PickedTextFileResult{
		Cancelled: false,
		FilePath:  selected,
		FileName:  filepath.Base(selected),
		SizeBytes: info.Size(),
		Content:   string(data),
	})
}

func (a *App) resolveCliCommand() (string, []string, bool) {
	// Prefer installed perseid-cli / perseid on PATH, else local out/cli/index.cjs, else npx perseid-cli
	if p, err := exec.LookPath("perseid"); err == nil && p != "" {
		return p, []string{"mcp"}, true
	}
	if exe, err := os.Executable(); err == nil {
		localCli := filepath.Join(filepath.Dir(exe), "cli", "index.cjs")
		if _, err := os.Stat(localCli); err == nil {
			return "node", []string{localCli, "mcp"}, true
		}
	}
	if _, err := exec.LookPath("npx"); err == nil {
		return "npx", []string{"-y", "perseid-cli", "mcp"}, true
	}
	return "npx", []string{"-y", "perseid-cli", "mcp"}, false
}

func (a *App) GetMcpInfo() string {
	storage := a.store.GetStorageInfo()
	cmdName, cmdArgs, exists := a.resolveCliCommand()
	cliPath := strings.Join(append([]string{cmdName}, cmdArgs...), " ")
	if cmdName == "node" && len(cmdArgs) > 0 {
		cliPath = cmdArgs[0]
	}

	tools := []McpToolSummary{
		{Name: "get_workspace_summary", Title: "Workspace summary", Description: "Overview of collections, environments, and sequences", Category: "inspect", ReadOnly: true},
		{Name: "list_requests", Title: "List requests", Description: "List saved requests across collections", Category: "inspect", ReadOnly: true},
		{Name: "get_request", Title: "Get request", Description: "Inspect a single saved request definition", Category: "inspect", ReadOnly: true},
		{Name: "list_environments", Title: "List environments", Description: "List environments and non-secret variables", Category: "inspect", ReadOnly: true},
		{Name: "list_sequences", Title: "List sequences", Description: "List saved multi-step API sequences", Category: "inspect", ReadOnly: true},
		{Name: "get_sequence", Title: "Get sequence", Description: "Inspect a sequence definition and assertions", Category: "inspect", ReadOnly: true},
		{Name: "get_history", Title: "Request history", Description: "Browse recent redacted request history", Category: "inspect", ReadOnly: true},
		{Name: "get_run_reports", Title: "Run reports", Description: "Inspect recent sequence test reports", Category: "inspect", ReadOnly: true},
		{Name: "export_request_snippet", Title: "Export code snippet", Description: "Generate cURL, fetch, axios, Python, or Go code", Category: "inspect", ReadOnly: true},
		{Name: "send_saved_request", Title: "Send saved request", Description: "Execute a saved HTTP request", Category: "execute"},
		{Name: "send_http_request", Title: "Send ad-hoc HTTP", Description: "Execute an arbitrary HTTP/HTTPS request", Category: "execute"},
		{Name: "run_sequence", Title: "Run sequence", Description: "Execute an ordered multi-step test sequence", Category: "execute"},
		{Name: "create_collection", Title: "Create collection", Description: "Create a new API collection", Category: "manage"},
		{Name: "delete_collection", Title: "Delete collection", Description: "Delete a collection", Category: "manage", Destructive: true},
		{Name: "save_request", Title: "Save request", Description: "Create or update a saved request", Category: "manage"},
		{Name: "delete_request", Title: "Delete request", Description: "Delete a saved request", Category: "manage", Destructive: true},
		{Name: "upsert_environment", Title: "Upsert environment", Description: "Create or update an environment", Category: "manage"},
		{Name: "set_active_environment", Title: "Set active environment", Description: "Switch the active workspace environment", Category: "manage"},
		{Name: "save_sequence", Title: "Save sequence", Description: "Create or update a test sequence", Category: "manage"},
		{Name: "delete_sequence", Title: "Delete sequence", Description: "Delete a test sequence", Category: "manage", Destructive: true},
		{Name: "import_collection", Title: "Import collection", Description: "Import Postman, OpenAPI 3.x, or cURL", Category: "manage"},
	}
	resources := []McpResourceSummary{
		{URI: "perseid://workspace", Name: "Workspace", Description: "Full sanitized workspace metadata"},
		{URI: "perseid://collections", Name: "Collections", Description: "Collections and folders"},
		{URI: "perseid://environments", Name: "Environments", Description: "Environments with secrets redacted"},
		{URI: "perseid://sequences", Name: "Sequences", Description: "Saved test sequences"},
		{URI: "perseid://history", Name: "History", Description: "Redacted local request history"},
		{URI: "perseid://reports", Name: "Reports", Description: "Redacted sequence run reports"},
	}

	return mustJSON(McpServerInfoSnapshot{
		CliScriptPath:   cliPath,
		CliScriptExists: exists,
		WorkspacePath:   storage.Path,
		NodeCommand:     cmdName,
		ProtocolVersion: "2025-03-26",
		Tools:           tools,
		Resources:       resources,
	})
}

func (a *App) TestMcpServer() string {
	start := time.Now()
	storage := a.store.GetStorageInfo()
	cmdName, baseArgs, exists := a.resolveCliCommand()
	if !exists {
		return mustJSON(McpServerTestResult{
			OK:         false,
			DurationMs: time.Since(start).Milliseconds(),
			Error:      "Install perseid-cli (npm i -g perseid-cli) or Node.js to run the MCP stdio server.",
		})
	}
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()

	args := append(append([]string{}, baseArgs...), "--workspace", storage.Path)
	cmd := exec.CommandContext(ctx, cmdName, args...)
	hideCmdWindow(cmd)
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return mustJSON(McpServerTestResult{OK: false, DurationMs: time.Since(start).Milliseconds(), Error: err.Error()})
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return mustJSON(McpServerTestResult{OK: false, DurationMs: time.Since(start).Milliseconds(), Error: err.Error()})
	}
	if err := cmd.Start(); err != nil {
		return mustJSON(McpServerTestResult{OK: false, DurationMs: time.Since(start).Milliseconds(), Error: err.Error()})
	}

	_, _ = fmt.Fprintf(stdin, "%s\n%s\n%s\n%s\n",
		fmt.Sprintf(`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"perseid-desktop","version":%q}}}`, appVersion),
		`{"jsonrpc":"2.0","method":"notifications/initialized"}`,
		`{"jsonrpc":"2.0","id":2,"method":"tools/list"}`,
		`{"jsonrpc":"2.0","id":3,"method":"resources/list"}`,
	)
	_ = stdin.Close()

	res := McpServerTestResult{OK: false}
	scanner := bufio.NewScanner(stdout)
	scanner.Buffer(make([]byte, 0, 64*1024), 2*1024*1024)
	for scanner.Scan() {
		var msg map[string]any
		if json.Unmarshal(scanner.Bytes(), &msg) != nil {
			continue
		}
		idFloat, _ := msg["id"].(float64)
		result, _ := msg["result"].(map[string]any)
		if result == nil {
			continue
		}
		switch int(idFloat) {
		case 1:
			res.OK = true
			res.ProtocolVersion, _ = result["protocolVersion"].(string)
			if si, ok := result["serverInfo"].(map[string]any); ok {
				res.ServerName, _ = si["name"].(string)
				res.ServerVersion, _ = si["version"].(string)
			}
		case 2:
			if tools, ok := result["tools"].([]any); ok {
				res.ToolCount = len(tools)
			}
		case 3:
			if resources, ok := result["resources"].([]any); ok {
				res.ResourceCount = len(resources)
			}
		}
	}
	_ = cmd.Wait()
	res.DurationMs = time.Since(start).Milliseconds()
	if !res.OK && res.Error == "" {
		if errors.Is(ctx.Err(), context.DeadlineExceeded) {
			res.Error = "Timed out waiting for MCP stdio handshake."
		} else {
			res.Error = "MCP server did not return an initialize response."
		}
	}
	return mustJSON(res)
}

func (a *App) GetVaultStatus() string {
	return mustJSON(a.vault.Status(a.store.CountSecrets()))
}

func (a *App) SetupVaultPassphrase(raw string) string {
	var in struct {
		CurrentPassphrase string  `json:"currentPassphrase"`
		NewPassphrase     *string `json:"newPassphrase"`
	}
	_ = json.Unmarshal([]byte(raw), &in)
	return mustJSON(a.vault.SetupPassphrase(in.CurrentPassphrase, in.NewPassphrase, a.store.CountSecrets()))
}

func (a *App) UnlockVault(raw string) string {
	var in struct {
		Passphrase string `json:"passphrase"`
	}
	_ = json.Unmarshal([]byte(raw), &in)
	return mustJSON(a.vault.Unlock(in.Passphrase, a.store.CountSecrets()))
}

func (a *App) LockVault() string {
	return mustJSON(a.vault.Lock(a.store.CountSecrets()))
}

func (a *App) GetVaultSecrets() string {
	unlocked := a.vault.IsUnlocked()
	items, err := a.store.ListVaultSecrets(unlocked)
	if err != nil {
		return mustJSON(VaultSecretsResult{Unlocked: unlocked, Items: []VaultSecretItem{}})
	}
	return mustJSON(VaultSecretsResult{Unlocked: unlocked, Items: items})
}

func (a *App) RevealSecret(variableID string) string {
	if !a.vault.IsUnlocked() {
		return mustJSON(VaultRevealResult{OK: false, Error: "Unlock the Vault first to view secret values."})
	}
	val, found, err := a.store.DecryptSecretByID(variableID)
	if err != nil {
		return mustJSON(VaultRevealResult{OK: false, Error: "Secret was encrypted in a previous build (Electron). Re-enter and save it once to re-encrypt with Wails DPAPI."})
	}
	if !found {
		return mustJSON(VaultRevealResult{OK: false, Error: "Secret variable not found."})
	}
	return mustJSON(VaultRevealResult{OK: true, Value: val})
}
