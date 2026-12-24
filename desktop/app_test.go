package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestDPAPISecretRoundTripAndRedaction(t *testing.T) {
	secret := "sk_live_perseid_dpapi_test_9812"
	enc, err := EncryptSecret(secret)
	if err != nil {
		t.Fatalf("EncryptSecret failed: %v", err)
	}
	if enc == secret || enc == "" {
		t.Fatalf("expected encrypted ciphertext, got %q", enc)
	}
	dec, err := DecryptSecret(enc)
	if err != nil {
		t.Fatalf("DecryptSecret failed: %v", err)
	}
	if dec != secret {
		t.Fatalf("expected %q, got %q", secret, dec)
	}
	redacted := RedactSecrets("Bearer "+secret+" done", []string{secret})
	if strings.Contains(redacted, secret) || !strings.Contains(redacted, RedactedValue) {
		t.Fatalf("redaction failed: %q", redacted)
	}
}

func TestDynamicVariablesAndInheritance(t *testing.T) {
	vars := map[string]string{"host": "api.example.com"}
	out, err := interpolateVariables("https://{{host}}/items/{{$uuid}}?n={{$randomInt(10,20)}}", vars)
	if err != nil {
		t.Fatalf("interpolateVariables failed: %v", err)
	}
	if !strings.HasPrefix(out, "https://api.example.com/items/") || strings.Contains(out, "{{") {
		t.Fatalf("unexpected interpolated URL: %q", out)
	}

	col := Collection{
		ID:   "c1",
		Name: "API",
		Auth: &AuthConfig{Type: "bearer", TokenSecretID: "sec-1"},
		Headers: []KeyValue{
			{ID: "h1", Key: "X-Org", Value: "perseid", Enabled: true},
		},
		Requests: []RequestDefinition{
			{
				ID:     "r1",
				Name:   "Get",
				Method: "GET",
				URL:    "https://api.example.com/v1",
				Auth:   AuthConfig{Type: "inherit"},
			},
		},
	}
	eff := ResolveEffectiveRequest(col.Requests[0], []Collection{col})
	if eff.Auth.Type != "bearer" || eff.Auth.TokenSecretID != "sec-1" {
		t.Fatalf("auth inheritance failed: %+v", eff.Auth)
	}
	if len(eff.Headers) != 1 || eff.Headers[0].Key != "X-Org" {
		t.Fatalf("header inheritance failed: %+v", eff.Headers)
	}
}

