package main

import "encoding/json"

// Domain, storage, testing, and IPC data contracts mirroring src/shared/*.ts 1:1.

type KeyValue struct {
	ID      string `json:"id" yaml:"id"`
	Key     string `json:"key" yaml:"key"`
	Value   string `json:"value" yaml:"value"`
	Enabled bool   `json:"enabled" yaml:"enabled"`
}

type MultipartField struct {
	Type     string `json:"type" yaml:"type"` // "text" | "file"
	ID       string `json:"id" yaml:"id"`
	Key      string `json:"key" yaml:"key"`
	Value    string `json:"value,omitempty" yaml:"value,omitempty"`
	FilePath string `json:"filePath,omitempty" yaml:"filePath,omitempty"`
	Encoding string `json:"encoding,omitempty" yaml:"encoding,omitempty"` // "file" | "base64" | "dataUrl"
	Enabled  bool   `json:"enabled" yaml:"enabled"`
}

func (f MultipartField) toWire() any {
	if f.Type == "file" {
		return struct {
			Type     string `json:"type" yaml:"type"`
			ID       string `json:"id" yaml:"id"`
			Key      string `json:"key" yaml:"key"`
			FilePath string `json:"filePath" yaml:"filePath"`
			Encoding string `json:"encoding,omitempty" yaml:"encoding,omitempty"`
			Enabled  bool   `json:"enabled" yaml:"enabled"`
		}{
			Type:     "file",
			ID:       f.ID,
			Key:      f.Key,
			FilePath: f.FilePath,
			Encoding: f.Encoding,
			Enabled:  f.Enabled,
		}
	}
	return struct {
		Type    string `json:"type,omitempty" yaml:"type,omitempty"`
		ID      string `json:"id" yaml:"id"`
		Key     string `json:"key" yaml:"key"`
		Value   string `json:"value" yaml:"value"`
		Enabled bool   `json:"enabled" yaml:"enabled"`
	}{
		Type:    f.Type,
		ID:      f.ID,
		Key:     f.Key,
		Value:   f.Value,
		Enabled: f.Enabled,
	}
}

func (f MultipartField) MarshalJSON() ([]byte, error) {
	return json.Marshal(f.toWire())
}

func (f MultipartField) MarshalYAML() (any, error) {
	return f.toWire(), nil
}

type RequestFileBinding struct {
	ID        string `json:"id" yaml:"id"`
	Enabled   bool   `json:"enabled" yaml:"enabled"`
	FilePath  string `json:"filePath" yaml:"filePath"`
	Encoding  string `json:"encoding" yaml:"encoding"` // "base64" | "dataUrl"
	Variable  string `json:"variable" yaml:"variable"`
	BodyField string `json:"bodyField,omitempty" yaml:"bodyField,omitempty"`
}

type RequestBody struct {
	Type      string           `json:"type" yaml:"type"` // "none" | "raw" | "graphql" | "urlencoded" | "multipart"
	Format    string           `json:"format,omitempty" yaml:"format,omitempty"`
	Content   string           `json:"content,omitempty" yaml:"content,omitempty"`
	Query     string           `json:"query,omitempty" yaml:"query,omitempty"`
	Variables string           `json:"variables,omitempty" yaml:"variables,omitempty"`
	Fields    []MultipartField `json:"fields,omitempty" yaml:"fields,omitempty"`
}

func (b RequestBody) toWire() any {
	switch b.Type {
	case "raw":
		format := b.Format
		if format == "" {
			format = "json"
		}
		return struct {
			Type    string `json:"type" yaml:"type"`
			Format  string `json:"format" yaml:"format"`
			Content string `json:"content" yaml:"content"`
		}{Type: "raw", Format: format, Content: b.Content}
	case "graphql":
		return struct {
			Type      string `json:"type" yaml:"type"`
			Query     string `json:"query" yaml:"query"`
			Variables string `json:"variables" yaml:"variables"`
		}{Type: "graphql", Query: b.Query, Variables: b.Variables}
	case "urlencoded":
		fields := make([]KeyValue, 0, len(b.Fields))
		for _, f := range b.Fields {
			fields = append(fields, KeyValue{ID: f.ID, Key: f.Key, Value: f.Value, Enabled: f.Enabled})
		}
		return struct {
			Type   string     `json:"type" yaml:"type"`
			Fields []KeyValue `json:"fields" yaml:"fields"`
		}{Type: "urlencoded", Fields: fields}
	case "multipart":
		fields := b.Fields
		if fields == nil {
			fields = []MultipartField{}
		}
		return struct {
			Type   string           `json:"type" yaml:"type"`
			Fields []MultipartField `json:"fields" yaml:"fields"`
		}{Type: "multipart", Fields: fields}
	default:
		t := b.Type
		if t == "" {
			t = "none"
		}
		return struct {
			Type string `json:"type" yaml:"type"`
		}{Type: t}
	}
}

func (b RequestBody) MarshalJSON() ([]byte, error) {
	return json.Marshal(b.toWire())
}

func (b RequestBody) MarshalYAML() (any, error) {
	return b.toWire(), nil
}

