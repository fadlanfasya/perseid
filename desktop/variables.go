package main

import (
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"math/big"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
)

var (
	templateVarRegex = regexp.MustCompile(`\{\{\s*([^{}]+?)\s*\}\}`)
	dynamicCallRegex = regexp.MustCompile(`^(\$[A-Za-z0-9_]+)\(([^)]*)\)$`)
	firstNames       = []string{"Ada", "Budi", "Citra", "Dian", "Eka", "Farah", "Gita", "Hadi", "Indra", "Maya", "Nadia", "Raka"}
	lastNames        = []string{"Lovelace", "Santoso", "Pratama", "Wijaya", "Kusuma", "Saputra", "Hartono", "Nugroho", "Lestari", "Setiawan"}
)

func cryptoRandInt(max int) int {
	if max <= 0 {
		return 0
	}
	n, err := rand.Int(rand.Reader, big.NewInt(int64(max)))
	if err != nil {
		return 0
	}
	return int(n.Int64())
}

func randomChars(alphabet string, length int) string {
	if length < 1 {
		length = 1
	}
	if length > 128 {
		length = 128
	}
	out := make([]byte, length)
	for i := 0; i < length; i++ {
		out[i] = alphabet[cryptoRandInt(len(alphabet))]
	}
	return string(out)
}

func resolveDynamicVariable(rawKey string) (string, bool) {
	trimmed := strings.TrimSpace(rawKey)
	if !strings.HasPrefix(trimmed, "$") {
		return "", false
	}
	name := strings.ToLower(trimmed)
	var args []string
	if m := dynamicCallRegex.FindStringSubmatch(trimmed); len(m) == 3 {
		name = strings.ToLower(m[1])
		for _, part := range strings.Split(m[2], ",") {
			if p := strings.TrimSpace(part); p != "" {
				args = append(args, p)
			}
		}
	}

	now := time.Now().UTC()
	switch name {
	case "$uuid", "$guid", "$randomuuid":
		return uuid.NewString(), true
	case "$timestamp":
		return strconv.FormatInt(now.Unix(), 10), true
	case "$timestampms":
		return strconv.FormatInt(now.UnixMilli(), 10), true
	case "$isodate", "$isotimestamp":
		return now.Format(time.RFC3339Nano), true
	case "$date":
		return now.Format("2006-01-02"), true
	case "$randomint":
		lo, hi := 0, 9999
		if len(args) == 1 {
			if v, err := strconv.Atoi(args[0]); err == nil && v >= 0 {
				hi = v
			}
		} else if len(args) >= 2 {
			v1, e1 := strconv.Atoi(args[0])
			v2, e2 := strconv.Atoi(args[1])
			if e1 == nil && e2 == nil {
				if v1 <= v2 {
					lo, hi = v1, v2
				} else {
					lo, hi = v2, v1
				}
			}
		}
		return strconv.Itoa(lo + cryptoRandInt(hi-lo+1)), true
	case "$randomemail":
		return "user." + randomChars("abcdefghijklmnopqrstuvwxyz0123456789", 6) + "@example.test", true
	case "$randomname":
		return firstNames[cryptoRandInt(len(firstNames))] + " " + lastNames[cryptoRandInt(len(lastNames))], true
	case "$randomfirstname":
		return firstNames[cryptoRandInt(len(firstNames))], true
	case "$randomlastname":
		return lastNames[cryptoRandInt(len(lastNames))], true
	case "$randomphone":
		return "+628" + randomChars("0123456789", 10), true
	case "$randomalpha":
		n := 8
		if len(args) > 0 {
			if v, err := strconv.Atoi(args[0]); err == nil {
				n = v
			}
		}
		return randomChars("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789", n), true
	case "$randomhex":
		n := 8
		if len(args) > 0 {
			if v, err := strconv.Atoi(args[0]); err == nil {
				n = v
			}
		}
		return randomChars("0123456789abcdef", n), true
	case "$randombool":
		if cryptoRandInt(2) == 0 {
			return "true", true
		}
		return "false", true
	default:
		return "", false
	}
}

func interpolateVariables(input string, vars map[string]string) (string, error) {
	var firstErr error
	out := templateVarRegex.ReplaceAllStringFunc(input, func(match string) string {
		if firstErr != nil {
			return match
		}
		sub := templateVarRegex.FindStringSubmatch(match)
		if len(sub) < 2 {
			return match
		}
		key := strings.TrimSpace(sub[1])
		if val, ok := vars[key]; ok {
			return val
		}
		if dyn, ok := resolveDynamicVariable(key); ok {
			return dyn
		}
		firstErr = fmt.Errorf("Unresolved environment variable \"{{%s}}\".", key)
		return match
	})
	return out, firstErr
}