func TestGojaScriptRunnerAndHTTPSequence(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.SetCookie(w, &http.Cookie{Name: "sid", Value: "cookie_ok", Path: "/"})
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Path == "/login" {
			w.WriteHeader(201)
			_ = json.NewEncoder(w).Encode(map[string]any{"userId": "u_42", "token": "super_secret_tok"})
			return
		}
		if r.URL.Path == "/users/u_42" {
			_ = json.NewEncoder(w).Encode(map[string]any{
				"id":     "u_42",
				"cookie": r.Header.Get("Cookie"),
				"auth":   r.Header.Get("Authorization"),
			})
			return
		}
		w.WriteHeader(404)
	}))
	defer srv.Close()

	// Test Goja script runner
	req := RequestDefinition{ID: "r1", Name: "Login", Method: "POST", URL: "{{base}}/login"}
	scriptOut := RunRequestScript("preRequest", `
		pm.environment.set("customHeader", "from-goja");
		pm.environment.setSecret("tempSecret", "s3cr3t");
		console.log("hello", pm.request.name);
	`, req, nil, map[string]string{}, map[string]bool{}, nil)
	if scriptOut.Result.Error != "" {
		t.Fatalf("script error: %s", scriptOut.Result.Error)
	}
	if len(scriptOut.Mutations) != 2 || len(scriptOut.Result.Logs) != 1 {
		t.Fatalf("unexpected script output: %+v", scriptOut)
	}

	// Test full multi-step sequence with cookie jar + secret extraction + assertions
	cols := []Collection{{
		ID:   "c1",
		Name: "Demo",
		Requests: []RequestDefinition{
			{ID: "r1", Name: "Login", Method: "POST", URL: "{{base}}/login", Auth: AuthConfig{Type: "none"}, Body: RequestBody{Type: "none"}, TimeoutMs: 5000},
			{ID: "r2", Name: "Profile", Method: "GET", URL: "{{base}}/users/{{uid}}", Auth: AuthConfig{Type: "none"}, Body: RequestBody{Type: "none"}, TimeoutMs: 5000},
		},
	}}
	seq := SequenceDefinition{
		ID:   "seq1",
		Name: "Auth Flow",
		Steps: []SequenceStep{
			{
				ID:        "s1",
				RequestID: "r1",
				Extractions: []Extraction{
					{ID: "e1", Variable: "uid", Path: "userId", Source: "json"},
					{ID: "e2", Variable: "tok", Path: "token", Source: "json", Secret: true},
				},
				Assertions: []Assertion{
					{ID: "a1", Source: "status", Operator: "equals", Expected: 201},
				},
			},
			{
				ID:        "s2",
				RequestID: "r2",
				Assertions: []Assertion{
					{ID: "a2", Source: "status", Operator: "equals", Expected: 200},
					{ID: "a3", Source: "json", Path: "id", Operator: "equals", Expected: "u_42"},
					{ID: "a4", Source: "json", Path: "cookie", Operator: "contains", Expected: "sid=cookie_ok"},
				},
			},
		},
	}

	rt := RuntimeEnvironment{
		Variables:       map[string]string{"base": srv.URL},
		SecretsByID:     map[string]string{},
		SecretKeys:      map[string]bool{},
		EnableCookieJar: true,
	}
	jar := NewCookieJar()
	report, _ := ExecuteSequenceRun(context.Background(), "run-1", seq, cols, rt, jar, nil, SequenceCallbacks{})
	if report.Status != "passed" || len(report.Steps) != 2 {
		t.Fatalf("sequence failed: %+v", report)
	}
	if !report.Steps[0].Extractions[1].Redacted || report.Steps[0].Extractions[1].Value != RedactedValue {
		t.Fatalf("expected secret extraction redacted, got %+v", report.Steps[0].Extractions[1])
	}
}

func TestLocalAndGitFolderStorageRoundTrip(t *testing.T) {
	userData := t.TempDir()
	gitFolder := t.TempDir()
	wm := NewWorkspaceManager(userData)

	secVal := "my_dpapi_secret"
	envID := "env-1"
	saved, err := wm.Save(SaveWorkspaceInput{
		Settings: WorkspaceSettings{ActiveEnvironmentID: &envID, RequestTimeoutMs: 12000, HistoryLimit: 50, ReportRetention: 20},
		Environments: []Environment{{
			ID:   envID,
			Name: "Local",
			Variables: []EnvironmentVariable{
				{ID: "v1", Key: "host", Value: "localhost", Enabled: true, Secret: false},
				{ID: "v2", Key: "token", Enabled: true, Secret: true},
			},
		}},
		Collections: []Collection{{
			ID:   "col-1",
			Name: "Orders API",
			Requests: []RequestDefinition{{
				ID: "req-1", Name: "Health", Method: "GET", URL: "http://{{host}}/health",
				Auth: AuthConfig{Type: "none"}, Body: RequestBody{Type: "none"}, TimeoutMs: 5000,
			}},
		}},
		Sequences:     []SequenceDefinition{},
		SecretChanges: map[string]*string{"v2": &secVal},
	})
	if err != nil {
		t.Fatalf("Save local failed: %v", err)
	}
	if saved.Environments[0].Variables[1].Value != "" || saved.Environments[0].Variables[1].HasValue == nil || !*saved.Environments[0].Variables[1].HasValue {
		t.Fatalf("secret leaked or missing hasValue: %+v", saved.Environments[0].Variables[1])
	}

	// Switch to Git-native YAML folder exporting current workspace + DPAPI vault
	reloaded, err := wm.SwitchStorage(SwitchWorkspaceStorageInput{
		Mode:          "folder",
		FolderPath:    gitFolder,
		ExportCurrent: true,
	})
	if err != nil {
		t.Fatalf("SwitchStorage folder failed: %v", err)
	}
	if reloaded.Storage.Mode != "folder" || len(reloaded.Workspace.Collections) != 1 {
		t.Fatalf("unexpected folder reload: %+v", reloaded)
	}
	rt, _, err := wm.GetRuntimeEnvironment()
	if err != nil {
		t.Fatalf("GetRuntimeEnvironment in folder mode failed: %v", err)
	}
	if rt.Variables["token"] != secVal {
		t.Fatalf("expected decrypted DPAPI secret in folder mode, got %q", rt.Variables["token"])
	}
}