type AuthConfig struct {
	Type             string `json:"type" yaml:"type"` // "none" | "inherit" | "basic" | "bearer" | "apiKey" | "oauth2"
	Username         string `json:"username,omitempty" yaml:"username,omitempty"`
	PasswordSecretID string `json:"passwordSecretId,omitempty" yaml:"passwordSecretId,omitempty"`
	TokenSecretID    string `json:"tokenSecretId,omitempty" yaml:"tokenSecretId,omitempty"`
	Key              string `json:"key,omitempty" yaml:"key,omitempty"`
	Placement        string `json:"placement,omitempty" yaml:"placement,omitempty"` // "header" | "query"
	ValueSecretID    string `json:"valueSecretId,omitempty" yaml:"valueSecretId,omitempty"`
	GrantType        string `json:"grantType,omitempty" yaml:"grantType,omitempty"` // "client_credentials" | "authorization_code_pkce"
	TokenURL         string `json:"tokenUrl,omitempty" yaml:"tokenUrl,omitempty"`
	AuthURL          string `json:"authUrl,omitempty" yaml:"authUrl,omitempty"`
	RedirectURI      string `json:"redirectUri,omitempty" yaml:"redirectUri,omitempty"`
	ClientID         string `json:"clientId,omitempty" yaml:"clientId,omitempty"`
	ClientSecretID   string `json:"clientSecretId,omitempty" yaml:"clientSecretId,omitempty"`
	Scope            string `json:"scope,omitempty" yaml:"scope,omitempty"`
	Audience         string `json:"audience,omitempty" yaml:"audience,omitempty"`
	HeaderPrefix     string `json:"headerPrefix,omitempty" yaml:"headerPrefix,omitempty"`
	ClientAuth       string `json:"clientAuth,omitempty" yaml:"clientAuth,omitempty"` // "body" | "header"
}

func (a AuthConfig) toWire() any {
	switch a.Type {
	case "basic":
		return struct {
			Type             string `json:"type" yaml:"type"`
			Username         string `json:"username" yaml:"username"`
			PasswordSecretID string `json:"passwordSecretId" yaml:"passwordSecretId"`
		}{Type: "basic", Username: a.Username, PasswordSecretID: a.PasswordSecretID}
	case "bearer":
		return struct {
			Type          string `json:"type" yaml:"type"`
			TokenSecretID string `json:"tokenSecretId" yaml:"tokenSecretId"`
		}{Type: "bearer", TokenSecretID: a.TokenSecretID}
	case "apiKey":
		placement := a.Placement
		if placement == "" {
			placement = "header"
		}
		return struct {
			Type          string `json:"type" yaml:"type"`
			Key           string `json:"key" yaml:"key"`
			Placement     string `json:"placement" yaml:"placement"`
			ValueSecretID string `json:"valueSecretId" yaml:"valueSecretId"`
		}{Type: "apiKey", Key: a.Key, Placement: placement, ValueSecretID: a.ValueSecretID}
	case "oauth2":
		grantType := a.GrantType
		if grantType == "" {
			grantType = "client_credentials"
		}
		return struct {
			Type           string `json:"type" yaml:"type"`
			GrantType      string `json:"grantType" yaml:"grantType"`
			TokenURL       string `json:"tokenUrl" yaml:"tokenUrl"`
			AuthURL        string `json:"authUrl,omitempty" yaml:"authUrl,omitempty"`
			RedirectURI    string `json:"redirectUri,omitempty" yaml:"redirectUri,omitempty"`
			ClientID       string `json:"clientId" yaml:"clientId"`
			ClientSecretID string `json:"clientSecretId,omitempty" yaml:"clientSecretId,omitempty"`
			Scope          string `json:"scope,omitempty" yaml:"scope,omitempty"`
			Audience       string `json:"audience,omitempty" yaml:"audience,omitempty"`
			HeaderPrefix   string `json:"headerPrefix,omitempty" yaml:"headerPrefix,omitempty"`
			ClientAuth     string `json:"clientAuth,omitempty" yaml:"clientAuth,omitempty"`
			TokenSecretID  string `json:"tokenSecretId,omitempty" yaml:"tokenSecretId,omitempty"`
		}{
			Type:           "oauth2",
			GrantType:      grantType,
			TokenURL:       a.TokenURL,
			AuthURL:        a.AuthURL,
			RedirectURI:    a.RedirectURI,
			ClientID:       a.ClientID,
			ClientSecretID: a.ClientSecretID,
			Scope:          a.Scope,
			Audience:       a.Audience,
			HeaderPrefix:   a.HeaderPrefix,
			ClientAuth:     a.ClientAuth,
			TokenSecretID:  a.TokenSecretID,
		}
	default:
		t := a.Type
		if t == "" {
			t = "none"
		}
		return struct {
			Type string `json:"type" yaml:"type"`
		}{Type: t}
	}
}

func (a AuthConfig) MarshalJSON() ([]byte, error) {
	return json.Marshal(a.toWire())
}

func (a AuthConfig) MarshalYAML() (any, error) {
	return a.toWire(), nil
}

type ResponseExample struct {
	ID        string            `json:"id" yaml:"id"`
	Name      string            `json:"name" yaml:"name"`
	Status    int               `json:"status" yaml:"status"`
	Headers   map[string]string `json:"headers" yaml:"headers"`
	Body      string            `json:"body" yaml:"body"`
	CreatedAt string            `json:"createdAt" yaml:"createdAt"`
}

type RequestScripts struct {
	PreRequest   string `json:"preRequest,omitempty" yaml:"preRequest,omitempty"`
	PostResponse string `json:"postResponse,omitempty" yaml:"postResponse,omitempty"`
}

