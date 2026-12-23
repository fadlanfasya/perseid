package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

const (
	gitLocalTimeout  = 10 * time.Second
	gitRemoteTimeout = 35 * time.Second
)

func isGitBinaryAvailable() bool {
	_, err := exec.LookPath("git")
	return err == nil
}

func runGitCommand(ctx context.Context, dir string, args ...string) (string, string, error) {
	fullArgs := append([]string{"-C", dir, "-c", "core.quotepath=false"}, args...)
	cmd := exec.CommandContext(ctx, "git", fullArgs...)
	hideCmdWindow(cmd)
	cmd.Env = append(os.Environ(),
		"GIT_TERMINAL_PROMPT=0",
		"GCM_INTERACTIVE=never",
	)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	err := cmd.Run()
	if errors.Is(ctx.Err(), context.DeadlineExceeded) {
		return stdout.String(), stderr.String(), errors.New("Git command timed out. Check your network connection or run it in a terminal if authentication is required.")
	}
	return stdout.String(), stderr.String(), err
}

func combineGitOutput(stdout, stderr string) string {
	a := strings.TrimSpace(stdout)
	b := strings.TrimSpace(stderr)
	if a != "" && b != "" {
		return a + "\n" + b
	}
	if b != "" {
		return b
	}
	return a
}

func formatGitError(action, stdout, stderr string, err error) string {
	detail := strings.TrimSpace(stderr)
	if detail == "" {
		detail = strings.TrimSpace(stdout)
	}
	if detail == "" && err != nil {
		detail = err.Error()
	}
	lower := strings.ToLower(detail)
	switch {
	case strings.Contains(lower, "not possible to fast-forward"),
		strings.Contains(lower, "diverging branches"):
		return "Cannot fast-forward pull because local and remote branches diverged. Open Terminal to rebase or merge safely."
	case strings.Contains(lower, "would be overwritten by merge"),
		strings.Contains(lower, "local changes to the following files would be overwritten"):
		return "Pull stopped to protect uncommitted local changes. Commit or stash them first, then pull again."
	case strings.Contains(lower, "could not read username"),
		strings.Contains(lower, "authentication failed"),
		strings.Contains(lower, "permission denied (publickey)"),
		strings.Contains(lower, "terminal prompts disabled"):
		return fmt.Sprintf("%s requires Git authentication. Run it once in Terminal to sign in or unlock your SSH key.", action)
	case strings.Contains(lower, "please tell me who you are"),
		strings.Contains(lower, "author identity unknown"):
		return "Git author identity is not configured. Set user.name and user.email in Terminal first."
	case strings.Contains(lower, "non-fast-forward"),
		strings.Contains(lower, "fetch first"),
		strings.Contains(lower, "Updates were rejected"):
		return "Remote has newer commits. Pull first before pushing."
	default:
		if detail != "" {
			return detail
		}
		return fmt.Sprintf("%s failed.", action)
	}
}

func unquotePorcelainPath(raw string) string {
	s := strings.TrimSpace(raw)
	if len(s) >= 2 && s[0] == '"' && s[len(s)-1] == '"' {
		if unq, err := strconv.Unquote(s); err == nil {
			return unq
		}
	}
	return s
}

func parsePorcelainEntry(line string, repoPrefix string) (GitFileChange, bool) {
	if len(line) < 4 {
		return GitFileChange{}, false
	}
	x := line[0]
	y := line[1]
	rawPath := line[3:]

	// Handle rename/copy syntax: "old/path -> new/path"
	if x == 'R' || x == 'C' || y == 'R' || y == 'C' {
		if idx := strings.LastIndex(rawPath, " -> "); idx >= 0 {
			rawPath = rawPath[idx+4:]
		}
	}
	cleanPath := filepath.ToSlash(unquotePorcelainPath(rawPath))
	if repoPrefix != "" && strings.HasPrefix(cleanPath, repoPrefix) {
		cleanPath = strings.TrimPrefix(cleanPath, repoPrefix)
	}
	cleanPath = strings.TrimPrefix(cleanPath, "./")
	if cleanPath == "" {
		return GitFileChange{}, false
	}

	status := "M"
	label := "Modified"
	staged := x != ' ' && x != '?'

	switch {
	case x == 'U' || y == 'U' || (x == 'A' && y == 'A') || (x == 'D' && y == 'D'):
		status = "U"
		label = "Conflict"
	case x == '?' && y == '?':
		status = "?"
		label = "Untracked"
		staged = false
	case x == 'D' || y == 'D':
		status = "D"
		label = "Deleted"
	case x == 'R' || y == 'R':
		status = "R"
		label = "Renamed"
	case x == 'A' || y == 'A':
		status = "A"
		label = "Added"
	default:
		status = "M"
		label = "Modified"
	}

	return GitFileChange{
		Path:   cleanPath,
		Status: status,
		Label:  label,
		Staged: staged,
	}, true
}

