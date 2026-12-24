package main

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

const defaultOAuth2RedirectURI = "http://127.0.0.1:43821/oauth/callback"

type oauth2CachedToken struct {
	AccessToken  string
	RefreshToken string
	TokenType    string
	Scope        string
	ExpiresIn    int
	ExpiresAt    time.Time
}

var oauth2Cache = struct {
	mu    sync.RWMutex
	items map[string]oauth2CachedToken
}{
	items: map[string]oauth2CachedToken{},
}

func ClearOAuth2TokenCache() {
	oauth2Cache.mu.Lock()
	defer oauth2Cache.mu.Unlock()
	oauth2Cache.items = map[string]oauth2CachedToken{}
}

func oauth2CacheKey(grantType, tokenURL, clientID, scope, audience string) string {
	return strings.Join([]string{
		strings.TrimSpace(grantType),
		strings.TrimSpace(tokenURL),
		strings.TrimSpace(clientID),
		strings.TrimSpace(scope),
		strings.TrimSpace(audience),
	}, "|")
}

func maskTokenPreview(tok string) string {
	if len(tok) <= 8 {
		return "••••••••"
	}
	return tok[:4] + "••••" + tok[len(tok)-4:]
}

func randomBase64URL(byteLen int) (string, error) {
	buf := make([]byte, byteLen)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(buf), nil
}

func pkceS256Challenge(verifier string) string {
	sum := sha256.Sum256([]byte(verifier))
	return base64.RawURLEncoding.EncodeToString(sum[:])
}

func buildOAuth2HTTPClient(rt RuntimeEnvironment) (*http.Client, error) {
	transport := &http.Transport{
		TLSClientConfig: &tls.Config{InsecureSkipVerify: rt.AllowInsecureTls},
	}
	if strings.TrimSpace(rt.ProxyURL) != "" {
		proxyURL, err := url.Parse(normalizeHTTPURL(rt.ProxyURL))
		if err != nil {
			return nil, fmt.Errorf("invalid proxy URL: %w", err)
		}
		transport.Proxy = http.ProxyURL(proxyURL)
	}
	return &http.Client{
		Transport: transport,
		Timeout:   30 * time.Second,
	}, nil
}

type oauth2TokenResponse struct {
	AccessToken      string `json:"access_token"`
	TokenType        string `json:"token_type"`
	ExpiresIn        any    `json:"expires_in"`
	RefreshToken     string `json:"refresh_token"`
	Scope            string `json:"scope"`
	Error            string `json:"error"`
	ErrorDescription string `json:"error_description"`
}

func parseExpiresIn(raw any) int {
	switch v := raw.(type) {
	case float64:
		if v > 0 {
			return int(v)
		}
	case int:
		if v > 0 {
			return v
		}
	case string:
		var n int
		if _, err := fmt.Sscanf(strings.TrimSpace(v), "%d", &n); err == nil && n > 0 {
			return n
		}
	}
	return 0
}

