//go:build windows

package main

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/url"
	"sort"
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"
)

const RedactedValue = "••••••••"

var (
	modCrypt32             = windows.NewLazySystemDLL("crypt32.dll")
	procCryptProtectData   = modCrypt32.NewProc("CryptProtectData")
	procCryptUnprotectData = modCrypt32.NewProc("CryptUnprotectData")
)

type dpapiDataBlob struct {
	cbData uint32
	pbData *byte
}

func newBlob(data []byte) *dpapiDataBlob {
	if len(data) == 0 {
		return &dpapiDataBlob{}
	}
	return &dpapiDataBlob{
		cbData: uint32(len(data)),
		pbData: &data[0],
	}
}

func (b *dpapiDataBlob) toBytes() []byte {
	if b.cbData == 0 || b.pbData == nil {
		return nil
	}
	out := make([]byte, b.cbData)
	copy(out, unsafe.Slice(b.pbData, b.cbData))
	return out
}

// EncryptSecret encrypts a string with Windows DPAPI (CurrentUser scope, matching Electron safeStorage).
func EncryptSecret(plaintext string) (string, error) {
	in := newBlob([]byte(plaintext))
	var out dpapiDataBlob
	r, _, err := procCryptProtectData.Call(
		uintptr(unsafe.Pointer(in)),
		0,
		0,
		0,
		0,
		0,
		uintptr(unsafe.Pointer(&out)),
	)
	if r == 0 {
		return "", fmt.Errorf("Windows DPAPI CryptProtectData failed: %w", err)
	}
	defer windows.LocalFree(windows.Handle(unsafe.Pointer(out.pbData)))
	return base64.StdEncoding.EncodeToString(out.toBytes()), nil
}

// DecryptSecret decrypts a base64 Windows DPAPI ciphertext back into plaintext.
func DecryptSecret(ciphertext string) (string, error) {
	raw, err := base64.StdEncoding.DecodeString(ciphertext)
	if err != nil {
		return "", err
	}
	in := newBlob(raw)
	var out dpapiDataBlob
	r, _, err := procCryptUnprotectData.Call(
		uintptr(unsafe.Pointer(in)),
		0,
		0,
		0,
		0,
		0,
		uintptr(unsafe.Pointer(&out)),
	)
	if r == 0 {
		return "", fmt.Errorf("Windows DPAPI CryptUnprotectData failed: %w", err)
	}
	defer windows.LocalFree(windows.Handle(unsafe.Pointer(out.pbData)))
	return string(out.toBytes()), nil
}

// RedactSecrets masks all occurrences of secret values (raw and URL-encoded) in text.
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