func parseScopedChanges(porcelainOut string, repoPrefix string) ([]GitFileChange, bool) {
	trimmed := strings.TrimRight(strings.ReplaceAll(porcelainOut, "\r\n", "\n"), "\n")
	if trimmed == "" {
		return []GitFileChange{}, false
	}
	lines := strings.Split(trimmed, "\n")
	changes := make([]GitFileChange, 0, len(lines))
	hasConflicts := false
	for _, line := range lines {
		item, ok := parsePorcelainEntry(line, repoPrefix)
		if !ok {
			continue
		}
		if item.Status == "U" {
			hasConflicts = true
		}
		changes = append(changes, item)
	}
	return changes, hasConflicts
}

func countOtherRepoChanges(repoWidePorcelain string, repoPrefix string) int {
	if repoPrefix == "" {
		return 0
	}
	trimmed := strings.TrimRight(strings.ReplaceAll(repoWidePorcelain, "\r\n", "\n"), "\n")
	if trimmed == "" {
		return 0
	}
	count := 0
	for _, line := range strings.Split(trimmed, "\n") {
		if len(line) < 4 {
			continue
		}
		rawPath := line[3:]
		if idx := strings.LastIndex(rawPath, " -> "); idx >= 0 {
			rawPath = rawPath[idx+4:]
		}
		cleanPath := filepath.ToSlash(unquotePorcelainPath(rawPath))
		if !strings.HasPrefix(cleanPath, repoPrefix) {
			count++
		}
	}
	return count
}

func inspectGitSyncStatus(folderPath string, doFetch bool) GitSyncStatus {
	abs, _ := filepath.Abs(folderPath)
	status := GitSyncStatus{
		IsFolderMode: true,
		FolderPath:   abs,
		GitAvailable: isGitBinaryAvailable(),
		Changes:      []GitFileChange{},
	}
	if !status.GitAvailable {
		status.Error = "Git CLI was not found on PATH."
		return status
	}

	ctx, cancel := context.WithTimeout(context.Background(), gitLocalTimeout)
	defer cancel()

	topOut, _, err := runGitCommand(ctx, abs, "rev-parse", "--show-toplevel")
	if err != nil {
		return status
	}
	status.IsGitRepo = true
	status.RepoRoot = filepath.Clean(strings.TrimSpace(topOut))

	prefixOut, _, _ := runGitCommand(ctx, abs, "rev-parse", "--show-prefix")
	repoPrefix := filepath.ToSlash(strings.TrimSpace(prefixOut))
	if repoPrefix != "" && !strings.HasSuffix(repoPrefix, "/") {
		repoPrefix += "/"
	}

	remotesOut, _, _ := runGitCommand(ctx, abs, "remote")
	remotes := splitNonEmptyLines(remotesOut)
	status.HasRemote = len(remotes) > 0

	if doFetch && status.HasRemote {
		fctx, fcancel := context.WithTimeout(context.Background(), gitRemoteTimeout)
		fOut, fErr, err := runGitCommand(fctx, abs, "fetch", "--quiet")
		fcancel()
		if err != nil {
			status.Error = formatGitError("Fetch", fOut, fErr, err)
		}
	}

	if symOut, _, err := runGitCommand(ctx, abs, "symbolic-ref", "--short", "HEAD"); err == nil && strings.TrimSpace(symOut) != "" {
		status.Branch = strings.TrimSpace(symOut)
	} else if revOut, _, err := runGitCommand(ctx, abs, "rev-parse", "--abbrev-ref", "HEAD"); err == nil {
		status.Branch = strings.TrimSpace(revOut)
	}

	if upOut, _, err := runGitCommand(ctx, abs, "rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"); err == nil {
		status.Upstream = strings.TrimSpace(upOut)
	}

	if status.Upstream != "" {
		if lrOut, _, err := runGitCommand(ctx, abs, "rev-list", "--left-right", "--count", "HEAD...@{u}"); err == nil {
			parts := strings.Fields(strings.TrimSpace(lrOut))
			if len(parts) == 2 {
				status.Ahead, _ = strconv.Atoi(parts[0])
				status.Behind, _ = strconv.Atoi(parts[1])
			}
		}
	}

	if logOut, _, err := runGitCommand(ctx, abs, "log", "-1", "--format=%h\x1f%s"); err == nil {
		trimmedLog := strings.TrimSpace(logOut)
		if parts := strings.SplitN(trimmedLog, "\x1f", 2); len(parts) == 2 {
			status.LastCommitHash = parts[0]
			status.LastCommitSubject = parts[1]
		}
	}

	if stOut, _, err := runGitCommand(ctx, abs, "status", "--porcelain=v1", "-uall", "--", "."); err == nil {
		status.Changes, status.HasConflicts = parseScopedChanges(stOut, repoPrefix)
	}

	if repoPrefix != "" {
		if allOut, _, err := runGitCommand(ctx, abs, "status", "--porcelain=v1", "-uall"); err == nil {
			status.OtherRepoChangesCount = countOtherRepoChanges(allOut, repoPrefix)
		}
	}

	return status
}