func TestVaultLockUnlockAndPassphrase(t *testing.T) {
	dir := t.TempDir()
	vm := NewVaultManager(dir)

	// Locked by default on startup
	if vm.IsUnlocked() {
		t.Fatalf("expected vault locked by default")
	}
	// Quick-lock unlock works when no passphrase is set
	res := vm.Unlock("", 2)
	if !res.OK || !vm.IsUnlocked() {
		t.Fatalf("expected quick unlock to succeed: %+v", res)
	}
	// Set passphrase
	pass := "123456"
	setup := vm.SetupPassphrase("", &pass, 2)
	if !setup.OK || !setup.Status.HasPassphrase {
		t.Fatalf("expected passphrase setup ok: %+v", setup)
	}
	// Lock and verify wrong PIN fails, right PIN succeeds
	vm.Lock(2)
	if vm.IsUnlocked() {
		t.Fatalf("expected vault locked after Lock()")
	}
	bad := vm.Unlock("wrong", 2)
	if bad.OK || vm.IsUnlocked() {
		t.Fatalf("expected wrong passphrase rejected")
	}
	good := vm.Unlock("123456", 2)
	if !good.OK || !vm.IsUnlocked() {
		t.Fatalf("expected valid passphrase to unlock: %+v", good)
	}
}

func TestAuthAndBodyWireSerialization(t *testing.T) {
	authRaw, err := json.Marshal(AuthConfig{Type: "apiKey", Key: "X-Api-Key", Placement: "header", ValueSecretID: ""})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(authRaw), `"valueSecretId":""`) {
		t.Fatalf("expected explicit empty valueSecretId in JSON, got %s", string(authRaw))
	}

	bodyRaw, err := json.Marshal(RequestBody{Type: "raw", Format: "json", Content: ""})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(bodyRaw), `"content":""`) {
		t.Fatalf("expected explicit empty content in JSON, got %s", string(bodyRaw))
	}
}

func TestParseAndLoadSequenceDataFiles(t *testing.T) {
	// CSV with UTF-8 BOM, CRLF, and quoted commas
	csvInput := "\xEF\xBB\xBFcaseId,customerName,notes\r\nTC-1,\"Andi, Pratama\",\"First row\"\r\nTC-2,Budi,Second row\r\n"
	parsed, err := parseSequenceDataBytes([]byte(csvInput))
	if err != nil {
		t.Fatalf("parseSequenceDataBytes CSV failed: %v", err)
	}
	if parsed.Format != "csv" || len(parsed.Columns) != 3 || len(parsed.Rows) != 2 {
		t.Fatalf("unexpected CSV result: %+v", parsed)
	}
	if parsed.Rows[0]["customerName"] != "Andi, Pratama" || parsed.Rows[1]["caseId"] != "TC-2" {
		t.Fatalf("unexpected CSV rows: %+v", parsed.Rows)
	}

	// JSON array input
	jsonInput := `[{"email":"a@test.com","quantity":3,"active":true}]`
	parsedJSON, err := parseSequenceDataBytes([]byte(jsonInput))
	if err != nil {
		t.Fatalf("parseSequenceDataBytes JSON failed: %v", err)
	}
	if parsedJSON.Format != "json" || len(parsedJSON.Rows) != 1 || parsedJSON.Rows[0]["quantity"] != "3" || parsedJSON.Rows[0]["active"] != "true" {
		t.Fatalf("unexpected JSON result: %+v", parsedJSON)
	}

	// File-backed loader + preview
	tmpFile := filepath.Join(t.TempDir(), "cases.csv")
	if err := os.WriteFile(tmpFile, []byte(csvInput), 0o600); err != nil {
		t.Fatal(err)
	}
	loaded, raw, size, err := loadSequenceDataFile(tmpFile)
	if err != nil {
		t.Fatalf("loadSequenceDataFile failed: %v", err)
	}
	if loaded.Format != "csv" || len(loaded.Rows) != 2 || size != int64(len(csvInput)) {
		t.Fatalf("unexpected loaded file: rows=%d size=%d", len(loaded.Rows), size)
	}
	preview := buildTextPreview(raw, 2, 1024)
	if !strings.HasPrefix(preview, "caseId,customerName,notes\nTC-1") {
		t.Fatalf("unexpected preview: %q", preview)
	}
}

