package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
)

type mockRouteEntry struct {
	method      string
	pathPattern string
	segments    []string
	staticCount int
	request     RequestDefinition
}

type MockServerManager struct {
	mu             sync.Mutex
	server         *http.Server
	listener       net.Listener
	running        bool
	collectionID   string
	collectionName string
	port           int
	baseURL        string
	latencyMs      int
	enableCORS     bool
	routes         []mockRouteEntry
	logs           []MockRequestLog
	onLog          func(MockRequestLog)
}

func NewMockServerManager() *MockServerManager {
	return &MockServerManager{
		logs: []MockRequestLog{},
	}
}

var mockVarSegmentRx = regexp.MustCompile(`^\{\{[^{}]+\}\}$`)

func extractMockPath(rawURL string) string {
	trimmed := strings.TrimSpace(rawURL)
	if trimmed == "" {
		return "/"
	}
	// Strip leading {{baseUrl}} or {{host}} prefix before parsing path
	if strings.HasPrefix(trimmed, "{{") {
		if idx := strings.Index(trimmed, "}}"); idx >= 0 {
			rest := strings.TrimSpace(trimmed[idx+2:])
			if rest == "" {
				return "/"
			}
			if !strings.HasPrefix(rest, "/") && !strings.HasPrefix(rest, "http://") && !strings.HasPrefix(rest, "https://") {
				rest = "/" + rest
			}
			trimmed = rest
		}
	}
	// Temporarily replace {{var}} in path so net/url parses cleanly
	placeholder := regexp.MustCompile(`\{\{\s*([^{}]+?)\s*\}\}`).ReplaceAllString(trimmed, ":__var_$1__")
	if strings.HasPrefix(placeholder, "http://") || strings.HasPrefix(placeholder, "https://") {
		if u, err := url.Parse(placeholder); err == nil {
			p := u.Path
			if p == "" {
				p = "/"
			}
			return restoreMockVars(p)
		}
	}
	if qIdx := strings.Index(placeholder, "?"); qIdx >= 0 {
		placeholder = placeholder[:qIdx]
	}
	if !strings.HasPrefix(placeholder, "/") {
		placeholder = "/" + placeholder
	}
	return restoreMockVars(placeholder)
}

func restoreMockVars(p string) string {
	rx := regexp.MustCompile(`:__var_([^/]+)__`)
	return rx.ReplaceAllString(p, ":$1")
}

func splitPathSegments(p string) []string {
	trimmed := strings.Trim(p, "/")
	if trimmed == "" {
		return []string{}
	}
	return strings.Split(trimmed, "/")
}

func isParamSegment(seg string) (string, bool) {
	if strings.HasPrefix(seg, ":") && len(seg) > 1 {
		return seg[1:], true
	}
	if strings.HasPrefix(seg, "{") && strings.HasSuffix(seg, "}") && len(seg) > 2 {
		return seg[1 : len(seg)-1], true
	}
	if mockVarSegmentRx.MatchString(seg) {
		return strings.TrimSpace(seg[2 : len(seg)-2]), true
	}
	return "", false
}

func collectMockRoutes(col Collection) []mockRouteEntry {
	var routes []mockRouteEntry
	var walk func(reqs []RequestDefinition, folders []CollectionFolder)
	walk = func(reqs []RequestDefinition, folders []CollectionFolder) {
		for _, req := range reqs {
			p := extractMockPath(req.URL)
			segs := splitPathSegments(p)
			staticCnt := 0
			for _, s := range segs {
				if _, isParam := isParamSegment(s); !isParam {
					staticCnt++
				}
			}
			routes = append(routes, mockRouteEntry{
				method:      strings.ToUpper(strings.TrimSpace(req.Method)),
				pathPattern: p,
				segments:    segs,
				staticCount: staticCnt,
				request:     req,
			})
		}
		for _, f := range folders {
			walk(f.Requests, f.Folders)
		}
	}
	walk(col.Requests, col.Folders)
	return routes
}

