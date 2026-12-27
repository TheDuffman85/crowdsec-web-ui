package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

type fakeRunner struct {
	failTest   bool
	failReload bool
	calls      []string
}

func (f *fakeRunner) Run(_ context.Context, name string, args ...string) (string, string, error) {
	f.calls = append(f.calls, name+" "+strings.Join(args, " "))
	if name == "crowdsec" && len(args) > 0 && args[0] == "-t" {
		if f.failTest {
			return "", "invalid yaml syntax", errors.New("exit status 1")
		}
		return "config ok", "", nil
	}
	if name == "systemctl" && len(args) > 0 && args[0] == "reload" {
		if f.failReload {
			return "", "reload failed", errors.New("exit status 1")
		}
		return "", "", nil
	}
	if name == "systemctl" && len(args) > 0 && args[0] == "is-active" {
		return "active\n", "", nil
	}
	if name == "cscli" && len(args) > 0 && args[0] == "version" {
		return "version: v1.6.4\n", "", nil
	}
	if name == "cscli" && len(args) > 1 && args[0] == "hub" && args[1] == "list" {
		return `{"collections":[],"scenarios":[],"parsers":[],"postoverflows":[]}`, "", nil
	}
	return "[]", "", nil
}

func newTestAgent(t *testing.T, runner *fakeRunner) (*Agent, string) {
	t.Helper()
	tmp := t.TempDir()
	cfgDir := filepath.Join(tmp, "crowdsec")
	snapDir := filepath.Join(tmp, "snapshots")
	agent := NewAgent(AgentConfig{
		Token:       "super-secret-test-token-1234567890",
		AllowedIPs:  []string{"127.0.0.1", "192.0.2.1"},
		ConfigDir:   cfgDir,
		SnapshotDir: snapDir,
	}, runner)
	return agent, cfgDir
}

func TestAuthAndIPGuard(t *testing.T) {
	agent, _ := newTestAgent(t, &fakeRunner{})
	h := agent.Handler()

	// Health is unauthenticated
	req := httptest.NewRequest("GET", "/health", nil)
	res := httptest.NewRecorder()
	h.ServeHTTP(res, req)
	if res.Code != http.StatusOK {
		t.Fatalf("expected 200 on /health, got %d", res.Code)
	}

	// Wrong IP rejected
	req = httptest.NewRequest("GET", "/api/v1/status", nil)
	req.RemoteAddr = "198.51.100.5:4444"
	req.Header.Set("Authorization", "Bearer super-secret-test-token-1234567890")
	res = httptest.NewRecorder()
	h.ServeHTTP(res, req)
	if res.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for disallowed IP, got %d", res.Code)
	}

	// Wrong token rejected
	req = httptest.NewRequest("GET", "/api/v1/status", nil)
	req.RemoteAddr = "127.0.0.1:4444"
	req.Header.Set("Authorization", "Bearer wrong-token")
	res = httptest.NewRecorder()
	h.ServeHTTP(res, req)
	if res.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 for wrong token, got %d", res.Code)
	}

	// Valid request succeeds
	req = httptest.NewRequest("GET", "/api/v1/status", nil)
	req.RemoteAddr = "127.0.0.1:4444"
	req.Header.Set("Authorization", "Bearer super-secret-test-token-1234567890")
	res = httptest.NewRecorder()
	h.ServeHTTP(res, req)
	if res.Code != http.StatusOK {
		t.Fatalf("expected 200 on valid status request, got %d: %s", res.Code, res.Body.String())
	}
}

func TestRuleValidationAndRollback(t *testing.T) {
	runner := &fakeRunner{}
	agent, cfgDir := newTestAgent(t, runner)
	h := agent.Handler()

	// Reject path traversal
	if _, _, err := sanitizeRuleTarget(cfgDir, "scenario", "../evil.yaml"); err == nil {
		t.Fatal("expected error for path traversal filename")
	}
	if err := validateHubAction(hubActionRequest{Type: "collections", Name: "--flag"}); err == nil {
		t.Fatal("expected error for flag injection hub item")
	}

	// Write valid rule
	body, _ := json.Marshal(map[string]any{
		"kind":     "scenario",
		"filename": "proxmox-bruteforce.yaml",
		"content":  "type: leaky\nname: custom/proxmox-bruteforce\n",
	})
	req := httptest.NewRequest("PUT", "/api/v1/rules", bytes.NewReader(body))
	req.RemoteAddr = "127.0.0.1:1234"
	req.Header.Set("Authorization", "Bearer super-secret-test-token-1234567890")
	res := httptest.NewRecorder()
	h.ServeHTTP(res, req)
	if res.Code != http.StatusOK {
		t.Fatalf("expected 200 on rule put, got %d: %s", res.Code, res.Body.String())
	}

	writtenPath := filepath.Join(cfgDir, "scenarios", "custom-proxmox-bruteforce.yaml")
	data, err := os.ReadFile(writtenPath)
	if err != nil || !strings.Contains(string(data), "proxmox-bruteforce") {
		t.Fatalf("expected rule file to be written, err=%v", err)
	}

	// Failing crowdsec -t must roll back to previous content
	runner.failTest = true
	badBody, _ := json.Marshal(map[string]any{
		"kind":     "scenario",
		"filename": "proxmox-bruteforce.yaml",
		"content":  "broken: [yaml",
	})
	req = httptest.NewRequest("PUT", "/api/v1/rules", bytes.NewReader(badBody))
	req.RemoteAddr = "127.0.0.1:1234"
	req.Header.Set("Authorization", "Bearer super-secret-test-token-1234567890")
	res = httptest.NewRecorder()
	h.ServeHTTP(res, req)
	if res.Code != http.StatusUnprocessableEntity {
		t.Fatalf("expected 422 when crowdsec -t fails, got %d", res.Code)
	}
	afterRollback, _ := os.ReadFile(writtenPath)
	if string(afterRollback) != string(data) {
		t.Fatalf("expected rollback to preserve previous content, got %q", string(afterRollback))
	}
}