func TestCancelledSequenceProducesValidReportJSON(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/slow" {
			select {
			case <-r.Context().Done():
				return
			case <-time.After(3 * time.Second):
				w.WriteHeader(200)
			}
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true})
	}))
	defer srv.Close()

	cols := []Collection{{
		ID:   "c1",
		Name: "Cancel Test",
		Requests: []RequestDefinition{
			{ID: "r1", Name: "Fast", Method: "GET", URL: "{{base}}/fast", Auth: AuthConfig{Type: "none"}, Body: RequestBody{Type: "none"}, TimeoutMs: 5000},
			{ID: "r2", Name: "Slow", Method: "GET", URL: "{{base}}/slow", Auth: AuthConfig{Type: "none"}, Body: RequestBody{Type: "none"}, TimeoutMs: 5000},
			{ID: "r3", Name: "After", Method: "GET", URL: "{{base}}/fast", Auth: AuthConfig{Type: "none"}, Body: RequestBody{Type: "none"}, TimeoutMs: 5000},
		},
	}}
	seq := SequenceDefinition{
		ID:   "seq-cancel",
		Name: "Mid-Run Cancel Flow",
		Steps: []SequenceStep{
			{ID: "s1", RequestID: "r1", Extractions: []Extraction{}, Assertions: []Assertion{{ID: "a1", Source: "status", Operator: "equals", Expected: 200}}},
			{ID: "s2", RequestID: "r2", Extractions: []Extraction{}, Assertions: []Assertion{{ID: "a2", Source: "status", Operator: "equals", Expected: 200}}},
			{ID: "s3", RequestID: "r3", Extractions: []Extraction{}, Assertions: []Assertion{}},
		},
	}

	rt := RuntimeEnvironment{
		Variables:   map[string]string{"base": srv.URL},
		SecretsByID: map[string]string{},
		SecretKeys:  map[string]bool{},
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	report, _ := ExecuteSequenceRun(ctx, "run-cancel", seq, cols, rt, NewCookieJar(), nil, SequenceCallbacks{
		OnProgress: func(ev SequenceStepProgressEvent) {
			if ev.StepID == "s2" && ev.Phase == "running" {
				go func() {
					time.Sleep(30 * time.Millisecond)
					cancel()
				}()
			}
		},
	})

	if report.Status != "cancelled" {
		t.Fatalf("expected cancelled status, got %q", report.Status)
	}
	if len(report.Steps) != 3 {
		t.Fatalf("expected 3 step reports, got %d", len(report.Steps))
	}

	encoded, err := json.Marshal(report)
	if err != nil {
		t.Fatalf("failed to marshal cancelled report: %v", err)
	}
	jsonStr := string(encoded)
	if strings.Contains(jsonStr, `"assertions":null`) || strings.Contains(jsonStr, `"extractions":null`) || strings.Contains(jsonStr, `"steps":null`) {
		t.Fatalf("cancelled report JSON must not contain null arrays: %s", jsonStr)
	}

	// Also verify cancelling during step delay records a valid cancelled step report
	seqDelay := SequenceDefinition{
		ID:   "seq-delay-cancel",
		Name: "Delay Cancel Flow",
		Steps: []SequenceStep{
			{ID: "d1", RequestID: "r1", DelayMs: 2000, Extractions: []Extraction{}, Assertions: []Assertion{}},
		},
	}
	ctxDelay, cancelDelay := context.WithCancel(context.Background())
	defer cancelDelay()
	delayReport, _ := ExecuteSequenceRun(ctxDelay, "run-delay-cancel", seqDelay, cols, rt, NewCookieJar(), nil, SequenceCallbacks{
		OnProgress: func(ev SequenceStepProgressEvent) {
			if ev.StepID == "d1" && ev.Phase == "waiting" {
				go func() {
					time.Sleep(25 * time.Millisecond)
					cancelDelay()
				}()
			}
		},
	})
	if delayReport.Status != "cancelled" || len(delayReport.Steps) != 1 || delayReport.Steps[0].Status != "cancelled" {
		t.Fatalf("expected cancelled delay step report, got %+v", delayReport)
	}
	delayJSON, _ := json.Marshal(delayReport)
	if strings.Contains(string(delayJSON), `"assertions":null`) || strings.Contains(string(delayJSON), `"extractions":null`) {
		t.Fatalf("cancelled delay report JSON must not contain null arrays: %s", string(delayJSON))
	}
}