// --- Collection & Folder Auth / Header Inheritance ---

type ancestorNode struct {
	Name    string
	Auth    *AuthConfig
	Headers []KeyValue
}

func findAncestorsInFolder(folder CollectionFolder, reqID string, trail []ancestorNode) []ancestorNode {
	next := append(append([]ancestorNode{}, trail...), ancestorNode{
		Name:    folder.Name,
		Auth:    folder.Auth,
		Headers: folder.Headers,
	})
	for _, r := range folder.Requests {
		if r.ID == reqID {
			return next
		}
	}
	for _, child := range folder.Folders {
		if found := findAncestorsInFolder(child, reqID, next); found != nil {
			return found
		}
	}
	return nil
}

func findRequestAncestors(collections []Collection, reqID string) []ancestorNode {
	for _, col := range collections {
		base := []ancestorNode{{Name: col.Name, Auth: col.Auth, Headers: col.Headers}}
		for _, r := range col.Requests {
			if r.ID == reqID {
				return base
			}
		}
		for _, f := range col.Folders {
			if found := findAncestorsInFolder(f, reqID, base); found != nil {
				return found
			}
		}
	}
	return nil
}

func ResolveEffectiveRequest(req RequestDefinition, collections []Collection) RequestDefinition {
	ancestors := findRequestAncestors(collections, req.ID)
	eff := req
	if len(ancestors) == 0 {
		if eff.Auth.Type == "inherit" {
			eff.Auth = AuthConfig{Type: "none"}
		}
		return eff
	}

	var inheritedAuth *AuthConfig
	for i := len(ancestors) - 1; i >= 0; i-- {
		cand := ancestors[i].Auth
		if cand != nil && cand.Type != "" && cand.Type != "none" && cand.Type != "inherit" {
			inheritedAuth = cand
			break
		}
	}

	reqHeaderKeys := map[string]bool{}
	for _, h := range req.Headers {
		if h.Enabled && strings.TrimSpace(h.Key) != "" {
			reqHeaderKeys[strings.ToLower(strings.TrimSpace(h.Key))] = true
		}
	}

	order := []string{}
	merged := map[string]KeyValue{}
	for _, a := range ancestors {
		for _, h := range a.Headers {
			if !h.Enabled || strings.TrimSpace(h.Key) == "" {
				continue
			}
			lk := strings.ToLower(strings.TrimSpace(h.Key))
			if _, exists := merged[lk]; !exists {
				order = append(order, lk)
			}
			merged[lk] = h
		}
	}

	prepended := make([]KeyValue, 0, len(order))
	for _, lk := range order {
		if !reqHeaderKeys[lk] {
			prepended = append(prepended, merged[lk])
		}
	}

	if eff.Auth.Type == "inherit" {
		if inheritedAuth != nil {
			eff.Auth = *inheritedAuth
		} else {
			eff.Auth = AuthConfig{Type: "none"}
		}
	}
	eff.Headers = append(prepended, req.Headers...)
	return eff
}

// --- File MIME & Base64 / Body Field Overrides ---

var mimeTypes = map[string]string{
	".pdf":  "application/pdf",
	".png":  "image/png",
	".jpg":  "image/jpeg",
	".jpeg": "image/jpeg",
	".gif":  "image/gif",
	".webp": "image/webp",
	".svg":  "image/svg+xml",
	".ico":  "image/x-icon",
	".bmp":  "image/bmp",
	".txt":  "text/plain",
	".csv":  "text/csv",
	".html": "text/html",
	".htm":  "text/html",
	".css":  "text/css",
	".js":   "text/javascript",
	".json": "application/json",
	".xml":  "application/xml",
	".yaml": "application/yaml",
	".yml":  "application/yaml",
	".zip":  "application/zip",
	".gz":   "application/gzip",
	".mp3":  "audio/mpeg",
	".wav":  "audio/wav",
	".mp4":  "video/mp4",
	".webm": "video/webm",
}

func detectMimeType(filePath string) string {
	ext := strings.ToLower(filepath.Ext(filePath))
	if m, ok := mimeTypes[ext]; ok {
		return m
	}
	return "application/octet-stream"
}

type encodedFile struct {
	Value     string
	FileName  string
	MimeType  string
	SizeBytes int64
}