func exchangeOAuth2Token(
	ctx context.Context,
	tokenURL string,
	form url.Values,
	clientID string,
	clientSecret string,
	clientAuth string,
	rt RuntimeEnvironment,
) (oauth2CachedToken, error) {
	normTokenURL := normalizeHTTPURL(tokenURL)
	parsed, err := url.Parse(normTokenURL)
	if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") {
		return oauth2CachedToken{}, errors.New("OAuth 2.0 Token URL must be a valid http:// or https:// address.")
	}

	useHeaderAuth := strings.EqualFold(strings.TrimSpace(clientAuth), "header")
	if !useHeaderAuth {
		if strings.TrimSpace(clientID) != "" {
			form.Set("client_id", clientID)
		}
		if clientSecret != "" {
			form.Set("client_secret", clientSecret)
		}
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, parsed.String(), strings.NewReader(form.Encode()))
	if err != nil {
		return oauth2CachedToken{}, err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.Header.Set("Accept", "application/json")
	if useHeaderAuth && strings.TrimSpace(clientID) != "" {
		creds := base64.StdEncoding.EncodeToString([]byte(clientID + ":" + clientSecret))
		req.Header.Set("Authorization", "Basic "+creds)
	}

	client, err := buildOAuth2HTTPClient(rt)
	if err != nil {
		return oauth2CachedToken{}, err
	}
	resp, err := client.Do(req)
	if err != nil {
		return oauth2CachedToken{}, fmt.Errorf("OAuth 2.0 token request failed: %w", err)
	}
	defer resp.Body.Close()

	bodyBytes, err := io.ReadAll(io.LimitReader(resp.Body, 1024*1024))
	if err != nil {
		return oauth2CachedToken{}, err
	}

	var parsedResp oauth2TokenResponse
	_ = json.Unmarshal(bodyBytes, &parsedResp)

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		detail := strings.TrimSpace(parsedResp.ErrorDescription)
		if detail == "" {
			detail = strings.TrimSpace(parsedResp.Error)
		}
		if detail == "" {
			detail = strings.TrimSpace(string(bodyBytes))
			if len(detail) > 200 {
				detail = detail[:200] + "…"
			}
		}
		return oauth2CachedToken{}, fmt.Errorf("OAuth 2.0 token endpoint returned HTTP %d: %s", resp.StatusCode, detail)
	}

	if parsedResp.Error != "" && parsedResp.AccessToken == "" {
		msg := parsedResp.Error
		if parsedResp.ErrorDescription != "" {
			msg += ": " + parsedResp.ErrorDescription
		}
		return oauth2CachedToken{}, errors.New("OAuth 2.0 error: " + msg)
	}
	if strings.TrimSpace(parsedResp.AccessToken) == "" {
		return oauth2CachedToken{}, errors.New("OAuth 2.0 token response did not include access_token.")
	}

	expiresIn := parseExpiresIn(parsedResp.ExpiresIn)
	var expiresAt time.Time
	if expiresIn > 0 {
		expiresAt = time.Now().Add(time.Duration(expiresIn) * time.Second)
	}
	tokenType := strings.TrimSpace(parsedResp.TokenType)
	if tokenType == "" {
		tokenType = "Bearer"
	}

	return oauth2CachedToken{
		AccessToken:  parsedResp.AccessToken,
		RefreshToken: parsedResp.RefreshToken,
		TokenType:    tokenType,
		Scope:        parsedResp.Scope,
		ExpiresIn:    expiresIn,
		ExpiresAt:    expiresAt,
	}, nil
}

func resolveOAuth2ConfigVars(auth AuthConfig, vars map[string]string) (tokenURL, authURL, redirectURI, clientID, scope, audience string, err error) {
	if tokenURL, err = interpolateVariables(auth.TokenURL, vars); err != nil {
		return
	}
	if auth.AuthURL != "" {
		if authURL, err = interpolateVariables(auth.AuthURL, vars); err != nil {
			return
		}
	}
	rawRedirect := strings.TrimSpace(auth.RedirectURI)
	if rawRedirect == "" {
		rawRedirect = defaultOAuth2RedirectURI
	}
	if redirectURI, err = interpolateVariables(rawRedirect, vars); err != nil {
		return
	}
	if clientID, err = interpolateVariables(auth.ClientID, vars); err != nil {
		return
	}
	if auth.Scope != "" {
		if scope, err = interpolateVariables(auth.Scope, vars); err != nil {
			return
		}
	}
	if auth.Audience != "" {
		if audience, err = interpolateVariables(auth.Audience, vars); err != nil {
			return
		}
	}
	return
}

