package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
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