func TestSequenceDisabledAndPartialRange(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]string{"header": r.Header.Get("X-Seed")})
	}))
	defer srv.Close()

	cols := []Collection{
		{
			ID:   "c1",
			Name: "Test Col",
			Requests: []RequestDefinition{
				{ID: "r1", Name: "Step 1", Method: "GET", URL: srv.URL, TimeoutMs: 5000},
				{
					ID: "r2", Name: "Step 2", Method: "GET", URL: srv.URL, TimeoutMs: 5000,
					Headers: []KeyValue{{ID: "h1", Key: "X-Seed", Value: "{{carried}}", Enabled: true}},
				},
				{ID: "r3", Name: "Step 3", Method: "GET", URL: srv.URL, TimeoutMs: 5000},
			},
		},
	}
	seq := SequenceDefinition{
		ID:   "seq-partial",
		Name: "Partial Flow",
		Steps: []SequenceStep{
			{ID: "s1", RequestID: "r1", Disabled: true, Extractions: []Extraction{}, Assertions: []Assertion{}},
			{
				ID: "s2", RequestID: "r2", Extractions: []Extraction{},
				Assertions: []Assertion{{ID: "a1", Source: "json", Path: "header", Operator: "equals", Expected: "abc-123"}},
			},
			{ID: "s3", RequestID: "r3", Extractions: []Extraction{}, Assertions: []Assertion{}},
		},
	}
	rt := RuntimeEnvironment{Variables: map[string]string{}}

	fullReport, _ := ExecuteSequenceRun(context.Background(), "run-disabled-full", seq, cols, rt, NewCookieJar(), nil, SequenceCallbacks{
		SeedVariables: map[string]string{"carried": "abc-123"},
	})
	if fullReport.Status != "passed" {
		t.Fatalf("expected passed full run with disabled step, got %q (%+v)", fullReport.Status, fullReport.Steps)
	}
	if len(fullReport.Steps) != 3 || fullReport.Steps[0].Status != "skipped" || fullReport.Steps[1].Status != "passed" || fullReport.Steps[2].Status != "passed" {
		t.Fatalf("unexpected disabled-step statuses: %+v", fullReport.Steps)
	}

	startIdx := 1
	endIdx := 1
	report, _ := ExecuteSequenceRun(context.Background(), "run-partial", seq, cols, rt, NewCookieJar(), nil, SequenceCallbacks{
		StartStepIndex: &startIdx,
		EndStepIndex:   &endIdx,
		SeedVariables:  map[string]string{"carried": "abc-123"},
	})
	if report.Status != "passed" {
		t.Fatalf("expected passed partial run, got %q (%+v)", report.Status, report.Steps)
	}
	if len(report.Steps) != 3 || report.Steps[0].Status != "skipped" || report.Steps[1].Status != "passed" || report.Steps[2].Status != "skipped" {
		t.Fatalf("unexpected step statuses: %+v", report.Steps)
	}
	if len(report.Steps[1].Variables) == 0 {
		t.Fatalf("expected runtime variable snapshot on executed step")
	}
	foundSeed := false
	for _, v := range report.Steps[1].Variables {
		if v.Key == "carried" && v.Value == "abc-123" && v.Source == "seed" && !v.Redacted {
			foundSeed = true
		}
	}
	if !foundSeed {
		t.Fatalf("expected seeded variable in snapshot, got %+v", report.Steps[1].Variables)
	}
}