func fetchOAuth2ClientCredentials(
	ctx context.Context,
	auth AuthConfig,
	vars map[string]string,
	rt RuntimeEnvironment,
) (oauth2CachedToken, error) {
	tokenURL, _, _, clientID, scope, audience, err := resolveOAuth2ConfigVars(auth, vars)
	if err != nil {
		return oauth2CachedToken{}, err
	}
	if strings.TrimSpace(tokenURL) == "" {
		return oauth2CachedToken{}, errors.New("OAuth 2.0 Token URL is required.")
	}
	if strings.TrimSpace(clientID) == "" {
		return oauth2CachedToken{}, errors.New("OAuth 2.0 Client ID is required.")
	}
	clientSecret := ""
	if strings.TrimSpace(auth.ClientSecretID) != "" {
		clientSecret = rt.SecretsByID[auth.ClientSecretID]
		if clientSecret == "" {
			return oauth2CachedToken{}, errors.New("The selected OAuth 2.0 client secret is missing or empty.")
		}
	}

	form := url.Values{}
	form.Set("grant_type", "client_credentials")
	if strings.TrimSpace(scope) != "" {
		form.Set("scope", strings.TrimSpace(scope))
	}
	if strings.TrimSpace(audience) != "" {
		form.Set("audience", strings.TrimSpace(audience))
	}

	tok, err := exchangeOAuth2Token(ctx, tokenURL, form, clientID, clientSecret, auth.ClientAuth, rt)
	if err != nil {
		return oauth2CachedToken{}, err
	}
	cacheKey := oauth2CacheKey("client_credentials", tokenURL, clientID, scope, audience)
	oauth2Cache.mu.Lock()
	oauth2Cache.items[cacheKey] = tok
	oauth2Cache.mu.Unlock()
	return tok, nil
}

