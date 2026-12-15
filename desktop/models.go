package main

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

type AuthConfig struct {
	Type             string `json:"type" yaml:"type"` // "none" | "inherit" | "basic" | "bearer" | "apiKey"
	Username         string `json:"username,omitempty" yaml:"username,omitempty"`
	PasswordSecretID string `json:"passwordSecretId,omitempty" yaml:"passwordSecretId,omitempty"`
	TokenSecretID    string `json:"tokenSecretId,omitempty" yaml:"tokenSecretId,omitempty"`
	Key              string `json:"key,omitempty" yaml:"key,omitempty"`
	Placement        string `json:"placement,omitempty" yaml:"placement,omitempty"` // "header" | "query"
	ValueSecretID    string `json:"valueSecretId,omitempty" yaml:"valueSecretId,omitempty"`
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

type StepReport struct {
	StepID         string             `json:"stepId"`
	RequestID      string             `json:"requestId"`
	RequestName    string             `json:"requestName"`
	RequestMethod  string             `json:"requestMethod,omitempty"`
	RequestURL     string             `json:"requestUrl,omitempty"`
	Status         string             `json:"status"` // "passed" | "failed" | "skipped" | "cancelled"
	StartedAt      string             `json:"startedAt,omitempty"`
	DurationMs     int64              `json:"durationMs"`
	Attempts       int                `json:"attempts,omitempty"`
	DelayedMs      int                `json:"delayedMs,omitempty"`
	IterationIndex *int               `json:"iterationIndex,omitempty"`
	Response       *ResponseSummary   `json:"response,omitempty"`
	Extractions    []ExtractionResult `json:"extractions"`
	Assertions     []AssertionResult  `json:"assertions"`
	Error          string             `json:"error,omitempty"`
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
	RunID      string              `json:"runId"`
	SequenceID string              `json:"sequenceId"`
	DataRows   []map[string]string `json:"dataRows,omitempty"`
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