func splitNonEmptyLines(raw string) []string {
	lines := strings.Split(strings.ReplaceAll(raw, "\r\n", "\n"), "\n")
	out := make([]string, 0, len(lines))
	for _, l := range lines {
		t := strings.TrimSpace(l)
		if t != "" {
			out = append(out, t)
		}
	}
	return out
}

func pickDefaultRemote(dir string) string {
	ctx, cancel := context.WithTimeout(context.Background(), gitLocalTimeout)
	defer cancel()
	out, _, err := runGitCommand(ctx, dir, "remote")
	if err != nil {
		return ""
	}
	remotes := splitNonEmptyLines(out)
	for _, r := range remotes {
		if r == "origin" {
			return "origin"
		}
	}
	if len(remotes) > 0 {
		return remotes[0]
	}
	return ""
}

func sanitizeRelativePaths(paths []string) ([]string, error) {
	if len(paths) == 0 {
		return []string{"."}, nil
	}
	seen := map[string]bool{}
	clean := make([]string, 0, len(paths))
	for _, raw := range paths {
		p := filepath.ToSlash(filepath.Clean(strings.TrimSpace(raw)))
		if p == "" || p == "." {
			return []string{"."}, nil
		}
		if p == ".." || strings.HasPrefix(p, "../") || strings.HasPrefix(p, "/") || strings.Contains(p, ":") {
			return nil, fmt.Errorf("invalid workspace file path: %s", raw)
		}
		if !seen[p] {
			seen[p] = true
			clean = append(clean, p)
		}
	}
	if len(clean) == 0 {
		return []string{"."}, nil
	}
	return clean, nil
}

func (wm *WorkspaceManager) activeGitFolder() (string, error) {
	wm.mu.Lock()
	mode := wm.config.Mode
	folder := wm.config.FolderPath
	wm.mu.Unlock()
	if mode != "folder" || strings.TrimSpace(folder) == "" {
		return "", errors.New("switch to a Git-native YAML folder workspace first")
	}
	return filepath.Abs(folder)
}

func (wm *WorkspaceManager) GetGitSyncStatus(fetch bool) GitSyncStatus {
	folder, err := wm.activeGitFolder()
	if err != nil {
		return GitSyncStatus{
			IsFolderMode: false,
			GitAvailable: isGitBinaryAvailable(),
			Changes:      []GitFileChange{},
		}
	}
	return inspectGitSyncStatus(folder, fetch)
}