type RequestDefinition struct {
	ID          string               `json:"id" yaml:"id"`
	Name        string               `json:"name" yaml:"name"`
	Description string               `json:"description,omitempty" yaml:"description,omitempty"`
	Method      string               `json:"method" yaml:"method"`
	URL         string               `json:"url" yaml:"url"`
	Query       []KeyValue           `json:"query" yaml:"query"`
	Headers     []KeyValue           `json:"headers" yaml:"headers"`
	Auth        AuthConfig           `json:"auth" yaml:"auth"`
	Body        RequestBody          `json:"body" yaml:"body"`
	Files       []RequestFileBinding `json:"files,omitempty" yaml:"files,omitempty"`
	Scripts     *RequestScripts      `json:"scripts,omitempty" yaml:"scripts,omitempty"`
	Examples    []ResponseExample    `json:"examples,omitempty" yaml:"examples,omitempty"`
	TimeoutMs   int                  `json:"timeoutMs" yaml:"timeoutMs"`
}

type ResponseSummary struct {
	Status      *int              `json:"status,omitempty"`
	Headers     map[string]string `json:"headers"`
	BodyPreview string            `json:"bodyPreview"`
	BodyDataURL string            `json:"bodyDataUrl,omitempty"`
	SizeBytes   int64             `json:"sizeBytes"`
	DurationMs  int64             `json:"durationMs"`
	Truncated   bool              `json:"truncated,omitempty"`
	Error       string            `json:"error,omitempty"`
}

type CookieEntry struct {
	Name      string `json:"name"`
	Value     string `json:"value"`
	Domain    string `json:"domain"`
	Path      string `json:"path"`
	Secure    bool   `json:"secure"`
	HttpOnly  bool   `json:"httpOnly"`
	ExpiresAt string `json:"expiresAt,omitempty"`
}

type CollectionFolder struct {
	ID       string              `json:"id" yaml:"id"`
	Name     string              `json:"name" yaml:"name"`
	Auth     *AuthConfig         `json:"auth,omitempty" yaml:"auth,omitempty"`
	Headers  []KeyValue          `json:"headers,omitempty" yaml:"headers,omitempty"`
	Folders  []CollectionFolder  `json:"folders" yaml:"folders"`
	Requests []RequestDefinition `json:"requests" yaml:"requests"`
}

type Collection struct {
	ID          string              `json:"id" yaml:"id"`
	Name        string              `json:"name" yaml:"name"`
	Description string              `json:"description,omitempty" yaml:"description,omitempty"`
	Auth        *AuthConfig         `json:"auth,omitempty" yaml:"auth,omitempty"`
	Headers     []KeyValue          `json:"headers,omitempty" yaml:"headers,omitempty"`
	Folders     []CollectionFolder  `json:"folders" yaml:"folders"`
	Requests    []RequestDefinition `json:"requests" yaml:"requests"`
}

type EnvironmentVariable struct {
	ID             string `json:"id" yaml:"id"`
	Key            string `json:"key" yaml:"key"`
	Value          string `json:"value" yaml:"value,omitempty"`
	Enabled        bool   `json:"enabled" yaml:"enabled"`
	Secret         bool   `json:"secret" yaml:"secret"`
	HasValue       *bool  `json:"hasValue,omitempty" yaml:"-"`
	EncryptedValue string `json:"encryptedValue,omitempty" yaml:"-"`
}

type Environment struct {
	ID        string                `json:"id" yaml:"id"`
	Name      string                `json:"name" yaml:"name"`
	Variables []EnvironmentVariable `json:"variables" yaml:"variables"`
}

type HistoryEntry struct {
	ID        string            `json:"id"`
	Request   RequestDefinition `json:"request"`
	Response  *ResponseSummary  `json:"response,omitempty"`
	StartedAt string            `json:"startedAt"`
}

type WorkspaceSettings struct {
	ActiveEnvironmentID *string `json:"activeEnvironmentId" yaml:"activeEnvironmentId"`
	RequestTimeoutMs    int     `json:"requestTimeoutMs" yaml:"requestTimeoutMs"`
	HistoryLimit        int     `json:"historyLimit" yaml:"historyLimit"`
	ReportRetention     int     `json:"reportRetention" yaml:"reportRetention"`
	AutoSave            *bool   `json:"autoSave,omitempty" yaml:"autoSave,omitempty"`
	EnableCookieJar     *bool   `json:"enableCookieJar,omitempty" yaml:"enableCookieJar,omitempty"`
	AllowInsecureTls    bool    `json:"allowInsecureTls,omitempty" yaml:"allowInsecureTls,omitempty"`
	ProxyURL            string  `json:"proxyUrl,omitempty" yaml:"proxyUrl,omitempty"`
}

type Extraction struct {
	ID       string `json:"id" yaml:"id"`
	Variable string `json:"variable" yaml:"variable"`
	Path     string `json:"path" yaml:"path"`
	Source   string `json:"source" yaml:"source"` // "header" | "json"
	Secret   bool   `json:"secret,omitempty" yaml:"secret,omitempty"`
}

type StepInputPrompt struct {
	ID          string `json:"id" yaml:"id"`
	InputType   string `json:"inputType,omitempty" yaml:"inputType,omitempty"` // "text" | "file"
	Variable    string `json:"variable" yaml:"variable"`
	Label       string `json:"label" yaml:"label"`
	Placeholder string `json:"placeholder,omitempty" yaml:"placeholder,omitempty"`
	BodyField   string `json:"bodyField,omitempty" yaml:"bodyField,omitempty"`
	Secret      bool   `json:"secret,omitempty" yaml:"secret,omitempty"`
	FileMode    string `json:"fileMode,omitempty" yaml:"fileMode,omitempty"`
	Accept      string `json:"accept,omitempty" yaml:"accept,omitempty"`
}

