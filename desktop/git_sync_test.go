package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func makeWritableRecursive(root string) {
	_ = filepath.Walk(root, func(p string, info os.FileInfo, err error) error {
		if err != nil || info == nil {
			return nil
		}
		_ = os.Chmod(p, 0o777)
		return nil
	})
}

func makeTempDirWritableCleanup(t *testing.T) string {
	t.Helper()
	dir, err := os.MkdirTemp("", "perseid-git-test-*")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		makeWritableRecursive(dir)
		_ = os.RemoveAll(dir)
	})
	return dir
}

func runGitRaw(dir string, args ...string) (string, error) {
	cmd := exec.Command("git", append([]string{"-C", dir}, args...)...)
	hideCmdWindow(cmd)
	out, err := cmd.CombinedOutput()
	return strings.TrimSpace(string(out)), err
}

func mustRunGit(t *testing.T, dir string, args ...string) string {
	t.Helper()
	out, err := runGitRaw(dir, args...)
	if err != nil {
		t.Fatalf("git %v failed in %s: %v\n%s", args, dir, err, out)
	}
	return out
}

func TestParseScopedPorcelainChanges(t *testing.T) {
	sample := " M api/perseid/perseid.yaml\n" +
		"?? api/perseid/collections/demo/get-health.yaml\n" +
		" D api/perseid/collections/demo/old.yaml\n" +
		"R  api/perseid/collections/a.yaml -> api/perseid/collections/b.yaml\n" +
		"UU api/perseid/environments/prod.yaml\n"

	changes, hasConflicts := parseScopedChanges(sample, "api/perseid/")
	if !hasConflicts {
		t.Fatalf("expected hasConflicts=true")
	}
	if len(changes) != 5 {
		t.Fatalf("expected 5 changes, got %d: %+v", len(changes), changes)
	}
	if changes[0].Path != "perseid.yaml" || changes[0].Status != "M" || changes[0].Staged {
		t.Fatalf("unexpected change[0]: %+v", changes[0])
	}
	if changes[1].Path != "collections/demo/get-health.yaml" || changes[1].Status != "?" {
		t.Fatalf("unexpected change[1]: %+v", changes[1])
	}
	if changes[2].Path != "collections/demo/old.yaml" || changes[2].Status != "D" {
		t.Fatalf("unexpected change[2]: %+v", changes[2])
	}
	if changes[3].Path != "collections/b.yaml" || changes[3].Status != "R" || !changes[3].Staged {
		t.Fatalf("unexpected change[3]: %+v", changes[3])
	}
	if changes[4].Path != "environments/prod.yaml" || changes[4].Status != "U" {
		t.Fatalf("unexpected change[4]: %+v", changes[4])
	}
}