func (wm *WorkspaceManager) GitPull() GitActionResult {
	folder, err := wm.activeGitFolder()
	if err != nil {
		return GitActionResult{
			OK:     false,
			Error:  err.Error(),
			Status: wm.GetGitSyncStatus(false),
		}
	}
	pre := inspectGitSyncStatus(folder, false)
	if !pre.GitAvailable || !pre.IsGitRepo {
		msg := pre.Error
		if msg == "" {
			msg = "The linked workspace folder is not inside a Git repository."
		}
		return GitActionResult{OK: false, Error: msg, Status: pre}
	}
	if pre.HasConflicts {
		return GitActionResult{
			OK:     false,
			Error:  "Resolve existing Git merge conflicts in Terminal before pulling.",
			Status: pre,
		}
	}
	if pre.Upstream == "" {
		return GitActionResult{
			OK:     false,
			Error:  "No upstream tracking branch is configured. Push this branch once or set an upstream in Terminal.",
			Status: pre,
		}
	}

	ctx, cancel := context.WithTimeout(context.Background(), gitRemoteTimeout)
	stdout, stderr, pullErr := runGitCommand(ctx, folder, "pull", "--ff-only")
	cancel()
	output := combineGitOutput(stdout, stderr)
	if pullErr != nil {
		return GitActionResult{
			OK:     false,
			Error:  formatGitError("Pull", stdout, stderr, pullErr),
			Output: output,
			Status: inspectGitSyncStatus(folder, false),
		}
	}

	ws, loadErr := wm.LoadPublic()
	post := inspectGitSyncStatus(folder, false)
	res := GitActionResult{
		OK:      true,
		Summary: "Pulled latest changes and reloaded workspace.",
		Output:  output,
		Status:  post,
	}
	if strings.Contains(strings.ToLower(output), "already up to date") {
		res.Summary = "Already up to date."
	}
	if loadErr == nil {
		res.Reloaded = &WorkspaceReloadResult{
			Storage:   wm.GetStorageInfo(),
			Workspace: ws,
		}
	}
	return res
}

func (wm *WorkspaceManager) GitCommit(input GitCommitInput) GitActionResult {
	folder, err := wm.activeGitFolder()
	if err != nil {
		return GitActionResult{OK: false, Error: err.Error(), Status: wm.GetGitSyncStatus(false)}
	}
	pre := inspectGitSyncStatus(folder, false)
	if !pre.GitAvailable || !pre.IsGitRepo {
		msg := pre.Error
		if msg == "" {
			msg = "The linked workspace folder is not inside a Git repository."
		}
		return GitActionResult{OK: false, Error: msg, Status: pre}
	}
	if pre.HasConflicts {
		return GitActionResult{
			OK:     false,
			Error:  "Resolve existing Git merge conflicts in Terminal before committing.",
			Status: pre,
		}
	}
	message := strings.TrimSpace(input.Message)
	if message == "" {
		return GitActionResult{OK: false, Error: "Enter a commit message.", Status: pre}
	}
	if len(pre.Changes) == 0 {
		return GitActionResult{OK: false, Error: "No changes in the Perseid folder to commit.", Status: pre}
	}

	targetPaths, err := sanitizeRelativePaths(input.Paths)
	if err != nil {
		return GitActionResult{OK: false, Error: err.Error(), Status: pre}
	}

	ctx, cancel := context.WithTimeout(context.Background(), gitLocalTimeout)
	defer cancel()

	_, _, headErr := runGitCommand(ctx, folder, "rev-parse", "--verify", "HEAD")
	hasHead := headErr == nil

	prefixOut, _, _ := runGitCommand(ctx, folder, "rev-parse", "--show-prefix")
	repoPrefix := filepath.ToSlash(strings.TrimSpace(prefixOut))
	if repoPrefix != "" && !strings.HasSuffix(repoPrefix, "/") {
		repoPrefix += "/"
	}

	// If unborn branch inside a monorepo, ensure no unrelated files outside this folder are already staged.
	if !hasHead && repoPrefix != "" {
		if stagedOut, _, err := runGitCommand(ctx, folder, "diff", "--cached", "--name-only"); err == nil {
			for _, p := range splitNonEmptyLines(stagedOut) {
				if !strings.HasPrefix(filepath.ToSlash(p), repoPrefix) {
					return GitActionResult{
						OK:     false,
						Error:  "This unborn branch already has staged files outside the Perseid folder. Unstage or commit them in Terminal first.",
						Status: pre,
					}
				}
			}
		}
	}

	addArgs := append([]string{"add", "-A", "--"}, targetPaths...)
	if aOut, aErr, err := runGitCommand(ctx, folder, addArgs...); err != nil {
		return GitActionResult{
			OK:     false,
			Error:  formatGitError("Stage", aOut, aErr, err),
			Output: combineGitOutput(aOut, aErr),
			Status: inspectGitSyncStatus(folder, false),
		}
	}

	var commitArgs []string
	if hasHead {
		// --only commits strictly the selected Perseid workspace paths and leaves any other staged monorepo files untouched.
		commitArgs = append([]string{"commit", "--only", "-m", message, "--"}, targetPaths...)
	} else {
		commitArgs = []string{"commit", "-m", message}
	}

	cOut, cErr, commitErr := runGitCommand(ctx, folder, commitArgs...)
	output := combineGitOutput(cOut, cErr)
	if commitErr != nil {
		return GitActionResult{
			OK:     false,
			Error:  formatGitError("Commit", cOut, cErr, commitErr),
			Output: output,
			Status: inspectGitSyncStatus(folder, false),
		}
	}

	hashOut, _, _ := runGitCommand(ctx, folder, "rev-parse", "--short", "HEAD")
	commitHash := strings.TrimSpace(hashOut)

	if !input.Push {
		return GitActionResult{
			OK:         true,
			Summary:    fmt.Sprintf("Committed %s.", commitHash),
			Output:     output,
			CommitHash: commitHash,
			Status:     inspectGitSyncStatus(folder, false),
		}
	}

	pushRes := wm.GitPush()
	pushRes.CommitHash = commitHash
	if !pushRes.OK {
		pushRes.Error = fmt.Sprintf("Committed (%s), but push failed: %s", commitHash, pushRes.Error)
		if output != "" && pushRes.Output != "" {
			pushRes.Output = output + "\n\n" + pushRes.Output
		}
		return pushRes
	}
	pushRes.Summary = fmt.Sprintf("Committed %s and pushed.", commitHash)
	if output != "" && pushRes.Output != "" {
		pushRes.Output = output + "\n" + pushRes.Output
	}
	return pushRes
}