type Assertion struct {
	ID       string `json:"id" yaml:"id"`
	Source   string `json:"source" yaml:"source"` // "status" | "responseTime" | "header" | "body" | "json"
	Path     string `json:"path,omitempty" yaml:"path,omitempty"`
	Operator string `json:"operator" yaml:"operator"` // "equals" | "lessThan" | "contains" | "matches" | "exists"
	Expected any    `json:"expected,omitempty" yaml:"expected,omitempty"`
}

type StepPollConfig struct {
	Enabled     bool `json:"enabled" yaml:"enabled"`
	IntervalMs  int  `json:"intervalMs" yaml:"intervalMs"`
	MaxAttempts int  `json:"maxAttempts" yaml:"maxAttempts"`
	TimeoutMs   int  `json:"timeoutMs,omitempty" yaml:"timeoutMs,omitempty"`
}

type StepCondition struct {
	Variable string `json:"variable" yaml:"variable"`
	Operator string `json:"operator" yaml:"operator"` // "equals" | "notEquals" | "contains" | "exists" | "notExists"
	Expected string `json:"expected,omitempty" yaml:"expected,omitempty"`
}

type SequenceStep struct {
	ID                string            `json:"id" yaml:"id"`
	RequestID         string            `json:"requestId" yaml:"requestId"`
	Disabled          bool              `json:"disabled,omitempty" yaml:"disabled,omitempty"`
	DelayMs           int               `json:"delayMs,omitempty" yaml:"delayMs,omitempty"`
	RetryCount        int               `json:"retryCount,omitempty" yaml:"retryCount,omitempty"`
	RetryDelayMs      int               `json:"retryDelayMs,omitempty" yaml:"retryDelayMs,omitempty"`
	ContinueOnFailure bool              `json:"continueOnFailure,omitempty" yaml:"continueOnFailure,omitempty"`
	Poll              *StepPollConfig   `json:"poll,omitempty" yaml:"poll,omitempty"`
	RunIf             *StepCondition    `json:"runIf,omitempty" yaml:"runIf,omitempty"`
	Prompts           []StepInputPrompt `json:"prompts,omitempty" yaml:"prompts,omitempty"`
	Extractions       []Extraction      `json:"extractions" yaml:"extractions"`
	Assertions        []Assertion       `json:"assertions" yaml:"assertions"`
}

type SequenceDefinition struct {
	ID          string         `json:"id" yaml:"id"`
	Name        string         `json:"name" yaml:"name"`
	Description string         `json:"description,omitempty" yaml:"description,omitempty"`
	Steps       []SequenceStep `json:"steps" yaml:"steps"`
}

type AssertionResult struct {
	AssertionID string `json:"assertionId"`
	Passed      bool   `json:"passed"`
	Actual      any    `json:"actual,omitempty"`
	Expected    any    `json:"expected,omitempty"`
	Message     string `json:"message,omitempty"`
}

type ExtractionResult struct {
	ExtractionID string `json:"extractionId"`
	Variable     string `json:"variable"`
	Success      bool   `json:"success"`
	Value        any    `json:"value,omitempty"`
	Redacted     bool   `json:"redacted"`
	Message      string `json:"message,omitempty"`
}

type StepVariableSnapshot struct {
	Key      string `json:"key"`
	Value    string `json:"value,omitempty"`
	Source   string `json:"source"` // "environment" | "extracted" | "prompt" | "data" | "seed"
	Redacted bool   `json:"redacted"`
}

type StepReport struct {
	StepID         string                 `json:"stepId"`
	RequestID      string                 `json:"requestId"`
	RequestName    string                 `json:"requestName"`
	RequestMethod  string                 `json:"requestMethod,omitempty"`
	RequestURL     string                 `json:"requestUrl,omitempty"`
	Status         string                 `json:"status"` // "passed" | "failed" | "skipped" | "cancelled"
	StartedAt      string                 `json:"startedAt,omitempty"`
	DurationMs     int64                  `json:"durationMs"`
	Attempts       int                    `json:"attempts,omitempty"`
	DelayedMs      int                    `json:"delayedMs,omitempty"`
	IterationIndex *int                   `json:"iterationIndex,omitempty"`
	Response       *ResponseSummary       `json:"response,omitempty"`
	Extractions    []ExtractionResult     `json:"extractions"`
	Assertions     []AssertionResult      `json:"assertions"`
	Variables      []StepVariableSnapshot `json:"variables,omitempty"`
	Error          string                 `json:"error,omitempty"`
}

type RunIterationReport struct {
	Index      int               `json:"index"`
	Data       map[string]string `json:"data"`
	Status     string            `json:"status"` // "passed" | "failed" | "cancelled"
	DurationMs int64             `json:"durationMs"`
	Steps      []StepReport      `json:"steps"`
}

type RunReport struct {
	ID           string               `json:"id"`
	SequenceID   string               `json:"sequenceId"`
	SequenceName string               `json:"sequenceName"`
	StartedAt    string               `json:"startedAt"`
	FinishedAt   string               `json:"finishedAt"`
	DurationMs   int64                `json:"durationMs"`
	Status       string               `json:"status"` // "passed" | "failed" | "cancelled"
	Steps        []StepReport         `json:"steps"`
	Iterations   []RunIterationReport `json:"iterations,omitempty"`
	Error        string               `json:"error,omitempty"`
}