func readFileEncoded(filePath, format string) (encodedFile, error) {
	bytes, err := os.ReadFile(filePath)
	if err != nil {
		return encodedFile{}, err
	}
	mime := detectMimeType(filePath)
	b64 := base64.StdEncoding.EncodeToString(bytes)
	val := b64
	if format == "dataUrl" {
		val = "data:" + mime + ";base64," + b64
	}
	return encodedFile{
		Value:     val,
		FileName:  filepath.Base(filePath),
		MimeType:  mime,
		SizeBytes: int64(len(bytes)),
	}, nil
}

func formatBase64Preview(v string, maxChars int) string {
	if len(v) <= maxChars {
		return v
	}
	return v[:maxChars] + "…"
}

type bodyFieldOverride struct {
	Field string
	Value string
	Kind  string // "text" | "file"
}

func setJSONPath(root map[string]any, dotPath, value string) {
	parts := []string{}
	for _, p := range strings.Split(dotPath, ".") {
		if t := strings.TrimSpace(p); t != "" {
			parts = append(parts, t)
		}
	}
	if len(parts) == 0 {
		return
	}
	curr := root
	for i := 0; i < len(parts)-1; i++ {
		next, ok := curr[parts[i]].(map[string]any)
		if !ok || next == nil {
			next = map[string]any{}
			curr[parts[i]] = next
		}
		curr = next
	}
	curr[parts[len(parts)-1]] = value
}

func applyBodyFieldOverrides(req RequestDefinition, overrides []bodyFieldOverride) RequestDefinition {
	if len(overrides) == 0 {
		return req
	}
	out := req
	switch req.Body.Type {
	case "raw":
		if req.Body.Format != "json" {
			return req
		}
		obj := map[string]any{}
		if strings.TrimSpace(req.Body.Content) != "" {
			if err := json.Unmarshal([]byte(req.Body.Content), &obj); err != nil {
				return req
			}
		}
		for _, ov := range overrides {
			setJSONPath(obj, ov.Field, ov.Value)
		}
		if b, err := json.MarshalIndent(obj, "", "  "); err == nil {
			out.Body.Content = string(b)
		}
	case "urlencoded":
		fields := append([]MultipartField{}, req.Body.Fields...)
		for _, ov := range overrides {
			found := false
			for i := range fields {
				if fields[i].Enabled && fields[i].Key == ov.Field {
					fields[i].Value = ov.Value
					found = true
					break
				}
			}
			if !found {
				fields = append(fields, MultipartField{ID: "override-" + ov.Field, Key: ov.Field, Value: ov.Value, Enabled: true})
			}
		}
		out.Body.Fields = fields
	case "multipart":
		fields := append([]MultipartField{}, req.Body.Fields...)
		for _, ov := range overrides {
			nf := MultipartField{ID: "override-" + ov.Field, Key: ov.Field, Enabled: true}
			if ov.Kind == "file" {
				nf.Type = "file"
				nf.FilePath = ov.Value
				nf.Encoding = "file"
			} else {
				nf.Type = "text"
				nf.Value = ov.Value
			}
			replaced := false
			for i := range fields {
				if fields[i].Enabled && fields[i].Key == ov.Field {
					nf.ID = fields[i].ID
					fields[i] = nf
					replaced = true
					break
				}
			}
			if !replaced {
				fields = append(fields, nf)
			}
		}
		out.Body.Fields = fields
	case "none":
		if req.Method != "GET" && req.Method != "HEAD" {
			hasFile := false
			for _, ov := range overrides {
				if ov.Kind == "file" {
					hasFile = true
					break
				}
			}
			if hasFile {
				fields := make([]MultipartField, 0, len(overrides))
				for _, ov := range overrides {
					if ov.Kind == "file" {
						fields = append(fields, MultipartField{Type: "file", ID: "override-" + ov.Field, Key: ov.Field, FilePath: ov.Value, Encoding: "file", Enabled: true})
					} else {
						fields = append(fields, MultipartField{Type: "text", ID: "override-" + ov.Field, Key: ov.Field, Value: ov.Value, Enabled: true})
					}
				}
				out.Body = RequestBody{Type: "multipart", Fields: fields}
			} else {
				obj := map[string]any{}
				for _, ov := range overrides {
					setJSONPath(obj, ov.Field, ov.Value)
				}
				if b, err := json.MarshalIndent(obj, "", "  "); err == nil {
					out.Body = RequestBody{Type: "raw", Format: "json", Content: string(b)}
				}
			}
		}
	}
	return out
}
