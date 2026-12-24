package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	goruntime "runtime"
	"strconv"
	"strings"
	"time"
)

const githubLatestReleaseAPI = "https://api.github.com/repos/fadlanfasya/perseid/releases/latest"

type githubReleaseAsset struct {
	Name               string `json:"name"`
	BrowserDownloadURL string `json:"browser_download_url"`
}

type githubReleasePayload struct {
	TagName     string               `json:"tag_name"`
	Name        string               `json:"name"`
	HTMLURL     string               `json:"html_url"`
	PublishedAt string               `json:"published_at"`
	Body        string               `json:"body"`
	Assets      []githubReleaseAsset `json:"assets"`
}

type parsedSemver struct {
	major int
	minor int
	patch int
	pre   string
}

func parseSemver(raw string) parsedSemver {
	clean := strings.TrimSpace(strings.TrimPrefix(strings.TrimPrefix(raw, "v"), "V"))
	pre := ""
	if idx := strings.IndexByte(clean, '-'); idx >= 0 {
		pre = clean[idx+1:]
		clean = clean[:idx]
	}
	if idx := strings.IndexByte(clean, '+'); idx >= 0 {
		clean = clean[:idx]
	}
	parts := strings.Split(clean, ".")
	var sv parsedSemver
	sv.pre = pre
	if len(parts) > 0 {
		sv.major, _ = strconv.Atoi(parts[0])
	}
	if len(parts) > 1 {
		sv.minor, _ = strconv.Atoi(parts[1])
	}
	if len(parts) > 2 {
		sv.patch, _ = strconv.Atoi(parts[2])
	}
	return sv
}

// compareSemver returns -1 if a < b, 0 if a == b, 1 if a > b.
func compareSemver(a, b string) int {
	sa := parseSemver(a)
	sb := parseSemver(b)
	if sa.major != sb.major {
		if sa.major < sb.major {
			return -1
		}
		return 1
	}
	if sa.minor != sb.minor {
		if sa.minor < sb.minor {
			return -1
		}
		return 1
	}
	if sa.patch != sb.patch {
		if sa.patch < sb.patch {
			return -1
		}
		return 1
	}
	if sa.pre == sb.pre {
		return 0
	}
	// Stable release > prerelease
	if sa.pre == "" {
		return 1
	}
	if sb.pre == "" {
		return -1
	}
	if sa.pre < sb.pre {
		return -1
	}
	return 1
}

func pickPlatformAssetURL(assets []githubReleaseAsset, goos string) string {
	matchExt := func(suffix string, contains string) string {
		for _, a := range assets {
			lower := strings.ToLower(a.Name)
			if strings.HasSuffix(lower, suffix) && (contains == "" || strings.Contains(lower, contains)) {
				return a.BrowserDownloadURL
			}
		}
		return ""
	}

	switch goos {
	case "windows":
		if u := matchExt(".exe", "setup"); u != "" {
			return u
		}
		return matchExt(".exe", "")
	case "darwin":
		if u := matchExt(".dmg", ""); u != "" {
			return u
		}
		return matchExt(".zip", "")
	default:
		if u := matchExt(".appimage", ""); u != "" {
			return u
		}
		return matchExt(".tar.gz", "")
	}
}

func CheckGitHubLatestRelease(
	ctx context.Context,
	apiURL string,
	currentVersion string,
	rt RuntimeEnvironment,
) UpdateCheckResult {
	base := UpdateCheckResult{
		CurrentVersion: currentVersion,
		CheckedAt:      time.Now().UTC().Format(time.RFC3339),
	}
	if strings.TrimSpace(apiURL) == "" {
		apiURL = githubLatestReleaseAPI
	}

	reqCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()

	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, apiURL, nil)
	if err != nil {
		base.Error = err.Error()
		return base
	}
	req.Header.Set("Accept", "application/vnd.github+json")
	req.Header.Set("User-Agent", "perseid-desktop/"+currentVersion)

	client, err := buildOAuth2HTTPClient(rt)
	if err != nil {
		base.Error = err.Error()
		return base
	}
	client.Timeout = 10 * time.Second

	resp, err := client.Do(req)
	if err != nil {
		base.Error = "Unable to reach GitHub Releases (offline or network blocked)."
		return base
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusNotFound {
		base.OK = true
		base.LatestVersion = currentVersion
		base.UpdateAvailable = false
		return base
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		base.Error = fmt.Sprintf("GitHub Releases API returned HTTP %d.", resp.StatusCode)
		return base
	}

	bodyBytes, err := io.ReadAll(io.LimitReader(resp.Body, 512*1024))
	if err != nil {
		base.Error = err.Error()
		return base
	}

	var rel githubReleasePayload
	if err := json.Unmarshal(bodyBytes, &rel); err != nil {
		base.Error = "Invalid GitHub release metadata."
		return base
	}

	latest := strings.TrimPrefix(strings.TrimPrefix(strings.TrimSpace(rel.TagName), "v"), "V")
	if latest == "" {
		latest = currentVersion
	}

	downloadURL := pickPlatformAssetURL(rel.Assets, goruntime.GOOS)
	if downloadURL == "" {
		downloadURL = rel.HTMLURL
	}

	notes := strings.TrimSpace(rel.Body)
	if len(notes) > 1200 {
		notes = notes[:1200] + "…"
	}

	base.OK = true
	base.LatestVersion = latest
	base.UpdateAvailable = compareSemver(currentVersion, latest) < 0
	base.ReleaseName = rel.Name
	base.ReleaseURL = rel.HTMLURL
	base.DownloadURL = downloadURL
	base.PublishedAt = rel.PublishedAt
	base.Notes = notes
	return base
}