type WorkspaceData struct {
	Settings     WorkspaceSettings    `json:"settings"`
	Collections  []Collection         `json:"collections"`
	Environments []Environment        `json:"environments"`
	Sequences    []SequenceDefinition `json:"sequences"`
}

type SaveWorkspaceInput struct {
	Collections   []Collection         `json:"collections"`
	Environments  []Environment        `json:"environments"`
	Sequences     []SequenceDefinition `json:"sequences"`
	Settings      WorkspaceSettings    `json:"settings"`
	SecretChanges map[string]*string   `json:"secretChanges"`
}

type FetchOAuth2TokenInput struct {
	Auth AuthConfig `json:"auth"`
}

type FetchOAuth2TokenResult struct {
	OK                 bool   `json:"ok"`
	TokenType          string `json:"tokenType,omitempty"`
	Scope              string `json:"scope,omitempty"`
	ExpiresIn          int    `json:"expiresIn,omitempty"`
	ExpiresAt          string `json:"expiresAt,omitempty"`
	HasRefreshToken    bool   `json:"hasRefreshToken,omitempty"`
	AccessTokenPreview string `json:"accessTokenPreview,omitempty"`
	Error              string `json:"error,omitempty"`
}

type ExecuteRequestInput struct {
	RunID   string            `json:"runId"`
	Request RequestDefinition `json:"request"`
}

type ScriptVariableChange struct {
	Action       string `json:"action"` // "set" | "unset"
	Key          string `json:"key"`
	Secret       bool   `json:"secret"`
	ValuePreview string `json:"valuePreview,omitempty"`
}

type ScriptLogEntry struct {
	Level   string `json:"level"` // "log" | "warn" | "error"
	Message string `json:"message"`
}

type ScriptPhaseResult struct {
	Phase      string                 `json:"phase"` // "preRequest" | "postResponse"
	DurationMs float64                `json:"durationMs"`
	Changes    []ScriptVariableChange `json:"changes"`
	Logs       []ScriptLogEntry       `json:"logs"`
	Error      string                 `json:"error,omitempty"`
}

type ScriptExecutionSummary struct {
	PreRequest   *ScriptPhaseResult `json:"preRequest,omitempty"`
	PostResponse *ScriptPhaseResult `json:"postResponse,omitempty"`
}

type ExecuteRequestResult struct {
	RunID                  string                  `json:"runId"`
	StartedAt              string                  `json:"startedAt"`
	Response               ResponseSummary         `json:"response"`
	Cancelled              bool                    `json:"cancelled"`
	HistoryError           string                  `json:"historyError,omitempty"`
	ScriptResult           *ScriptExecutionSummary `json:"scriptResult,omitempty"`
	WorkspaceUpdated       bool                    `json:"workspaceUpdated,omitempty"`
	UpdatedEnvironmentName string                  `json:"updatedEnvironmentName,omitempty"`
}

type ExecuteSequenceInput struct {
	RunID          string              `json:"runId"`
	SequenceID     string              `json:"sequenceId"`
	DataRows       []map[string]string `json:"dataRows,omitempty"`
	DataFilePath   string              `json:"dataFilePath,omitempty"`
	StartStepIndex *int                `json:"startStepIndex,omitempty"`
	EndStepIndex   *int                `json:"endStepIndex,omitempty"`
	SeedVariables  map[string]string   `json:"seedVariables,omitempty"`
}

type SequencePromptRequest struct {
	RunID       string            `json:"runId"`
	StepID      string            `json:"stepId"`
	StepIndex   int               `json:"stepIndex"`
	TotalSteps  int               `json:"totalSteps"`
	RequestName string            `json:"requestName"`
	Method      string            `json:"method"`
	URL         string            `json:"url"`
	Prompts     []StepInputPrompt `json:"prompts"`
}

type SequencePromptResponse struct {
	RunID     string            `json:"runId"`
	StepID    string            `json:"stepId"`
	Cancelled bool              `json:"cancelled"`
	Values    map[string]string `json:"values"`
	FileModes map[string]string `json:"fileModes,omitempty"`
}

type SequenceStepProgressEvent struct {
	RunID           string `json:"runId"`
	SequenceID      string `json:"sequenceId"`
	StepID          string `json:"stepId"`
	StepIndex       int    `json:"stepIndex"`
	TotalSteps      int    `json:"totalSteps"`
	Phase           string `json:"phase"`
	Attempt         int    `json:"attempt,omitempty"`
	MaxAttempts     int    `json:"maxAttempts,omitempty"`
	DelayMs         int    `json:"delayMs,omitempty"`
	IterationIndex  *int   `json:"iterationIndex,omitempty"`
	TotalIterations int    `json:"totalIterations,omitempty"`
	DurationMs      int64  `json:"durationMs,omitempty"`
	HTTPStatus      *int   `json:"httpStatus,omitempty"`
	Error           string `json:"error,omitempty"`
}

type RealtimeConnectInput struct {
	SessionID string            `json:"sessionId"`
	Protocol  string            `json:"protocol"` // "ws" | "sse"
	URL       string            `json:"url"`
	Headers   map[string]string `json:"headers,omitempty"`
}

type RealtimeSendInput struct {
	SessionID string `json:"sessionId"`
	Payload   string `json:"payload"`
}

