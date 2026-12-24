package main

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"net/textproto"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"
)

const (
	maxResponseBytes     = 5 * 1024 * 1024
	maxImagePreviewBytes = 2 * 1024 * 1024
)

type HttpExecutionResult struct {
	Response        ResponseSummary
	Cancelled       bool
	RedactionValues []string
	ResolvedURL     string
}

func normalizeHTTPURL(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	lower := strings.ToLower(trimmed)
	if strings.HasPrefix(lower, "http://") || strings.HasPrefix(lower, "https://") {
		return trimmed
	}
	if strings.HasPrefix(trimmed, "//") {
		return "http:" + trimmed
	}
	return "http://" + trimmed
}

func ExecuteHTTPRequest(
	ctx context.Context,
	req RequestDefinition,
	rt RuntimeEnvironment,
	cookieJar *CookieJar,
) HttpExecutionResult {
	start := time.Now()
	redactions := append([]string{}, rt.SecretValues...)

	fail := func(msg string, cancelled bool) HttpExecutionResult {
		return HttpExecutionResult{
			Cancelled:       cancelled,
			RedactionValues: redactions,
			Response: ResponseSummary{
				Headers:     map[string]string{},
				BodyPreview: "",
				SizeBytes:   0,
				DurationMs:  time.Since(start).Milliseconds(),
				Error:       RedactSecrets(msg, redactions),
			},
		}
	}

	// Copy variables so file bindings can add runtime variables cleanly
	vars := make(map[string]string, len(rt.Variables))
	for k, v := range rt.Variables {
		vars[k] = v
	}

	// Process RequestFileBindings (File to Base64)
	effectiveReq := req
	overrides := []bodyFieldOverride{}
	for _, fb := range req.Files {
		if !fb.Enabled || strings.TrimSpace(fb.FilePath) == "" {
			continue
		}
		fp, err := interpolateVariables(fb.FilePath, vars)
		if err != nil {
			return fail(err.Error(), false)
		}
		encMode := fb.Encoding
		if encMode != "dataUrl" {
			encMode = "base64"
		}
		enc, err := readFileEncoded(fp, encMode)
		if err != nil {
			return fail(fmt.Sprintf("Failed to read bound file %s: %v", fp, err), false)
		}
		if vn := strings.TrimSpace(fb.Variable); vn != "" {
			vars[vn] = enc.Value
		}
		if bf := strings.TrimSpace(fb.BodyField); bf != "" {
			overrides = append(overrides, bodyFieldOverride{Field: bf, Value: enc.Value, Kind: "text"})
		}
	}
	if len(overrides) > 0 {
		effectiveReq = applyBodyFieldOverrides(effectiveReq, overrides)
	}

	rawURL, err := interpolateVariables(effectiveReq.URL, vars)
	if err != nil {
		return fail(err.Error(), false)
	}
	normURL := normalizeHTTPURL(rawURL)
	parsedURL, err := url.Parse(normURL)
	if err != nil || (parsedURL.Scheme != "http" && parsedURL.Scheme != "https") {
		return fail("URL must be a valid http:// or https:// address.", false)
	}

	q := parsedURL.Query()
	for _, item := range effectiveReq.Query {
		if !item.Enabled || strings.TrimSpace(item.Key) == "" {
			continue
		}
		k, err := interpolateVariables(item.Key, vars)
		if err != nil {
			return fail(err.Error(), false)
		}
		v, err := interpolateVariables(item.Value, vars)
		if err != nil {
			return fail(err.Error(), false)
		}
		q.Add(k, v)
	}

	headers := http.Header{}
	for _, h := range effectiveReq.Headers {
		if !h.Enabled || strings.TrimSpace(h.Key) == "" {
			continue
		}
		k, err := interpolateVariables(h.Key, vars)
		if err != nil {
			return fail(err.Error(), false)
		}
		v, err := interpolateVariables(h.Value, vars)
		if err != nil {
			return fail(err.Error(), false)
		}
		headers.Add(k, v)
	}

	// Auth resolution
	switch effectiveReq.Auth.Type {
	case "bearer":
		tok := rt.SecretsByID[effectiveReq.Auth.TokenSecretID]
		if tok == "" {
			return fail("The selected authentication secret is missing or empty.", false)
		}
		redactions = append(redactions, tok)
		headers.Set("Authorization", "Bearer "+tok)
	case "basic":
		pass := rt.SecretsByID[effectiveReq.Auth.PasswordSecretID]
		if pass == "" {
			return fail("The selected authentication secret is missing or empty.", false)
		}
		user, err := interpolateVariables(effectiveReq.Auth.Username, vars)
		if err != nil {
			return fail(err.Error(), false)
		}
		creds := base64.StdEncoding.EncodeToString([]byte(user + ":" + pass))
		redactions = append(redactions, pass, creds)
		headers.Set("Authorization", "Basic "+creds)
	case "apiKey":
		val := rt.SecretsByID[effectiveReq.Auth.ValueSecretID]
		if val == "" {
			return fail("The selected authentication secret is missing or empty.", false)
		}
		keyName, err := interpolateVariables(effectiveReq.Auth.Key, vars)
		if err != nil {
			return fail(err.Error(), false)
		}
		redactions = append(redactions, val)
		if effectiveReq.Auth.Placement == "query" {
			q.Set(keyName, val)
		} else {
			headers.Set(keyName, val)
		}
	case "oauth2":
		prefix, tok, oauthErr := ResolveOAuth2Token(ctx, effectiveReq.Auth, vars, rt)
		if oauthErr != nil {
			return fail(oauthErr.Error(), false)
		}
		redactions = append(redactions, tok)
		headers.Set("Authorization", prefix+" "+tok)
	}

	parsedURL.RawQuery = q.Encode()

	// Build request body
	var bodyReader io.Reader
	switch effectiveReq.Body.Type {
	case "raw":
		content, err := interpolateVariables(effectiveReq.Body.Content, vars)
		if err != nil {
			return fail(err.Error(), false)
		}
		if headers.Get("Content-Type") == "" {
			ct := "text/plain"
			if effectiveReq.Body.Format == "json" {
				ct = "application/json"
			} else if effectiveReq.Body.Format == "xml" {
				ct = "application/xml"
			}
			headers.Set("Content-Type", ct+"; charset=utf-8")
		}
		bodyReader = bytes.NewBufferString(content)
	case "graphql":
		gqlQuery, err := interpolateVariables(effectiveReq.Body.Query, vars)
		if err != nil {
			return fail(err.Error(), false)
		}
		gqlVarsStr, err := interpolateVariables(effectiveReq.Body.Variables, vars)
		if err != nil {
			return fail(err.Error(), false)
		}
		payload := map[string]any{"query": gqlQuery}
		if trimmed := strings.TrimSpace(gqlVarsStr); trimmed != "" {
			var parsedVars any
			if err := json.Unmarshal([]byte(trimmed), &parsedVars); err != nil {
				return fail("GraphQL variables must be valid JSON: "+err.Error(), false)
			}
			payload["variables"] = parsedVars
		}
		b, _ := json.Marshal(payload)
		if headers.Get("Content-Type") == "" {
			headers.Set("Content-Type", "application/json; charset=utf-8")
		}
		bodyReader = bytes.NewReader(b)
	case "urlencoded":
		form := url.Values{}
		for _, f := range effectiveReq.Body.Fields {
			if !f.Enabled {
				continue
			}
			k, err := interpolateVariables(f.Key, vars)
			if err != nil {
				return fail(err.Error(), false)
			}
			v, err := interpolateVariables(f.Value, vars)
			if err != nil {
				return fail(err.Error(), false)
			}
			form.Add(k, v)
		}
		if headers.Get("Content-Type") == "" {
			headers.Set("Content-Type", "application/x-www-form-urlencoded; charset=utf-8")
		}
		bodyReader = strings.NewReader(form.Encode())
	case "multipart":
		var buf bytes.Buffer
		mw := multipart.NewWriter(&buf)
		for _, f := range effectiveReq.Body.Fields {
			if !f.Enabled {
				continue
			}
			k, err := interpolateVariables(f.Key, vars)
			if err != nil {
				return fail(err.Error(), false)
			}
			if f.Type == "file" {
				fp, err := interpolateVariables(f.FilePath, vars)
				if err != nil {
					return fail(err.Error(), false)
				}
				if f.Encoding == "base64" || f.Encoding == "dataUrl" {
					enc, err := readFileEncoded(fp, f.Encoding)
					if err != nil {
						return fail(err.Error(), false)
					}
					_ = mw.WriteField(k, enc.Value)
				} else {
					fileBytes, err := os.ReadFile(fp)
					if err != nil {
						return fail(err.Error(), false)
					}
					partHdr := make(textproto.MIMEHeader)
					partHdr.Set("Content-Disposition", fmt.Sprintf(`form-data; name=%q; filename=%q`, k, filepath.Base(fp)))
					partHdr.Set("Content-Type", detectMimeType(fp))
					pw, err := mw.CreatePart(partHdr)
					if err != nil {
						return fail(err.Error(), false)
					}
					_, _ = pw.Write(fileBytes)
				}
			} else {
				v, err := interpolateVariables(f.Value, vars)
				if err != nil {
					return fail(err.Error(), false)
				}
				_ = mw.WriteField(k, v)
			}
		}
		_ = mw.Close()
		headers.Set("Content-Type", mw.FormDataContentType())
		bodyReader = &buf
	}

	// Cookie Jar injection
	if rt.EnableCookieJar && cookieJar != nil && headers.Get("Cookie") == "" {
		if cHdr := cookieJar.CookieHeaderForURL(parsedURL); cHdr != "" {
			headers.Set("Cookie", cHdr)
		}
	}

	timeout := time.Duration(effectiveReq.TimeoutMs) * time.Millisecond
	if timeout <= 0 {
		timeout = 30 * time.Second
	}
	reqCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	method := strings.ToUpper(strings.TrimSpace(effectiveReq.Method))
	if method == "" {
		method = http.MethodGet
	}
	httpReq, err := http.NewRequestWithContext(reqCtx, method, parsedURL.String(), bodyReader)
	if err != nil {
		return fail(err.Error(), false)
	}
	httpReq.Header = headers

	transport := &http.Transport{
		TLSClientConfig: &tls.Config{InsecureSkipVerify: rt.AllowInsecureTls},
	}
	if rt.ProxyURL != "" {
		if proxyURL, err := url.Parse(normalizeHTTPURL(rt.ProxyURL)); err == nil {
			transport.Proxy = http.ProxyURL(proxyURL)
		}
	}
	client := &http.Client{Transport: transport}

	resp, err := client.Do(httpReq)
	durationMs := time.Since(start).Milliseconds()
	if err != nil {
		cancelled := errors.Is(ctx.Err(), context.Canceled)
		msg := err.Error()
		if errors.Is(reqCtx.Err(), context.DeadlineExceeded) && !cancelled {
			msg = fmt.Sprintf("Request timed out after %d ms.", effectiveReq.TimeoutMs)
		} else if cancelled {
			msg = "Request was cancelled."
		}
		res := fail(msg, cancelled)
		res.Response.DurationMs = durationMs
		res.ResolvedURL = parsedURL.String()
		return res
	}
	defer resp.Body.Close()

	if rt.EnableCookieJar && cookieJar != nil {
		cookieJar.CaptureResponseCookies(parsedURL, resp.Header)
	}

	limited := io.LimitReader(resp.Body, maxResponseBytes+1)
	rawBody, err := io.ReadAll(limited)
	if err != nil {
		return fail(err.Error(), errors.Is(ctx.Err(), context.Canceled))
	}
	truncated := len(rawBody) > maxResponseBytes
	if truncated {
		rawBody = rawBody[:maxResponseBytes]
	}

	respHeaders := map[string]string{}
	for k, vals := range resp.Header {
		respHeaders[strings.ToLower(k)] = RedactSecrets(strings.Join(vals, ", "), redactions)
	}

	ct := strings.ToLower(strings.TrimSpace(strings.Split(resp.Header.Get("Content-Type"), ";")[0]))
	var dataURL string
	bodyPreview := ""
	if !truncated && len(rawBody) > 0 && len(rawBody) <= maxImagePreviewBytes && strings.HasPrefix(ct, "image/") {
		dataURL = "data:" + ct + ";base64," + base64.StdEncoding.EncodeToString(rawBody)
	}
	if dataURL != "" && !strings.Contains(ct, "svg") {
		bodyPreview = fmt.Sprintf("[Binary image: %s]", ct)
	} else {
		bodyPreview = RedactSecrets(string(rawBody), redactions)
	}

	sizeBytes := int64(len(rawBody))
	if resp.ContentLength >= 0 {
		sizeBytes = resp.ContentLength
	}
	status := resp.StatusCode

	return HttpExecutionResult{
		Cancelled:       false,
		RedactionValues: redactions,
		ResolvedURL:     parsedURL.String(),
		Response: ResponseSummary{
			Status:      &status,
			Headers:     respHeaders,
			BodyPreview: bodyPreview,
			BodyDataURL: dataURL,
			SizeBytes:   sizeBytes,
			DurationMs:  durationMs,
			Truncated:   truncated,
		},
	}
}
