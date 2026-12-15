//go:build !windows

package main

import (
	"encoding/base64"
	"encoding/json"
	"net/url"
	"sort"
	"strings"
)

const RedactedValue = "••••••••"

func EncryptSecret(plaintext string) (string, error) {
	return base64.StdEncoding.EncodeToString([]byte(plaintext)), nil
}

func DecryptSecret(ciphertext string) (string, error) {
	raw, err := base64.StdEncoding.DecodeString(ciphertext)
	if err != nil {
		return "", err
	}
	return string(raw), nil
}

func RedactSecrets(text string, secrets []string) string {
	if text == "" || len(secrets) == 0 {
		return text
	}
	uniq := map[string]struct{}{}
	for _, s := range secrets {
		if s == "" {
			continue
		}
		uniq[s] = struct{}{}
		uniq[url.PathEscape(s)] = struct{}{}
		uniq[url.QueryEscape(s)] = struct{}{}
	}
	sorted := make([]string, 0, len(uniq))
	for s := range uniq {
		if s != "" {
			sorted = append(sorted, s)
		}
	}
	sort.Slice(sorted, func(i, j int) bool { return len(sorted[i]) > len(sorted[j]) })
	res := text
	for _, s := range sorted {
		res = strings.ReplaceAll(res, s, RedactedValue)
	}
	return res
}

func redactJSONValue(v any, secrets []string) any {
	switch val := v.(type) {
	case string:
		return RedactSecrets(val, secrets)
	case []any:
		out := make([]any, len(val))
		for i, item := range val {
			out[i] = redactJSONValue(item, secrets)
		}
		return out
	case map[string]any:
		out := make(map[string]any, len(val))
		for k, item := range val {
			out[k] = redactJSONValue(item, secrets)
		}
		return out
	default:
		return v
	}
}

func RedactStruct[T any](v T, secrets []string) T {
	if len(secrets) == 0 {
		return v
	}
	raw, err := json.Marshal(v)
	if err != nil {
		return v
	}
	var generic any
	if err := json.Unmarshal(raw, &generic); err != nil {
		return v
	}
	redacted := redactJSONValue(generic, secrets)
	outBytes, err := json.Marshal(redacted)
	if err != nil {
		return v
	}
	var result T
	if err := json.Unmarshal(outBytes, &result); err != nil {
		return v
	}
	return result
}