func matchMockRoute(routes []mockRouteEntry, method, path string) (*mockRouteEntry, map[string]string) {
	reqMethod := strings.ToUpper(strings.TrimSpace(method))
	reqSegs := splitPathSegments(path)
	var best *mockRouteEntry
	var bestParams map[string]string

	for i := range routes {
		rt := &routes[i]
		if rt.method != reqMethod {
			continue
		}
		if len(rt.segments) != len(reqSegs) {
			continue
		}
		params := map[string]string{}
		matched := true
		for idx, seg := range rt.segments {
			if paramName, isParam := isParamSegment(seg); isParam {
				params[paramName] = reqSegs[idx]
			} else if seg != reqSegs[idx] {
				matched = false
				break
			}
		}
		if !matched {
			continue
		}
		if best == nil || rt.staticCount > best.staticCount {
			best = rt
			bestParams = params
		}
	}
	return best, bestParams
}

func pickMockExample(req RequestDefinition, preferredStatus int) *ResponseExample {
	if len(req.Examples) == 0 {
		return nil
	}
	if preferredStatus > 0 {
		for i := range req.Examples {
			if req.Examples[i].Status == preferredStatus {
				return &req.Examples[i]
			}
		}
	}
	for i := range req.Examples {
		if req.Examples[i].Status >= 200 && req.Examples[i].Status < 300 {
			return &req.Examples[i]
		}
	}
	return &req.Examples[0]
}

func (m *MockServerManager) Start(col Collection, in StartMockServerInput, onLog func(MockRequestLog)) (MockServerStatus, error) {
	_ = m.Stop()

	port := in.Port
	if port < 0 || port > 65535 {
		return m.Status(), fmt.Errorf("invalid port %d", port)
	}
	latencyMs := in.LatencyMs
	if latencyMs < 0 {
		latencyMs = 0
	}
	if latencyMs > 10000 {
		latencyMs = 10000
	}

	addr := fmt.Sprintf("127.0.0.1:%d", port)
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		return m.Status(), fmt.Errorf("unable to bind mock server on %s: %w", addr, err)
	}

	actualPort := port
	if tcpAddr, ok := ln.Addr().(*net.TCPAddr); ok {
		actualPort = tcpAddr.Port
	}
	baseURL := fmt.Sprintf("http://127.0.0.1:%d", actualPort)
	routes := collectMockRoutes(col)

	m.mu.Lock()
	m.listener = ln
	m.running = true
	m.collectionID = col.ID
	m.collectionName = col.Name
	m.port = actualPort
	m.baseURL = baseURL
	m.latencyMs = latencyMs
	m.enableCORS = in.EnableCORS
	m.routes = routes
	m.logs = []MockRequestLog{}
	m.onLog = onLog
	srv := &http.Server{Handler: http.HandlerFunc(m.handleHTTP)}
	m.server = srv
	m.mu.Unlock()

	go func() {
		_ = srv.Serve(ln)
	}()

	return m.Status(), nil
}

func (m *MockServerManager) Stop() error {
	m.mu.Lock()
	srv := m.server
	ln := m.listener
	m.server = nil
	m.listener = nil
	m.running = false
	m.mu.Unlock()

	if srv != nil {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = srv.Shutdown(ctx)
	}
	if ln != nil {
		_ = ln.Close()
	}
	return nil
}

func (m *MockServerManager) Status() MockServerStatus {
	m.mu.Lock()
	defer m.mu.Unlock()

	routeSummaries := make([]MockRouteSummary, 0, len(m.routes))
	for _, r := range m.routes {
		statuses := make([]int, 0, len(r.request.Examples))
		seen := map[int]bool{}
		for _, ex := range r.request.Examples {
			if !seen[ex.Status] {
				seen[ex.Status] = true
				statuses = append(statuses, ex.Status)
			}
		}
		routeSummaries = append(routeSummaries, MockRouteSummary{
			Method:       r.method,
			Path:         r.pathPattern,
			RequestID:    r.request.ID,
			RequestName:  r.request.Name,
			ExampleCount: len(r.request.Examples),
			Statuses:     statuses,
		})
	}
	logsCopy := make([]MockRequestLog, len(m.logs))
	copy(logsCopy, m.logs)

	return MockServerStatus{
		Running:        m.running,
		CollectionID:   m.collectionID,
		CollectionName: m.collectionName,
		Port:           m.port,
		BaseURL:        m.baseURL,
		LatencyMs:      m.latencyMs,
		EnableCORS:     m.enableCORS,
		Routes:         routeSummaries,
		RecentLogs:     logsCopy,
	}
}