func fetchOAuth2AuthCodePKCE(
	ctx context.Context,
	auth AuthConfig,
	vars map[string]string,
	rt RuntimeEnvironment,
	openBrowser func(string),
) (oauth2CachedToken, error) {
	tokenURL, authURL, redirectURI, clientID, scope, audience, err := resolveOAuth2ConfigVars(auth, vars)
	if err != nil {
		return oauth2CachedToken{}, err
	}
	if strings.TrimSpace(authURL) == "" {
		return oauth2CachedToken{}, errors.New("OAuth 2.0 Authorization URL is required for PKCE.")
	}
	if strings.TrimSpace(tokenURL) == "" {
		return oauth2CachedToken{}, errors.New("OAuth 2.0 Token URL is required for PKCE.")
	}
	if strings.TrimSpace(clientID) == "" {
		return oauth2CachedToken{}, errors.New("OAuth 2.0 Client ID is required for PKCE.")
	}

	parsedAuthURL, err := url.Parse(normalizeHTTPURL(authURL))
	if err != nil || (parsedAuthURL.Scheme != "http" && parsedAuthURL.Scheme != "https") {
		return oauth2CachedToken{}, errors.New("OAuth 2.0 Authorization URL must be a valid http:// or https:// address.")
	}

	parsedRedirect, err := url.Parse(normalizeHTTPURL(redirectURI))
	if err != nil || parsedRedirect.Scheme != "http" {
		return oauth2CachedToken{}, errors.New("OAuth 2.0 PKCE Redirect URI must be a local http://127.0.0.1:<port>/path address.")
	}
	host := parsedRedirect.Hostname()
	if host != "127.0.0.1" && host != "localhost" {
		return oauth2CachedToken{}, errors.New("OAuth 2.0 PKCE Redirect URI must bind to 127.0.0.1 or localhost.")
	}
	listenAddr := parsedRedirect.Host
	if !strings.Contains(listenAddr, ":") {
		listenAddr += ":80"
	}
	callbackPath := parsedRedirect.Path
	if callbackPath == "" {
		callbackPath = "/oauth/callback"
	}

	verifier, err := randomBase64URL(32)
	if err != nil {
		return oauth2CachedToken{}, err
	}
	state, err := randomBase64URL(16)
	if err != nil {
		return oauth2CachedToken{}, err
	}
	challenge := pkceS256Challenge(verifier)

	listener, err := net.Listen("tcp", listenAddr)
	if err != nil {
		return oauth2CachedToken{}, fmt.Errorf("failed to start local OAuth callback listener on %s: %w", listenAddr, err)
	}
	defer listener.Close()

	// If port 0 was requested, update redirectURI with the actual bound port.
	actualRedirect := parsedRedirect.String()
	if strings.HasSuffix(listenAddr, ":0") {
		if tcpAddr, ok := listener.Addr().(*net.TCPAddr); ok {
			uCopy := *parsedRedirect
			uCopy.Host = fmt.Sprintf("%s:%d", host, tcpAddr.Port)
			actualRedirect = uCopy.String()
		}
	}

	type callbackOutcome struct {
		code string
		err  error
	}
	resultCh := make(chan callbackOutcome, 1)

	mux := http.NewServeMux()
	mux.HandleFunc(callbackPath, func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		if q.Get("error") != "" {
			errMsg := q.Get("error")
			if desc := q.Get("error_description"); desc != "" {
				errMsg += ": " + desc
			}
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			w.WriteHeader(http.StatusBadRequest)
			_, _ = w.Write([]byte("<!doctype html><html><body style='font-family:sans-serif;padding:32px'><h2>Authorization failed</h2><p>You can close this tab and return to Perseid.</p></body></html>"))
			select {
			case resultCh <- callbackOutcome{err: errors.New("OAuth 2.0 provider returned error: " + errMsg)}:
			default:
			}
			return
		}
		if q.Get("state") != state {
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			w.WriteHeader(http.StatusBadRequest)
			_, _ = w.Write([]byte("<!doctype html><html><body style='font-family:sans-serif;padding:32px'><h2>Invalid OAuth state</h2><p>Please retry authorization from Perseid.</p></body></html>"))
			select {
			case resultCh <- callbackOutcome{err: errors.New("OAuth 2.0 state mismatch on callback.")}:
			default:
			}
			return
		}
		code := strings.TrimSpace(q.Get("code"))
		if code == "" {
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			w.WriteHeader(http.StatusBadRequest)
			_, _ = w.Write([]byte("<!doctype html><html><body style='font-family:sans-serif;padding:32px'><h2>Missing authorization code</h2></body></html>"))
			select {
			case resultCh <- callbackOutcome{err: errors.New("OAuth 2.0 callback did not include an authorization code.")}:
			default:
			}
			return
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = w.Write([]byte("<!doctype html><html><body style='font-family:sans-serif;padding:32px'><h2>Authorization complete</h2><p>Token exchange started. You can close this tab and return to Perseid.</p></body></html>"))
		select {
		case resultCh <- callbackOutcome{code: code}:
		default:
		}
	})

	srv := &http.Server{Handler: mux}
	go func() {
		_ = srv.Serve(listener)
	}()
	defer func() {
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = srv.Shutdown(shutdownCtx)
	}()

	authQuery := parsedAuthURL.Query()
	authQuery.Set("response_type", "code")
	authQuery.Set("client_id", clientID)
	authQuery.Set("redirect_uri", actualRedirect)
	authQuery.Set("state", state)
	authQuery.Set("code_challenge", challenge)
	authQuery.Set("code_challenge_method", "S256")
	if strings.TrimSpace(scope) != "" {
		authQuery.Set("scope", strings.TrimSpace(scope))
	}
	if strings.TrimSpace(audience) != "" {
		authQuery.Set("audience", strings.TrimSpace(audience))
	}
	parsedAuthURL.RawQuery = authQuery.Encode()

	if openBrowser != nil {
		openBrowser(parsedAuthURL.String())
	}

	waitCtx, cancelWait := context.WithTimeout(ctx, 2*time.Minute)
	defer cancelWait()

	var outcome callbackOutcome
	select {
	case outcome = <-resultCh:
	case <-waitCtx.Done():
		return oauth2CachedToken{}, errors.New("Timed out waiting for OAuth 2.0 browser callback.")
	}
	if outcome.err != nil {
		return oauth2CachedToken{}, outcome.err
	}

	clientSecret := ""
	if strings.TrimSpace(auth.ClientSecretID) != "" {
		clientSecret = rt.SecretsByID[auth.ClientSecretID]
	}

	form := url.Values{}
	form.Set("grant_type", "authorization_code")
	form.Set("code", outcome.code)
	form.Set("redirect_uri", actualRedirect)
	form.Set("code_verifier", verifier)

	tok, err := exchangeOAuth2Token(ctx, tokenURL, form, clientID, clientSecret, auth.ClientAuth, rt)
	if err != nil {
		return oauth2CachedToken{}, err
	}
	cacheKey := oauth2CacheKey("authorization_code_pkce", tokenURL, clientID, scope, audience)
	oauth2Cache.mu.Lock()
	oauth2Cache.items[cacheKey] = tok
	oauth2Cache.mu.Unlock()
	return tok, nil
}