type RealtimeStreamEvent struct {
	SessionID string `json:"sessionId"`
	Kind      string `json:"kind"` // "status" | "message" | "error"
	Status    string `json:"status,omitempty"`
	Direction string `json:"direction,omitempty"` // "in" | "out"
	EventType string `json:"eventType,omitempty"`
	Data      string `json:"data"`
	Timestamp string `json:"timestamp"`
}

type PickFileInput struct {
	Title          string `json:"title,omitempty"`
	Accept         string `json:"accept,omitempty"`
	IncludePreview bool   `json:"includePreview,omitempty"`
	Base64Format   string `json:"base64Format,omitempty"`
}

type PickedFileResult struct {
	Cancelled     bool   `json:"cancelled"`
	FilePath      string `json:"filePath,omitempty"`
	FileName      string `json:"fileName,omitempty"`
	MimeType      string `json:"mimeType,omitempty"`
	SizeBytes     int64  `json:"sizeBytes,omitempty"`
	Base64Preview string `json:"base64Preview,omitempty"`
	Base64Length  int    `json:"base64Length,omitempty"`
	Error         string `json:"error,omitempty"`
}

type PickedDataFileResult struct {
	Cancelled  bool     `json:"cancelled"`
	FilePath   string   `json:"filePath,omitempty"`
	FileName   string   `json:"fileName,omitempty"`
	SizeBytes  int64    `json:"sizeBytes,omitempty"`
	Format     string   `json:"format,omitempty"`
	Columns    []string `json:"columns,omitempty"`
	RowCount   int      `json:"rowCount,omitempty"`
	InlineText string   `json:"inlineText,omitempty"`
	Preview    string   `json:"preview,omitempty"`
	Error      string   `json:"error,omitempty"`
}

type PickTextFileInput struct {
	Title       string `json:"title,omitempty"`
	FilterLabel string `json:"filterLabel,omitempty"`
	FilterGlob  string `json:"filterGlob,omitempty"`
	MaxBytes    int64  `json:"maxBytes,omitempty"`
}

type PickedTextFileResult struct {
	Cancelled bool   `json:"cancelled"`
	FilePath  string `json:"filePath,omitempty"`
	FileName  string `json:"fileName,omitempty"`
	SizeBytes int64  `json:"sizeBytes,omitempty"`
	Content   string `json:"content,omitempty"`
	Error     string `json:"error,omitempty"`
}

type EncodeFileInput struct {
	FilePath    string `json:"filePath"`
	Format      string `json:"format"` // "base64" | "dataUrl"
	PreviewOnly bool   `json:"previewOnly,omitempty"`
}

type EncodeFileResult struct {
	OK        bool   `json:"ok"`
	FileName  string `json:"fileName,omitempty"`
	MimeType  string `json:"mimeType,omitempty"`
	SizeBytes int64  `json:"sizeBytes,omitempty"`
	Value     string `json:"value,omitempty"`
	Preview   string `json:"preview,omitempty"`
	Length    int    `json:"length,omitempty"`
	Error     string `json:"error,omitempty"`
}

type WorkspaceStorageInfo struct {
	Mode            string   `json:"mode"` // "local" | "folder"
	Path            string   `json:"path"`
	FolderPath      string   `json:"folderPath,omitempty"`
	RecentFolders   []string `json:"recentFolders"`
	IsGitRepo       bool     `json:"isGitRepo,omitempty"`
	GitBranch       string   `json:"gitBranch,omitempty"`
	GitChangedFiles int      `json:"gitChangedFiles,omitempty"`
}

type PickWorkspaceFolderResult struct {
	Cancelled   bool   `json:"cancelled"`
	FolderPath  string `json:"folderPath,omitempty"`
	HasManifest bool   `json:"hasManifest,omitempty"`
	IsEmpty     bool   `json:"isEmpty,omitempty"`
	IsGitRepo   bool   `json:"isGitRepo,omitempty"`
	GitBranch   string `json:"gitBranch,omitempty"`
}

type SwitchWorkspaceStorageInput struct {
	Mode          string `json:"mode"` // "local" | "folder"
	FolderPath    string `json:"folderPath,omitempty"`
	ExportCurrent bool   `json:"exportCurrent,omitempty"`
}

type WorkspaceReloadResult struct {
	Storage   WorkspaceStorageInfo `json:"storage"`
	Workspace WorkspaceData        `json:"workspace"`
}

type GitFileChange struct {
	Path   string `json:"path"`
	Status string `json:"status"` // "M" | "A" | "D" | "R" | "?" | "U"
	Label  string `json:"label"`
	Staged bool   `json:"staged"`
}

type GitSyncStatus struct {
	IsFolderMode          bool            `json:"isFolderMode"`
	IsGitRepo             bool            `json:"isGitRepo"`
	GitAvailable          bool            `json:"gitAvailable"`
	FolderPath            string          `json:"folderPath,omitempty"`
	RepoRoot              string          `json:"repoRoot,omitempty"`
	Branch                string          `json:"branch,omitempty"`
	Upstream              string          `json:"upstream,omitempty"`
	HasRemote             bool            `json:"hasRemote"`
	Ahead                 int             `json:"ahead"`
	Behind                int             `json:"behind"`
	HasConflicts          bool            `json:"hasConflicts"`
	Changes               []GitFileChange `json:"changes"`
	OtherRepoChangesCount int             `json:"otherRepoChangesCount"`
	LastCommitHash        string          `json:"lastCommitHash,omitempty"`
	LastCommitSubject     string          `json:"lastCommitSubject,omitempty"`
	Error                 string          `json:"error,omitempty"`
}