func (wm *WorkspaceManager) GitPush() GitActionResult {
	folder, err := wm.activeGitFolder()
	if err != nil {
		return GitActionResult{OK: false, Error: err.Error(), Status: wm.GetGitSyncStatus(false)}
	}
	pre := inspectGitSyncStatus(folder, false)
	if !pre.GitAvailable || !pre.IsGitRepo {
		msg := pre.Error
		if msg == "" {
			msg = "The linked workspace folder is not inside a Git repository."
		}
		return GitActionResult{OK: false, Error: msg, Status: pre}
	}
	if !pre.HasRemote {
		return GitActionResult{
			OK:     false,
			Error:  "No Git remote is configured for this repository. Add a remote in Terminal first.",
			Status: pre,
		}
	}
	if pre.Branch == "" || pre.Branch == "HEAD" {
		return GitActionResult{
			OK:     false,
			Error:  "Cannot push from a detached HEAD. Checkout a branch in Terminal first.",
			Status: pre,
		}
	}

	var args []string
	if pre.Upstream != "" {
		args = []string{"push"}
	} else {
		remote := pickDefaultRemote(folder)
		if remote == "" {
			return GitActionResult{OK: false, Error: "No Git remote found.", Status: pre}
		}
		args = []string{"push", "-u", remote, pre.Branch}
	}

	ctx, cancel := context.WithTimeout(context.Background(), gitRemoteTimeout)
	stdout, stderr, pushErr := runGitCommand(ctx, folder, args...)
	cancel()
	output := combineGitOutput(stdout, stderr)
	if pushErr != nil {
		return GitActionResult{
			OK:     false,
			Error:  formatGitError("Push", stdout, stderr, pushErr),
			Output: output,
			Status: inspectGitSyncStatus(folder, false),
		}
	}

	post := inspectGitSyncStatus(folder, false)
	summary := "Pushed to remote."
	if post.Upstream != "" {
		summary = fmt.Sprintf("Pushed to %s.", post.Upstream)
	}
	return GitActionResult{
		OK:      true,
		Summary: summary,
		Output:  output,
		Status:  post,
	}
}

func (wm *WorkspaceManager) OpenGitTerminal() OpenTerminalResult {
	folder, err := wm.activeGitFolder()
	if err != nil {
		return OpenTerminalResult{OK: false, Error: err.Error()}
	}
	if err := openFolderTerminal(folder); err != nil {
		return OpenTerminalResult{OK: false, Error: err.Error()}
	}
	return OpenTerminalResult{OK: true}
}
