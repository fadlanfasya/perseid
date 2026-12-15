package main

import (
	"net/http"
	"net/url"
	"sort"
	"strings"
	"sync"
	"time"
)

type storedCookie struct {
	Name      string
	Value     string
	Domain    string
	HostOnly  bool
	Path      string
	Secure    bool
	HttpOnly  bool
	ExpiresAt *time.Time
}

type CookieJar struct {
	mu      sync.Mutex
	cookies map[string]storedCookie
}

func NewCookieJar() *CookieJar {
	return &CookieJar{cookies: map[string]storedCookie{}}
}

func defaultCookiePath(u *url.URL) string {
	p := u.Path
	if p == "" || p == "/" || !strings.HasPrefix(p, "/") {
		return "/"
	}
	idx := strings.LastIndex(p, "/")
	if idx <= 0 {
		return "/"
	}
	return p[:idx]
}

func cookieKey(domain, path, name string) string {
	return strings.ToLower(domain) + "|" + path + "|" + name
}

func (j *CookieJar) pruneExpiredLocked(now time.Time) {
	for k, c := range j.cookies {
		if c.ExpiresAt != nil && !c.ExpiresAt.After(now) {
			delete(j.cookies, k)
		}
	}
}

func (j *CookieJar) CaptureResponseCookies(u *url.URL, headers http.Header) {
	rawList := headers.Values("Set-Cookie")
	if len(rawList) == 0 || u == nil {
		return
	}
	j.mu.Lock()
	defer j.mu.Unlock()
	now := time.Now()
	reqHost := strings.ToLower(u.Hostname())

	resp := &http.Response{Header: http.Header{"Set-Cookie": rawList}}
	for _, c := range resp.Cookies() {
		if c.Name == "" {
			continue
		}
		domain := reqHost
		hostOnly := true
		if c.Domain != "" {
			norm := strings.ToLower(strings.TrimLeft(c.Domain, "."))
			if norm != "" && (reqHost == norm || strings.HasSuffix(reqHost, "."+norm)) {
				domain = norm
				hostOnly = false
			}
		}
		p := c.Path
		if !strings.HasPrefix(p, "/") {
			p = defaultCookiePath(u)
		}
		var exp *time.Time
		if c.MaxAge < 0 {
			t := time.Unix(0, 0)
			exp = &t
		} else if c.MaxAge > 0 {
			t := now.Add(time.Duration(c.MaxAge) * time.Second)
			exp = &t
		} else if !c.Expires.IsZero() {
			t := c.Expires
			exp = &t
		}

		key := cookieKey(domain, p, c.Name)
		if exp != nil && !exp.After(now) {
			delete(j.cookies, key)
			continue
		}
		j.cookies[key] = storedCookie{
			Name:      c.Name,
			Value:     c.Value,
			Domain:    domain,
			HostOnly:  hostOnly,
			Path:      p,
			Secure:    c.Secure,
			HttpOnly:  c.HttpOnly,
			ExpiresAt: exp,
		}
	}
}

func (j *CookieJar) CookieHeaderForURL(u *url.URL) string {
	if u == nil {
		return ""
	}
	j.mu.Lock()
	defer j.mu.Unlock()
	now := time.Now()
	j.pruneExpiredLocked(now)

	host := strings.ToLower(u.Hostname())
	reqPath := u.Path
	if reqPath == "" {
		reqPath = "/"
	}
	isHTTPS := strings.EqualFold(u.Scheme, "https")

	matched := make([]storedCookie, 0)
	for _, c := range j.cookies {
		if c.Secure && !isHTTPS {
			continue
		}
		domMatch := host == c.Domain || (!c.HostOnly && strings.HasSuffix(host, "."+c.Domain))
		if !domMatch {
			continue
		}
		pathMatch := reqPath == c.Path || (strings.HasPrefix(reqPath, c.Path) && (strings.HasSuffix(c.Path, "/") || reqPath[len(c.Path)] == '/'))
		if !pathMatch {
			continue
		}
		matched = append(matched, c)
	}
	if len(matched) == 0 {
		return ""
	}
	sort.Slice(matched, func(i, j int) bool {
		if len(matched[i].Path) != len(matched[j].Path) {
			return len(matched[i].Path) > len(matched[j].Path)
		}
		return matched[i].Name < matched[j].Name
	})
	parts := make([]string, len(matched))
	for i, c := range matched {
		parts[i] = c.Name + "=" + c.Value
	}
	return strings.Join(parts, "; ")
}

func (j *CookieJar) List() []CookieEntry {
	j.mu.Lock()
	defer j.mu.Unlock()
	j.pruneExpiredLocked(time.Now())
	out := make([]CookieEntry, 0, len(j.cookies))
	for _, c := range j.cookies {
		entry := CookieEntry{
			Name:     c.Name,
			Value:    c.Value,
			Domain:   c.Domain,
			Path:     c.Path,
			Secure:   c.Secure,
			HttpOnly: c.HttpOnly,
		}
		if c.ExpiresAt != nil {
			entry.ExpiresAt = c.ExpiresAt.UTC().Format(time.RFC3339)
		}
		out = append(out, entry)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Domain != out[j].Domain {
			return out[i].Domain < out[j].Domain
		}
		return out[i].Name < out[j].Name
	})
	return out
}

func (j *CookieJar) Clear() {
	j.mu.Lock()
	defer j.mu.Unlock()
	j.cookies = map[string]storedCookie{}
}