type GitCommitInput struct {
	Message string   `json:"message"`
	Push    bool     `json:"push,omitempty"`
	Paths   []string `json:"paths,omitempty"`
}

type GitActionResult struct {
	OK         bool                   `json:"ok"`
	Summary    string                 `json:"summary,omitempty"`
	Output     string                 `json:"output,omitempty"`
	Error      string                 `json:"error,omitempty"`
	CommitHash string                 `json:"commitHash,omitempty"`
	Reloaded   *WorkspaceReloadResult `json:"reloaded,omitempty"`
	Status     GitSyncStatus          `json:"status"`
}

type OpenTerminalResult struct {
	OK    bool   `json:"ok"`
	Error string `json:"error,omitempty"`
}

type McpToolSummary struct {
	Name        string `json:"name"`
	Title       string `json:"title"`
	Description string `json:"description"`
	Category    string `json:"category"` // "inspect" | "execute" | "manage"
	ReadOnly    bool   `json:"readOnly"`
	Destructive bool   `json:"destructive"`
}

type McpResourceSummary struct {
	URI         string `json:"uri"`
	Name        string `json:"name"`
	Description string `json:"description"`
}

type McpServerInfoSnapshot struct {
	CliScriptPath   string               `json:"cliScriptPath"`
	CliScriptExists bool                 `json:"cliScriptExists"`
	WorkspacePath   string               `json:"workspacePath"`
	NodeCommand     string               `json:"nodeCommand"`
	ProtocolVersion string               `json:"protocolVersion"`
	Tools           []McpToolSummary     `json:"tools"`
	Resources       []McpResourceSummary `json:"resources"`
}

type McpServerTestResult struct {
	OK              bool   `json:"ok"`
	DurationMs      int64  `json:"durationMs"`
	ProtocolVersion string `json:"protocolVersion,omitempty"`
	ServerName      string `json:"serverName,omitempty"`
	ServerVersion   string `json:"serverVersion,omitempty"`
	ToolCount       int    `json:"toolCount,omitempty"`
	ResourceCount   int    `json:"resourceCount,omitempty"`
	Error           string `json:"error,omitempty"`
}

// Mini Load / Benchmark Runner contracts

type SequenceLoadTestInput struct {
	RunID       string `json:"runId"`
	SequenceID  string `json:"sequenceId"`
	Concurrency int    `json:"concurrency"`
	Iterations  int    `json:"iterations"`
	ThinkTimeMs int    `json:"thinkTimeMs,omitempty"`
}

type SequenceLoadProgressEvent struct {
	RunID               string  `json:"runId"`
	SequenceID          string  `json:"sequenceId"`
	CompletedIterations int     `json:"completedIterations"`
	TotalIterations     int     `json:"totalIterations"`
	PassedIterations    int     `json:"passedIterations"`
	FailedIterations    int     `json:"failedIterations"`
	TotalRequests       int     `json:"totalRequests"`
	FailedRequests      int     `json:"failedRequests"`
	ElapsedMs           int64   `json:"elapsedMs"`
	CurrentRPS          float64 `json:"currentRps"`
	P50Ms               float64 `json:"p50Ms"`
	P95Ms               float64 `json:"p95Ms"`
	P99Ms               float64 `json:"p99Ms"`
}

type LoadTestHistogramBucket struct {
	Label string `json:"label"`
	Count int    `json:"count"`
}

type LoadTestStepMetric struct {
	StepID      string  `json:"stepId"`
	RequestName string  `json:"requestName"`
	Method      string  `json:"method,omitempty"`
	Count       int     `json:"count"`
	Passed      int     `json:"passed"`
	Failed      int     `json:"failed"`
	ErrorRate   float64 `json:"errorRate"`
	MinMs       float64 `json:"minMs"`
	AvgMs       float64 `json:"avgMs"`
	P50Ms       float64 `json:"p50Ms"`
	P95Ms       float64 `json:"p95Ms"`
	P99Ms       float64 `json:"p99Ms"`
	MaxMs       float64 `json:"maxMs"`
}

type SequenceLoadTestResult struct {
	RunID               string                    `json:"runId"`
	SequenceID          string                    `json:"sequenceId"`
	SequenceName        string                    `json:"sequenceName"`
	Concurrency         int                       `json:"concurrency"`
	Iterations          int                       `json:"iterations"`
	CompletedIterations int                       `json:"completedIterations"`
	PassedIterations    int                       `json:"passedIterations"`
	FailedIterations    int                       `json:"failedIterations"`
	Cancelled           bool                      `json:"cancelled"`
	DurationMs          int64                     `json:"durationMs"`
	TotalRequests       int                       `json:"totalRequests"`
	FailedRequests      int                       `json:"failedRequests"`
	ErrorRate           float64                   `json:"errorRate"`
	RPS                 float64                   `json:"rps"`
	MinMs               float64                   `json:"minMs"`
	AvgMs               float64                   `json:"avgMs"`
	P50Ms               float64                   `json:"p50Ms"`
	P95Ms               float64                   `json:"p95Ms"`
	P99Ms               float64                   `json:"p99Ms"`
	MaxMs               float64                   `json:"maxMs"`
	Histogram           []LoadTestHistogramBucket `json:"histogram"`
	Steps               []LoadTestStepMetric      `json:"steps"`
	SampleErrors        []string                  `json:"sampleErrors"`
}