func TestGitSyncScopedMonorepoCommitAndSubset(t *testing.T) {
	if !isGitBinaryAvailable() {
		t.Skip("git binary not available")
	}

	tmp := makeTempDirWritableCleanup(t)
	repoA := filepath.Join(tmp, "repo-a")
	userDataA := filepath.Join(tmp, "userdata-a")

	if err := os.MkdirAll(repoA, 0o755); err != nil {
		t.Fatal(err)
	}
	mustRunGit(t, repoA, "init", "-b", "main")
	mustRunGit(t, repoA, "config", "user.name", "Perseid Tester")
	mustRunGit(t, repoA, "config", "user.email", "tester@perseid.local")

	// Initial monorepo commit with backend file
	if err := os.MkdirAll(filepath.Join(repoA, "backend"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repoA, "backend", "server.go"), []byte("package backend\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	mustRunGit(t, repoA, "add", ".")
	mustRunGit(t, repoA, "commit", "-m", "initial backend")

	// Link Perseid workspace to nested subfolder api/perseid
	perseidDirA := filepath.Join(repoA, "api", "perseid")
	if err := os.MkdirAll(perseidDirA, 0o755); err != nil {
		t.Fatal(err)
	}
	wm := NewWorkspaceManager(userDataA)
	if _, err := wm.SwitchStorage(SwitchWorkspaceStorageInput{
		Mode:       "folder",
		FolderPath: perseidDirA,
	}); err != nil {
		t.Fatalf("SwitchStorage failed: %v", err)
	}

	// Stage an UNRELATED backend edit outside Perseid folder
	if err := os.WriteFile(filepath.Join(repoA, "backend", "server.go"), []byte("package backend\n// wip\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	mustRunGit(t, repoA, "add", "backend/server.go")

	// Inspect Git sync status: must only list Perseid folder files and report 1 other repo change
	st := wm.GetGitSyncStatus(false)
	if !st.IsFolderMode || !st.IsGitRepo {
		t.Fatalf("unexpected git status flags: %+v", st)
	}
	if st.Branch != "main" {
		t.Fatalf("expected branch main, got %q", st.Branch)
	}
	if len(st.Changes) == 0 {
		t.Fatalf("expected perseid.yaml change, got none")
	}
	for _, c := range st.Changes {
		if strings.Contains(c.Path, "backend") {
			t.Fatalf("unrelated backend file leaked into scoped changes: %+v", st.Changes)
		}
	}
	if st.OtherRepoChangesCount != 1 {
		t.Fatalf("expected OtherRepoChangesCount=1, got %d", st.OtherRepoChangesCount)
	}

	// Commit strictly the Perseid workspace
	commitRes := wm.GitCommit(GitCommitInput{
		Message: "add perseid workspace",
		Push:    false,
	})
	if !commitRes.OK || commitRes.CommitHash == "" {
		t.Fatalf("GitCommit failed: %+v", commitRes)
	}
	if len(commitRes.Status.Changes) != 0 {
		t.Fatalf("expected clean Perseid folder after commit, got %+v", commitRes.Status.Changes)
	}

	// Verify backend/server.go was NOT committed and is STILL staged in the index!
	committedFiles := mustRunGit(t, repoA, "show", "--pretty=", "--name-only", "HEAD")
	if strings.Contains(committedFiles, "backend/server.go") {
		t.Fatalf("backend/server.go should NOT have been committed! committed files:\n%s", committedFiles)
	}
	stillStaged := mustRunGit(t, repoA, "diff", "--cached", "--name-only")
	if !strings.Contains(stillStaged, "backend/server.go") {
		t.Fatalf("expected backend/server.go to remain staged, got %q", stillStaged)
	}

	// Now create two new files inside Perseid folder and commit only one of them (subset)
	if err := os.WriteFile(filepath.Join(perseidDirA, "a.yaml"), []byte("a: 1\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(perseidDirA, "b.yaml"), []byte("b: 2\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	subRes := wm.GitCommit(GitCommitInput{
		Message: "add only a.yaml",
		Paths:   []string{"a.yaml"},
	})
	if !subRes.OK {
		t.Fatalf("subset GitCommit failed: %+v", subRes)
	}
	if len(subRes.Status.Changes) != 1 || subRes.Status.Changes[0].Path != "b.yaml" {
		t.Fatalf("expected only b.yaml left uncommitted, got %+v", subRes.Status.Changes)
	}

	// Path traversal attempt must be rejected
	badRes := wm.GitCommit(GitCommitInput{
		Message: "bad path",
		Paths:   []string{"../../backend/server.go"},
	})
	if badRes.OK {
		t.Fatalf("expected path traversal commit to fail")
	}
}

func TestGitSyncPushAndPullRoundTrip(t *testing.T) {
	if !isGitBinaryAvailable() {
		t.Skip("git binary not available")
	}

	tmp := makeTempDirWritableCleanup(t)
	bareDir := filepath.Join(tmp, "remote.git")
	repoA := filepath.Join(tmp, "repo-a")
	repoB := filepath.Join(tmp, "repo-b")

	if err := os.MkdirAll(bareDir, 0o755); err != nil {
		t.Fatal(err)
	}
	mustRunGit(t, bareDir, "init", "--bare", "-b", "main")

	if err := os.MkdirAll(repoA, 0o755); err != nil {
		t.Fatal(err)
	}
	mustRunGit(t, repoA, "init", "-b", "main")
	mustRunGit(t, repoA, "config", "user.name", "Perseid Tester")
	mustRunGit(t, repoA, "config", "user.email", "tester@perseid.local")
	mustRunGit(t, repoA, "remote", "add", "origin", bareDir)

	perseidDirA := filepath.Join(repoA, "perseid")
	if err := os.MkdirAll(perseidDirA, 0o755); err != nil {
		t.Fatal(err)
	}
	wm := NewWorkspaceManager(filepath.Join(tmp, "userdata-a"))
	if _, err := wm.SwitchStorage(SwitchWorkspaceStorageInput{
		Mode:       "folder",
		FolderPath: perseidDirA,
	}); err != nil {
		t.Fatalf("SwitchStorage failed: %v", err)
	}

	// Probe whether local git push works in this environment (restricted Windows sandboxes block MSYS2 sh.exe)
	resA := wm.GitCommit(GitCommitInput{Message: "initial workspace", Push: true})
	if !resA.OK && strings.Contains(resA.Output, "NtCreateDirectoryObject") {
		t.Skip("skipping local bare-remote push/pull test: Windows sandbox blocks MSYS2 sh.exe")
	}
	if !resA.OK {
		t.Fatalf("GitCommit+Push failed: %+v", resA)
	}

	mustRunGit(t, tmp, "clone", "-b", "main", bareDir, repoB)
	mustRunGit(t, repoB, "config", "user.name", "Teammate")
	mustRunGit(t, repoB, "config", "user.email", "teammate@perseid.local")

	wmB := NewWorkspaceManager(filepath.Join(tmp, "userdata-b"))
	if _, err := wmB.SwitchStorage(SwitchWorkspaceStorageInput{
		Mode:       "folder",
		FolderPath: filepath.Join(repoB, "perseid"),
	}); err != nil {
		t.Fatalf("SwitchStorage B failed: %v", err)
	}
	wsB, err := wmB.LoadPublic()
	if err != nil {
		t.Fatal(err)
	}
	wsB.Collections = append(wsB.Collections, Collection{
		ID:   "col-remote",
		Name: "Remote Team Collection",
		Requests: []RequestDefinition{
			{
				ID:        "req-remote-1",
				Name:      "Healthcheck",
				Method:    "GET",
				URL:       "https://example.com/health",
				Auth:      AuthConfig{Type: "none"},
				Body:      RequestBody{Type: "none"},
				TimeoutMs: 5000,
			},
		},
	})
	if _, err := wmB.Save(SaveWorkspaceInput{
		Collections:  wsB.Collections,
		Environments: wsB.Environments,
		Sequences:    wsB.Sequences,
		Settings:     wsB.Settings,
	}); err != nil {
		t.Fatal(err)
	}
	resB := wmB.GitCommit(GitCommitInput{Message: "add team healthcheck", Push: true})
	if !resB.OK {
		t.Fatalf("repoB commit+push failed: %+v", resB)
	}

	fetchedA := wm.GetGitSyncStatus(true)
	if fetchedA.Behind != 1 {
		t.Fatalf("expected behind=1 in repoA after fetch, got %d (err=%q)", fetchedA.Behind, fetchedA.Error)
	}
	pullRes := wm.GitPull()
	if !pullRes.OK || pullRes.Reloaded == nil {
		t.Fatalf("GitPull failed: %+v", pullRes)
	}
	foundCol := false
	for _, col := range pullRes.Reloaded.Workspace.Collections {
		if col.ID == "col-remote" {
			foundCol = true
		}
	}
	if !foundCol {
		t.Fatalf("expected pulled collection col-remote in reloaded workspace")
	}
}