func ResolveOAuth2Token(
	ctx context.Context,
	auth AuthConfig,
	vars map[string]string,
	rt RuntimeEnvironment,
) (prefix string, accessToken string, err error) {
	prefix = strings.TrimSpace(auth.HeaderPrefix)
	if prefix == "" {
		prefix = "Bearer"
	}
	grantType := strings.TrimSpace(auth.GrantType)
	if grantType == "" {
		grantType = "client_credentials"
	}

	tokenURL, _, _, clientID, scope, audience, err := resolveOAuth2ConfigVars(auth, vars)
	if err != nil {
		return "", "", err
	}
	cacheKey := oauth2CacheKey(grantType, tokenURL, clientID, scope, audience)

	oauth2Cache.mu.RLock()
	cached, exists := oauth2Cache.items[cacheKey]
	oauth2Cache.mu.RUnlock()

	if exists && cached.AccessToken != "" {
		if cached.ExpiresAt.IsZero() || time.Now().Add(30*time.Second).Before(cached.ExpiresAt) {
			return prefix, cached.AccessToken, nil
		}
		// Attempt automatic refresh when refresh_token is available.
		if cached.RefreshToken != "" && strings.TrimSpace(tokenURL) != "" {
			clientSecret := ""
			if strings.TrimSpace(auth.ClientSecretID) != "" {
				clientSecret = rt.SecretsByID[auth.ClientSecretID]
			}
			form := url.Values{}
			form.Set("grant_type", "refresh_token")
			form.Set("refresh_token", cached.RefreshToken)
			if refreshed, refErr := exchangeOAuth2Token(ctx, tokenURL, form, clientID, clientSecret, auth.ClientAuth, rt); refErr == nil {
				if refreshed.RefreshToken == "" {
					refreshed.RefreshToken = cached.RefreshToken
				}
				oauth2Cache.mu.Lock()
				oauth2Cache.items[cacheKey] = refreshed
				oauth2Cache.mu.Unlock()
				return prefix, refreshed.AccessToken, nil
			}
		}
	}

	if grantType == "client_credentials" {
		tok, fetchErr := fetchOAuth2ClientCredentials(ctx, auth, vars, rt)
		if fetchErr != nil {
			return "", "", fetchErr
		}
		return prefix, tok.AccessToken, nil
	}

	// PKCE fallback to optional manually stored token secret if provided
	if strings.TrimSpace(auth.TokenSecretID) != "" {
		if stored := rt.SecretsByID[auth.TokenSecretID]; stored != "" {
			return prefix, stored, nil
		}
	}

	return "", "", errors.New("OAuth 2.0 PKCE access token is not cached yet. Click 'Authorize in browser (PKCE)' in the Auth tab first.")
}

func FetchOAuth2TokenInteractive(
	ctx context.Context,
	auth AuthConfig,
	rt RuntimeEnvironment,
	openBrowser func(string),
) FetchOAuth2TokenResult {
	grantType := strings.TrimSpace(auth.GrantType)
	if grantType == "" {
		grantType = "client_credentials"
	}
	var tok oauth2CachedToken
	var err error
	if grantType == "authorization_code_pkce" {
		tok, err = fetchOAuth2AuthCodePKCE(ctx, auth, rt.Variables, rt, openBrowser)
	} else {
		tok, err = fetchOAuth2ClientCredentials(ctx, auth, rt.Variables, rt)
	}
	if err != nil {
		return FetchOAuth2TokenResult{OK: false, Error: RedactSecrets(err.Error(), rt.SecretValues)}
	}
	expiresAt := ""
	if !tok.ExpiresAt.IsZero() {
		expiresAt = tok.ExpiresAt.UTC().Format(time.RFC3339)
	}
	return FetchOAuth2TokenResult{
		OK:                 true,
		TokenType:          tok.TokenType,
		Scope:              tok.Scope,
		ExpiresIn:          tok.ExpiresIn,
		ExpiresAt:          expiresAt,
		HasRefreshToken:    tok.RefreshToken != "",
		AccessTokenPreview: maskTokenPreview(tok.AccessToken),
	}
}