// Built-in Local Mock Server contracts

type StartMockServerInput struct {
	CollectionID string `json:"collectionId"`
	Port         int    `json:"port"`
	LatencyMs    int    `json:"latencyMs,omitempty"`
	EnableCORS   bool   `json:"enableCors"`
}

type MockRouteSummary struct {
	Method       string `json:"method"`
	Path         string `json:"path"`
	RequestID    string `json:"requestId"`
	RequestName  string `json:"requestName"`
	ExampleCount int    `json:"exampleCount"`
	Statuses     []int  `json:"statuses"`
}

type MockRequestLog struct {
	ID                 string `json:"id"`
	Timestamp          string `json:"timestamp"`
	Method             string `json:"method"`
	Path               string `json:"path"`
	Query              string `json:"query,omitempty"`
	Status             int    `json:"status"`
	Matched            bool   `json:"matched"`
	MatchedRoute       string `json:"matchedRoute,omitempty"`
	MatchedRequestName string `json:"matchedRequestName,omitempty"`
	ExampleName        string `json:"exampleName,omitempty"`
	DurationMs         int64  `json:"durationMs"`
}

type MockServerStatus struct {
	Running        bool               `json:"running"`
	CollectionID   string             `json:"collectionId,omitempty"`
	CollectionName string             `json:"collectionName,omitempty"`
	Port           int                `json:"port,omitempty"`
	BaseURL        string             `json:"baseUrl,omitempty"`
	LatencyMs      int                `json:"latencyMs,omitempty"`
	EnableCORS     bool               `json:"enableCors"`
	Routes         []MockRouteSummary `json:"routes"`
	RecentLogs     []MockRequestLog   `json:"recentLogs"`
	Error          string             `json:"error,omitempty"`
}

// gRPC Client (Reflection + .proto) contracts

type GrpcMethodSummary struct {
	Service         string `json:"service"`
	Method          string `json:"method"`
	FullName        string `json:"fullName"`
	InputType       string `json:"inputType"`
	OutputType      string `json:"outputType"`
	ClientStreaming bool   `json:"clientStreaming"`
	ServerStreaming bool   `json:"serverStreaming"`
	SampleRequest   string `json:"sampleRequest"`
}

type GrpcServiceSummary struct {
	Name    string              `json:"name"`
	Methods []GrpcMethodSummary `json:"methods"`
}

type GrpcSchemaResult struct {
	OK       bool                 `json:"ok"`
	Source   string               `json:"source,omitempty"` // "reflection" | "proto"
	Services []GrpcServiceSummary `json:"services"`
	Error    string               `json:"error,omitempty"`
}

type GrpcReflectInput struct {
	Address          string            `json:"address"`
	UseTLS           bool              `json:"useTls"`
	AllowInsecureTLS bool              `json:"allowInsecureTls,omitempty"`
	Metadata         map[string]string `json:"metadata,omitempty"`
}

type GrpcLoadProtoInput struct {
	Content  string `json:"content"`
	FileName string `json:"fileName,omitempty"`
}

type GrpcInvokeInput struct {
	Address          string            `json:"address"`
	UseTLS           bool              `json:"useTls"`
	AllowInsecureTLS bool              `json:"allowInsecureTls,omitempty"`
	Service          string            `json:"service"`
	Method           string            `json:"method"`
	PayloadJSON      string            `json:"payloadJson"`
	Metadata         map[string]string `json:"metadata,omitempty"`
	TimeoutMs        int               `json:"timeoutMs,omitempty"`
}

type GrpcInvokeResult struct {
	OK               bool              `json:"ok"`
	GrpcStatus       int               `json:"grpcStatus"`
	GrpcStatusText   string            `json:"grpcStatusText"`
	GrpcMessage      string            `json:"grpcMessage,omitempty"`
	DurationMs       int64             `json:"durationMs"`
	SizeBytes        int               `json:"sizeBytes"`
	ResponseJSON     string            `json:"responseJson"`
	ResponseHeaders  map[string]string `json:"responseHeaders"`
	ResponseTrailers map[string]string `json:"responseTrailers"`
	Error            string            `json:"error,omitempty"`
}

type UpdateCheckResult struct {
	OK              bool   `json:"ok"`
	CurrentVersion  string `json:"currentVersion"`
	LatestVersion   string `json:"latestVersion,omitempty"`
	UpdateAvailable bool   `json:"updateAvailable"`
	ReleaseName     string `json:"releaseName,omitempty"`
	ReleaseURL      string `json:"releaseUrl,omitempty"`
	DownloadURL     string `json:"downloadUrl,omitempty"`
	PublishedAt     string `json:"publishedAt,omitempty"`
	Notes           string `json:"notes,omitempty"`
	CheckedAt       string `json:"checkedAt,omitempty"`
	Error           string `json:"error,omitempty"`
}

func defaultWorkspace() WorkspaceData {
	autoSave := true
	cookieJar := true
	return WorkspaceData{
		Settings: WorkspaceSettings{
			ActiveEnvironmentID: nil,
			RequestTimeoutMs:    30000,
			HistoryLimit:        100,
			ReportRetention:     50,
			AutoSave:            &autoSave,
			EnableCookieJar:     &cookieJar,
		},
		Collections:  []Collection{},
		Environments: []Environment{},
		Sequences:    []SequenceDefinition{},
	}
}