func (m *MockServerManager) handleHTTP(w http.ResponseWriter, r *http.Request) {
	started := time.Now()

	m.mu.Lock()
	routes := m.routes
	latencyMs := m.latencyMs
	enableCORS := m.enableCORS
	onLog := m.onLog
	m.mu.Unlock()

	if enableCORS {
		w.Header().Set("Access-Control-Allow-Origin", "*")
		w.Header().Set("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS")
		w.Header().Set("Access-Control-Allow-Headers", "*")
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
	}

	if latencyMs > 0 {
		time.Sleep(time.Duration(latencyMs) * time.Millisecond)
	}

	preferredStatus := 0
	if raw := strings.TrimSpace(r.Header.Get("X-Mock-Status")); raw != "" {
		if n, err := strconv.Atoi(raw); err == nil {
			preferredStatus = n
		}
	} else if raw := strings.TrimSpace(r.URL.Query().Get("_mockStatus")); raw != "" {
		if n, err := strconv.Atoi(raw); err == nil {
			preferredStatus = n
		}
	}

	matched, params := matchMockRoute(routes, r.Method, r.URL.Path)

	statusCode := http.StatusNotFound
	matchedRoute := ""
	matchedReqName := ""
	exampleName := ""

	if matched != nil {
		matchedRoute = matched.method + " " + matched.pathPattern
		matchedReqName = matched.request.Name
		ex := pickMockExample(matched.request, preferredStatus)
		if ex != nil {
			statusCode = ex.Status
			if statusCode < 100 || statusCode > 599 {
				statusCode = http.StatusOK
			}
			exampleName = ex.Name
			hasContentType := false
			for k, v := range ex.Headers {
				lower := strings.ToLower(k)
				if lower == "content-length" || lower == "transfer-encoding" || lower == "connection" {
					continue
				}
				if lower == "content-type" {
					hasContentType = true
				}
				w.Header().Set(k, v)
			}
			if !hasContentType {
				trimmed := strings.TrimSpace(ex.Body)
				if strings.HasPrefix(trimmed, "{") || strings.HasPrefix(trimmed, "[") {
					w.Header().Set("Content-Type", "application/json; charset=utf-8")
				} else {
					w.Header().Set("Content-Type", "text/plain; charset=utf-8")
				}
			}
			w.Header().Set("X-Perseid-Mock", "example")
			w.WriteHeader(statusCode)
			_, _ = w.Write([]byte(ex.Body))
		} else {
			statusCode = http.StatusOK
			if preferredStatus >= 100 && preferredStatus <= 599 {
				statusCode = preferredStatus
			}
			w.Header().Set("Content-Type", "application/json; charset=utf-8")
			w.Header().Set("X-Perseid-Mock", "generated")
			w.WriteHeader(statusCode)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"mock":    true,
				"request": matched.request.Name,
				"method":  r.Method,
				"path":    r.URL.Path,
				"params":  params,
			})
		}
	} else {
		available := make([]string, 0, len(routes))
		for _, rt := range routes {
			available = append(available, rt.method+" "+rt.pathPattern)
		}
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.Header().Set("X-Perseid-Mock", "unmatched")
		w.WriteHeader(http.StatusNotFound)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"error":           "No mock route matched this request",
			"method":          r.Method,
			"path":            r.URL.Path,
			"availableRoutes": available,
		})
	}

	logEntry := MockRequestLog{
		ID:                 uuid.NewString(),
		Timestamp:          time.Now().UTC().Format(time.RFC3339),
		Method:             r.Method,
		Path:               r.URL.Path,
		Query:              r.URL.RawQuery,
		Status:             statusCode,
		Matched:            matched != nil,
		MatchedRoute:       matchedRoute,
		MatchedRequestName: matchedReqName,
		ExampleName:        exampleName,
		DurationMs:         time.Since(started).Milliseconds(),
	}

	m.mu.Lock()
	m.logs = append([]MockRequestLog{logEntry}, m.logs...)
	if len(m.logs) > 200 {
		m.logs = m.logs[:200]
	}
	m.mu.Unlock()

	if onLog != nil {
		onLog(logEntry)
	}
}