func TestOAuth2ClientCredentialsAndPKCEFlow(t *testing.T) {
	ClearOAuth2TokenCache()
	tokenHits := 0
	var lastCodeVerifier string
	var receivedAuth string

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/oauth/token":
			tokenHits++
			_ = r.ParseForm()
			grant := r.FormValue("grant_type")
			w.Header().Set("Content-Type", "application/json")
			if grant == "client_credentials" && r.FormValue("client_id") == "go-client" && r.FormValue("client_secret") == "go-secret-999" {
				_ = json.NewEncoder(w).Encode(map[string]any{
					"access_token": "go_cc_token_123456",
					"token_type":   "Bearer",
					"expires_in":   3600,
				})
				return
			}
			if grant == "authorization_code" && r.FormValue("code") == "auth-code-ok" && r.FormValue("code_verifier") != "" {
				lastCodeVerifier = r.FormValue("code_verifier")
				_ = json.NewEncoder(w).Encode(map[string]any{
					"access_token":  "go_pkce_token_987654",
					"refresh_token": "go_refresh_tok_111",
					"token_type":    "Bearer",
					"expires_in":    3600,
				})
				return
			}
			w.WriteHeader(http.StatusUnauthorized)
			_ = json.NewEncoder(w).Encode(map[string]string{"error": "invalid_grant"})
		case "/protected":
			receivedAuth = r.Header.Get("Authorization")
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]string{"auth": receivedAuth})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	rt := RuntimeEnvironment{
		Variables:    map[string]string{},
		SecretsByID:  map[string]string{"sec-1": "go-secret-999"},
		SecretValues: []string{"go-secret-999"},
	}

	// 1. Client Credentials auto-fetch, caching, and automatic redaction
	req := RequestDefinition{
		ID:     "r-cc",
		Name:   "CC Request",
		Method: "GET",
		URL:    srv.URL + "/protected",
		Auth: AuthConfig{
			Type:           "oauth2",
			GrantType:      "client_credentials",
			TokenURL:       srv.URL + "/oauth/token",
			ClientID:       "go-client",
			ClientSecretID: "sec-1",
			HeaderPrefix:   "Bearer",
			ClientAuth:     "body",
		},
		TimeoutMs: 5000,
	}
	res1 := ExecuteHTTPRequest(context.Background(), req, rt, NewCookieJar())
	if res1.Response.Error != "" || receivedAuth != "Bearer go_cc_token_123456" {
		t.Fatalf("unexpected CC response: receivedAuth=%q resp=%+v", receivedAuth, res1.Response)
	}
	if strings.Contains(res1.Response.BodyPreview, "go_cc_token_123456") {
		t.Fatalf("expected OAuth2 access token to be redacted from response body preview, got %s", res1.Response.BodyPreview)
	}
	res2 := ExecuteHTTPRequest(context.Background(), req, rt, NewCookieJar())
	if res2.Response.Error != "" || tokenHits != 1 {
		t.Fatalf("expected cached token (tokenHits=1), got hits=%d err=%q", tokenHits, res2.Response.Error)
	}

	// 2. Authorization Code + PKCE end-to-end loopback simulation
	pkceAuth := AuthConfig{
		Type:        "oauth2",
		GrantType:   "authorization_code_pkce",
		AuthURL:     srv.URL + "/authorize",
		TokenURL:    srv.URL + "/oauth/token",
		RedirectURI: "http://127.0.0.1:0/oauth/callback",
		ClientID:    "pkce-client",
	}
	pkceRes := FetchOAuth2TokenInteractive(context.Background(), pkceAuth, rt, func(authURL string) {
		go func() {
			parsed, err := http.NewRequest("GET", authURL, nil)
			if err != nil {
				return
			}
			q := parsed.URL.Query()
			cbURL := q.Get("redirect_uri") + "?code=auth-code-ok&state=" + q.Get("state")
			resp, err := http.Get(cbURL)
			if err == nil {
				_ = resp.Body.Close()
			}
		}()
	})
	if !pkceRes.OK || !pkceRes.HasRefreshToken || lastCodeVerifier == "" {
		t.Fatalf("expected PKCE flow to succeed with refresh token and verifier, got %+v verifier=%q", pkceRes, lastCodeVerifier)
	}
}
