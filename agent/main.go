package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strings"
	"sync"
	"time"
)

var (
	version   = "0.1.0"
	commitSHA = "dev"
	buildDate = "unknown"
)

var (
	hubNamePattern  = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,127}$`)
	ruleFilePattern = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,63}\.ya?ml$`)
	snapshotPattern = regexp.MustCompile(`^[0-9]{8}-[0-9]{6}-[a-z0-9_-]{1,80}$`)
)

type ruleKindSpec struct {
	Subdir string
}

var allowedRuleKinds = map[string]ruleKindSpec{
	"scenario":     {Subdir: "scenarios"},
	"parser":       {Subdir: filepath.Join("parsers", "s02-enrich")},
	"postoverflow": {Subdir: filepath.Join("postoverflows", "s01-whitelist")},
	"acquisition":  {Subdir: "acquis.d"},
}

var allowedHubTypes = map[string]bool{
	"collections":   true,
	"scenarios":     true,
	"parsers":       true,
	"postoverflows": true,
}

type CommandRunner interface {
	Run(ctx context.Context, name string, args ...string) (stdout string, stderr string, err error)
}

type OSCommandRunner struct{}

func (OSCommandRunner) Run(ctx context.Context, name string, args ...string) (string, string, error) {
	cmd := exec.CommandContext(ctx, name, args...)
	var outBuf, errBuf bytes.Buffer
	cmd.Stdout = &outBuf
	cmd.Stderr = &errBuf
	err := cmd.Run()
	return outBuf.String(), errBuf.String(), err
}

type AgentConfig struct {
	ListenAddr         string
	Token              string
	AllowedIPs         []string
	ConfigDir          string
	SnapshotDir        string
	CscliBin           string
	CrowdsecBin        string
	SystemctlBin       string
	AutoUpdate         bool
	AutoUpdateInterval time.Duration
	UpdateRepo         string
	UpdateTag          string
}

type Agent struct {
	cfg       AgentConfig
	runner    CommandRunner
	startedAt time.Time
	mu        sync.Mutex
}

func NewAgent(cfg AgentConfig, runner CommandRunner) *Agent {
	if runner == nil {
		runner = OSCommandRunner{}
	}
	if cfg.ConfigDir == "" {
		cfg.ConfigDir = "/etc/crowdsec"
	}
	if cfg.SnapshotDir == "" {
		cfg.SnapshotDir = "/var/lib/crowdsec-node-agent/snapshots"
	}
	if cfg.CscliBin == "" {
		cfg.CscliBin = "cscli"
	}
	if cfg.CrowdsecBin == "" {
		cfg.CrowdsecBin = "crowdsec"
	}
	if cfg.SystemctlBin == "" {
		cfg.SystemctlBin = "systemctl"
	}
	if cfg.UpdateRepo == "" {
		cfg.UpdateRepo = "TheDuffman85/crowdsec-web-ui"
	}
	if cfg.UpdateTag == "" {
		cfg.UpdateTag = "agent-latest"
	}
	if cfg.AutoUpdateInterval <= 0 {
		cfg.AutoUpdateInterval = time.Hour
	}
	return &Agent{
		cfg:       cfg,
		runner:    runner,
		startedAt: time.Now().UTC(),
	}
}

func (a *Agent) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /health", a.handleHealth)
	mux.HandleFunc("GET /api/v1/status", a.withAuth(a.handleStatus))
	mux.HandleFunc("GET /api/v1/audit", a.withAuth(a.handleAudit))
	mux.HandleFunc("GET /api/v1/hub", a.withAuth(a.handleHubList))
	mux.HandleFunc("POST /api/v1/hub/update", a.withAuth(a.handleHubUpdate))
	mux.HandleFunc("POST /api/v1/hub/upgrade", a.withAuth(a.handleHubUpgrade))
	mux.HandleFunc("POST /api/v1/hub/install", a.withAuth(a.handleHubInstall))
	mux.HandleFunc("POST /api/v1/hub/remove", a.withAuth(a.handleHubRemove))
	mux.HandleFunc("GET /api/v1/rules", a.withAuth(a.handleRulesList))
	mux.HandleFunc("PUT /api/v1/rules", a.withAuth(a.handleRulesPut))
	mux.HandleFunc("DELETE /api/v1/rules", a.withAuth(a.handleRulesDelete))
	mux.HandleFunc("GET /api/v1/profiles", a.withAuth(a.handleProfilesGet))
	mux.HandleFunc("PUT /api/v1/profiles", a.withAuth(a.handleProfilesPut))
	mux.HandleFunc("GET /api/v1/snapshots", a.withAuth(a.handleSnapshotsList))
	mux.HandleFunc("POST /api/v1/snapshots/{id}/restore", a.withAuth(a.handleSnapshotRestore))
	mux.HandleFunc("POST /api/v1/service/reload", a.withAuth(a.handleServiceReload))
	mux.HandleFunc("POST /api/v1/self-update", a.withAuth(a.handleSelfUpdate))
	return mux
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func writeError(w http.ResponseWriter, status int, msg string, detail ...string) {
	body := map[string]any{"error": msg}
	if len(detail) > 0 && strings.TrimSpace(detail[0]) != "" {
		body["detail"] = strings.TrimSpace(detail[0])
	}
	writeJSON(w, status, body)
}

func (a *Agent) checkIP(remoteAddr string) bool {
	if len(a.cfg.AllowedIPs) == 0 {
		return true
	}
	host, _, err := net.SplitHostPort(remoteAddr)
	if err != nil {
		host = remoteAddr
	}
	ip := net.ParseIP(strings.TrimSpace(host))
	if ip == nil {
		return false
	}
	for _, entry := range a.cfg.AllowedIPs {
		entry = strings.TrimSpace(entry)
		if entry == "" {
			continue
		}
		if strings.Contains(entry, "/") {
			if _, cidr, err := net.ParseCIDR(entry); err == nil && cidr.Contains(ip) {
				return true
			}
		} else if allowed := net.ParseIP(entry); allowed != nil && allowed.Equal(ip) {
			return true
		}
	}
	return false
}

func (a *Agent) withAuth(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !a.checkIP(r.RemoteAddr) {
			writeError(w, http.StatusForbidden, "Source IP not allowed")
			return
		}
		header := r.Header.Get("Authorization")
		if !strings.HasPrefix(header, "Bearer ") {
			writeError(w, http.StatusUnauthorized, "Missing Bearer token")
			return
		}
		provided := strings.TrimPrefix(header, "Bearer ")
		if len(a.cfg.Token) < 16 || subtle.ConstantTimeCompare([]byte(provided), []byte(a.cfg.Token)) != 1 {
			writeError(w, http.StatusUnauthorized, "Invalid token")
			return
		}
		next(w, r)
	}
}

func (a *Agent) handleHealth(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"status":     "ok",
		"version":    version,
		"commit":     commitSHA,
		"build_date": buildDate,
	})
}

func (a *Agent) handleStatus(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
	defer cancel()

	hostname, _ := os.Hostname()
	csVersionOut, _, _ := a.runner.Run(ctx, a.cfg.CscliBin, "version")
	csVersion := extractCrowdsecVersion(csVersionOut)

	crowdsecState := a.serviceState(ctx, "crowdsec")
	bouncerState := a.serviceState(ctx, "crowdsec-firewall-bouncer")

	var bouncers json.RawMessage = json.RawMessage("[]")
	if out, _, err := a.runner.Run(ctx, a.cfg.CscliBin, "bouncers", "list", "-o", "json"); err == nil && json.Valid([]byte(out)) {
		bouncers = json.RawMessage(strings.TrimSpace(out))
	}

	var machines json.RawMessage = json.RawMessage("[]")
	if out, _, err := a.runner.Run(ctx, a.cfg.CscliBin, "machines", "list", "-o", "json"); err == nil && json.Valid([]byte(out)) {
		machines = json.RawMessage(strings.TrimSpace(out))
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"hostname":         hostname,
		"agent_version":    version,
		"agent_commit":     commitSHA,
		"os":               runtime.GOOS,
		"arch":             runtime.GOARCH,
		"uptime_seconds":   int64(time.Since(a.startedAt).Seconds()),
		"crowdsec_version": csVersion,
		"services": map[string]string{
			"crowdsec":                  crowdsecState,
			"crowdsec-firewall-bouncer": bouncerState,
		},
		"bouncers": bouncers,
		"machines": machines,
	})
}

func extractCrowdsecVersion(raw string) string {
	for _, line := range strings.Split(raw, "\n") {
		line = strings.TrimSpace(line)
		if strings.HasPrefix(line, "version:") {
			return strings.TrimSpace(strings.TrimPrefix(line, "version:"))
		}
	}
	return strings.TrimSpace(strings.Split(raw, "\n")[0])
}

func (a *Agent) serviceState(ctx context.Context, unit string) string {
	out, _, err := a.runner.Run(ctx, a.cfg.SystemctlBin, "is-active", unit)
	state := strings.TrimSpace(out)
	if state == "" && err != nil {
		return "unknown"
	}
	return state
}

func (a *Agent) handleHubList(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
	defer cancel()

	args := []string{"hub", "list", "-o", "json"}
	if r.URL.Query().Get("all") == "true" || r.URL.Query().Get("all") == "1" {
		args = []string{"hub", "list", "-a", "-o", "json"}
	}
	out, stderr, err := a.runner.Run(ctx, a.cfg.CscliBin, args...)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "Failed to list CrowdSec hub items", stderr)
		return
	}
	if !json.Valid([]byte(out)) {
		writeError(w, http.StatusBadGateway, "Invalid JSON from cscli hub list", out)
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write([]byte(out))
}

type AuditRecommendation struct {
	Type      string `json:"type"`
	Name      string `json:"name"`
	Reason    string `json:"reason"`
	Severity  string `json:"severity"`
	Installed bool   `json:"installed"`
	Detected  string `json:"detected"`
}

type AuditReport struct {
	Hostname         string                `json:"hostname"`
	DetectedServices []string              `json:"detected_services"`
	DetectedDocker   []string              `json:"detected_docker"`
	ListeningPorts   []string              `json:"listening_ports"`
	InstalledCount   int                   `json:"installed_count"`
	MissingCount     int                   `json:"missing_count"`
	Recommendations  []AuditRecommendation `json:"recommendations"`
}

func (a *Agent) handleAudit(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
	defer cancel()

	hostname, _ := os.Hostname()

	// 1. Collect installed collections
	installed := map[string]bool{}
	if out, _, err := a.runner.Run(ctx, a.cfg.CscliBin, "collections", "list", "-o", "json"); err == nil && json.Valid([]byte(out)) {
		var parsed struct {
			Collections []struct {
				Name   string `json:"name"`
				Status string `json:"status"`
			} `json:"collections"`
		}
		if err := json.Unmarshal([]byte(out), &parsed); err == nil {
			for _, c := range parsed.Collections {
				if c.Status == "" || strings.Contains(strings.ToLower(c.Status), "enabled") {
					installed[strings.ToLower(c.Name)] = true
				}
			}
		}
	}

	// 2. Running systemd services
	serviceNames := []string{}
	servicesBlob := ""
	if out, _, err := a.runner.Run(ctx, a.cfg.SystemctlBin, "list-units", "--type=service", "--state=running", "--no-legend", "--no-pager"); err == nil {
		servicesBlob = strings.ToLower(out)
		for _, line := range strings.Split(out, "\n") {
			fields := strings.Fields(line)
			if len(fields) > 0 {
				unit := strings.TrimSuffix(fields[0], ".service")
				if unit != "" {
					serviceNames = append(serviceNames, unit)
				}
			}
		}
	}

	// 3. Running Docker containers (if docker is available)
	dockerNames := []string{}
	dockerBlob := ""
	if out, _, err := a.runner.Run(ctx, "docker", "ps", "--format", "{{.Names}} ({{.Image}})"); err == nil {
		dockerBlob = strings.ToLower(out)
		for _, line := range strings.Split(out, "\n") {
			if trimmed := strings.TrimSpace(line); trimmed != "" {
				dockerNames = append(dockerNames, trimmed)
			}
		}
	}

	// 4. Listening TCP ports via ss
	ports := []string{}
	portsBlob := ""
	if out, _, err := a.runner.Run(ctx, "ss", "-tlnH"); err == nil {
		portsBlob = out
		seenPort := map[string]bool{}
		for _, line := range strings.Split(out, "\n") {
			fields := strings.Fields(line)
			if len(fields) >= 4 {
				addr := fields[3]
				if idx := strings.LastIndex(addr, ":"); idx >= 0 {
					p := addr[idx+1:]
					if p != "" && !seenPort[p] {
						seenPort[p] = true
						ports = append(ports, p)
					}
				}
			}
		}
		sort.Strings(ports)
	}

	combined := servicesBlob + "\n" + dockerBlob
	hasAny := func(needles ...string) string {
		for _, n := range needles {
			if strings.Contains(combined, strings.ToLower(n)) {
				return n
			}
		}
		return ""
	}
	hasPort := func(p string) bool {
		return strings.Contains(portsBlob, ":"+p+" ") || strings.Contains(portsBlob, ":"+p+"\t")
	}
	pathExists := func(p string) bool {
		_, err := os.Stat(p)
		return err == nil
	}

	type auditRule struct {
		name     string
		severity string
		reason   string
		detect   func() string
	}

	checks := []auditRule{
		{
			name:     "crowdsecurity/linux",
			severity: "high",
			reason:   "Basis-Schutz für Linux-Hosts (Syslog, Kernel, Auth-Events)",
			detect:   func() string { return "Linux Host" },
		},
		{
			name:     "crowdsecurity/sshd",
			severity: "high",
			reason:   "Schutz gegen SSH-Bruteforce & Credential Stuffing",
			detect: func() string {
				if m := hasAny("ssh", "sshd"); m != "" || hasPort("22") {
					return "SSH-Dienst / Port 22"
				}
				return ""
			},
		},
		{
			name:     "crowdsecurity/whitelist-good-actors",
			severity: "medium",
			reason:   "Verhindert False-Positives bei seriösen Suchmaschinen & bekannten Diensten",
			detect:   func() string { return "Basis-Empfehlung" },
		},
		{
			name:     "crowdsecurity/traefik",
			severity: "high",
			reason:   "Erkennt HTTP-Scans, Bruteforce & Exploits in Traefik-Logs",
			detect: func() string {
				if m := hasAny("traefik"); m != "" {
					return "Traefik (" + m + ")"
				}
				return ""
			},
		},
		{
			name:     "crowdsecurity/nginx",
			severity: "high",
			reason:   "Schützt Nginx-Webserver vor Scans, Bad User-Agents & HTTP-Angriffen",
			detect: func() string {
				if m := hasAny("nginx"); m != "" || pathExists("/var/log/nginx") {
					return "Nginx"
				}
				return ""
			},
		},
		{
			name:     "crowdsecurity/apache2",
			severity: "high",
			reason:   "Schützt Apache2-Webserver vor Scans & HTTP-Angriffen",
			detect: func() string {
				if m := hasAny("apache2", "httpd"); m != "" || pathExists("/var/log/apache2") {
					return "Apache2"
				}
				return ""
			},
		},
		{
			name:     "crowdsecurity/caddy",
			severity: "high",
			reason:   "Schützt Caddy Reverse Proxy vor HTTP-Scans & Exploits",
			detect: func() string {
				if m := hasAny("caddy"); m != "" {
					return "Caddy"
				}
				return ""
			},
		},
		{
			name:     "crowdsecurity/http-cve",
			severity: "high",
			reason:   "Erkennt bekannte HTTP-CVEs & Exploit-Scanner auf Web-Frontends (Port 80/443)",
			detect: func() string {
				if hasAny("traefik", "nginx", "apache2", "caddy") != "" || hasPort("80") || hasPort("443") {
					return "Web-Frontend (Port 80/443)"
				}
				return ""
			},
		},
		{
			name:     "crowdsecurity/base-http-scenarios",
			severity: "medium",
			reason:   "Erkennt Crawling, 404-Probing, Backdoor-Scans & Path-Traversal",
			detect: func() string {
				if hasAny("traefik", "nginx", "apache2", "caddy") != "" || hasPort("80") || hasPort("443") {
					return "Web-Frontend (Port 80/443)"
				}
				return ""
			},
		},
		{
			name:     "fulljackz/proxmox",
			severity: "high",
			reason:   "Schützt Proxmox VE Web-UI (Port 8006) gegen Login-Bruteforce",
			detect: func() string {
				if hasAny("pveproxy", "pvedaemon") != "" || hasPort("8006") {
					return "Proxmox VE (Port 8006)"
				}
				return ""
			},
		},
		{
			name:     "crowdsecurity/postfix",
			severity: "high",
			reason:   "Schützt Postfix Mailserver gegen SMTP-Auth-Bruteforce & Relay-Scans",
			detect: func() string {
				if hasAny("postfix") != "" || hasPort("25") || hasPort("587") {
					return "Postfix / SMTP"
				}
				return ""
			},
		},
		{
			name:     "crowdsecurity/dovecot",
			severity: "high",
			reason:   "Schützt Dovecot gegen IMAP/POP3-Bruteforce",
			detect: func() string {
				if hasAny("dovecot") != "" || hasPort("993") || hasPort("143") {
					return "Dovecot / IMAP"
				}
				return ""
			},
		},
		{
			name:     "crowdsecurity/mariadb",
			severity: "medium",
			reason:   "Erkennt fehlerhafte Datenbank-Logins auf MariaDB/MySQL",
			detect: func() string {
				if hasAny("mariadb", "mysql") != "" {
					return "MariaDB / MySQL"
				}
				return ""
			},
		},
		{
			name:     "crowdsecurity/pgsql",
			severity: "medium",
			reason:   "Erkennt Brute-Force-Versuche auf PostgreSQL",
			detect: func() string {
				if hasAny("postgres", "postgresql") != "" {
					return "PostgreSQL"
				}
				return ""
			},
		},
	}

	recs := make([]AuditRecommendation, 0, len(checks))
	missingCount := 0
	for _, chk := range checks {
		detected := chk.detect()
		if detected == "" {
			continue
		}
		isInstalled := installed[strings.ToLower(chk.name)]
		if !isInstalled {
			missingCount++
		}
		recs = append(recs, AuditRecommendation{
			Type:      "collections",
			Name:      chk.name,
			Reason:    chk.reason,
			Severity:  chk.severity,
			Installed: isInstalled,
			Detected:  detected,
		})
	}

	// Sort: missing first, then severity (high -> medium -> low), then name
	sevWeight := map[string]int{"high": 0, "medium": 1, "low": 2}
	sort.Slice(recs, func(i, j int) bool {
		if recs[i].Installed != recs[j].Installed {
			return !recs[i].Installed
		}
		if sevWeight[recs[i].Severity] != sevWeight[recs[j].Severity] {
			return sevWeight[recs[i].Severity] < sevWeight[recs[j].Severity]
		}
		return recs[i].Name < recs[j].Name
	})

	writeJSON(w, http.StatusOK, AuditReport{
		Hostname:         hostname,
		DetectedServices: serviceNames,
		DetectedDocker:   dockerNames,
		ListeningPorts:   ports,
		InstalledCount:   len(installed),
		MissingCount:     missingCount,
		Recommendations:  recs,
	})
}

func (a *Agent) handleHubUpdate(w http.ResponseWriter, r *http.Request) {
	a.mu.Lock()
	defer a.mu.Unlock()

	ctx, cancel := context.WithTimeout(r.Context(), 60*time.Second)
	defer cancel()

	stdout, stderr, err := a.runner.Run(ctx, a.cfg.CscliBin, "hub", "update")
	if err != nil {
		writeError(w, http.StatusInternalServerError, "cscli hub update failed", stderr+"\n"+stdout)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "output": strings.TrimSpace(stdout + "\n" + stderr)})
}

func (a *Agent) handleHubUpgrade(w http.ResponseWriter, r *http.Request) {
	a.mu.Lock()
	defer a.mu.Unlock()

	ctx, cancel := context.WithTimeout(r.Context(), 90*time.Second)
	defer cancel()

	stdout, stderr, err := a.runner.Run(ctx, a.cfg.CscliBin, "hub", "upgrade")
	if err != nil {
		writeError(w, http.StatusInternalServerError, "cscli hub upgrade failed", stderr+"\n"+stdout)
		return
	}
	reloadOut, reloadErr := a.reloadCrowdsec(ctx)
	if reloadErr != nil {
		writeError(w, http.StatusInternalServerError, "Hub upgraded, but CrowdSec reload failed", reloadOut)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "output": strings.TrimSpace(stdout + "\n" + stderr)})
}

type hubActionRequest struct {
	Type string `json:"type"`
	Name string `json:"name"`
}

func validateHubAction(req hubActionRequest) error {
	if !allowedHubTypes[req.Type] {
		return errors.New("type must be one of: collections, scenarios, parsers, postoverflows")
	}
	if !hubNamePattern.MatchString(req.Name) || strings.Contains(req.Name, "..") {
		return errors.New("invalid hub item name")
	}
	return nil
}

func (a *Agent) handleHubInstall(w http.ResponseWriter, r *http.Request) {
	var req hubActionRequest
	if err := json.NewDecoder(io.LimitReader(r.Body, 16*1024)).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "Invalid JSON payload")
		return
	}
	if err := validateHubAction(req); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}

	a.mu.Lock()
	defer a.mu.Unlock()

	ctx, cancel := context.WithTimeout(r.Context(), 90*time.Second)
	defer cancel()

	stdout, stderr, err := a.runner.Run(ctx, a.cfg.CscliBin, req.Type, "install", req.Name)
	if err != nil {
		writeError(w, http.StatusInternalServerError, fmt.Sprintf("Failed to install %s/%s", req.Type, req.Name), stderr+"\n"+stdout)
		return
	}
	if reloadOut, reloadErr := a.reloadCrowdsec(ctx); reloadErr != nil {
		writeError(w, http.StatusInternalServerError, "Installed item, but CrowdSec reload failed", reloadOut)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "output": strings.TrimSpace(stdout + "\n" + stderr)})
}

func (a *Agent) handleHubRemove(w http.ResponseWriter, r *http.Request) {
	var req hubActionRequest
	if err := json.NewDecoder(io.LimitReader(r.Body, 16*1024)).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "Invalid JSON payload")
		return
	}
	if err := validateHubAction(req); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}

	a.mu.Lock()
	defer a.mu.Unlock()

	ctx, cancel := context.WithTimeout(r.Context(), 60*time.Second)
	defer cancel()

	stdout, stderr, err := a.runner.Run(ctx, a.cfg.CscliBin, req.Type, "remove", req.Name)
	if err != nil {
		writeError(w, http.StatusInternalServerError, fmt.Sprintf("Failed to remove %s/%s", req.Type, req.Name), stderr+"\n"+stdout)
		return
	}
	if reloadOut, reloadErr := a.reloadCrowdsec(ctx); reloadErr != nil {
		writeError(w, http.StatusInternalServerError, "Removed item, but CrowdSec reload failed", reloadOut)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "output": strings.TrimSpace(stdout + "\n" + stderr)})
}

type RuleFile struct {
	Kind      string `json:"kind"`
	Filename  string `json:"filename"`
	Path      string `json:"path"`
	Content   string `json:"content"`
	UpdatedAt string `json:"updated_at"`
}

func sanitizeRuleTarget(configDir, kind, filename string) (string, string, error) {
	spec, ok := allowedRuleKinds[kind]
	if !ok {
		return "", "", errors.New("kind must be one of: scenario, parser, postoverflow, acquisition")
	}
	filename = strings.ToLower(strings.TrimSpace(filename))
	if !strings.HasPrefix(filename, "custom-") {
		filename = "custom-" + filename
	}
	if !ruleFilePattern.MatchString(filename) || strings.Contains(filename, "..") || strings.ContainsAny(filename, `/\`) {
		return "", "", errors.New("invalid filename: use lowercase letters, digits, dashes, underscores ending in .yaml")
	}
	dir := filepath.Join(configDir, spec.Subdir)
	target := filepath.Join(dir, filename)
	rel, err := filepath.Rel(dir, target)
	if err != nil || strings.HasPrefix(rel, "..") || filepath.IsAbs(rel) {
		return "", "", errors.New("path traversal blocked")
	}
	return filename, target, nil
}

func (a *Agent) handleRulesList(w http.ResponseWriter, _ *http.Request) {
	rules := make([]RuleFile, 0)
	for kind, spec := range allowedRuleKinds {
		dir := filepath.Join(a.cfg.ConfigDir, spec.Subdir)
		entries, err := os.ReadDir(dir)
		if err != nil {
			continue
		}
		for _, entry := range entries {
			if entry.IsDir() {
				continue
			}
			name := entry.Name()
			if !strings.HasPrefix(name, "custom-") || (!strings.HasSuffix(name, ".yaml") && !strings.HasSuffix(name, ".yml")) {
				continue
			}
			full := filepath.Join(dir, name)
			data, err := os.ReadFile(full)
			if err != nil {
				continue
			}
			info, _ := entry.Info()
			updatedAt := ""
			if info != nil {
				updatedAt = info.ModTime().UTC().Format(time.RFC3339)
			}
			rules = append(rules, RuleFile{
				Kind:      kind,
				Filename:  name,
				Path:      full,
				Content:   string(data),
				UpdatedAt: updatedAt,
			})
		}
	}
	sort.Slice(rules, func(i, j int) bool {
		if rules[i].Kind != rules[j].Kind {
			return rules[i].Kind < rules[j].Kind
		}
		return rules[i].Filename < rules[j].Filename
	})
	writeJSON(w, http.StatusOK, map[string]any{"rules": rules})
}

type rulePutRequest struct {
	Kind     string `json:"kind"`
	Filename string `json:"filename"`
	Content  string `json:"content"`
	DryRun   bool   `json:"dry_run"`
}

func (a *Agent) handleRulesPut(w http.ResponseWriter, r *http.Request) {
	var req rulePutRequest
	if err := json.NewDecoder(io.LimitReader(r.Body, 512*1024)).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "Invalid JSON payload")
		return
	}
	if strings.TrimSpace(req.Content) == "" {
		writeError(w, http.StatusBadRequest, "Rule content must not be empty")
		return
	}
	filename, target, err := sanitizeRuleTarget(a.cfg.ConfigDir, req.Kind, req.Filename)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}

	a.mu.Lock()
	defer a.mu.Unlock()

	if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
		writeError(w, http.StatusInternalServerError, "Failed to create rule directory", err.Error())
		return
	}

	prevBytes, prevErr := os.ReadFile(target)
	hadPrev := prevErr == nil

	snapshotID := ""
	if !req.DryRun {
		snapshotID, _ = a.createSnapshot(req.Kind, filename, hadPrev, prevBytes)
	}

	if err := os.WriteFile(target, []byte(req.Content), 0o644); err != nil {
		writeError(w, http.StatusInternalServerError, "Failed to write rule file", err.Error())
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
	defer cancel()

	testOut, testErr := a.validateCrowdsecConfig(ctx)
	rollback := func() {
		if hadPrev {
			_ = os.WriteFile(target, prevBytes, 0o644)
		} else {
			_ = os.Remove(target)
		}
	}

	if testErr != nil {
		rollback()
		writeError(w, http.StatusUnprocessableEntity, "CrowdSec config validation (crowdsec -t) failed; changes rolled back", testOut)
		return
	}

	if req.DryRun {
		rollback()
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":       true,
			"dry_run":  true,
			"filename": filename,
			"output":   testOut,
		})
		return
	}

	reloadOut, reloadErr := a.reloadCrowdsec(ctx)
	if reloadErr != nil {
		rollback()
		_, _ = a.reloadCrowdsec(ctx)
		writeError(w, http.StatusInternalServerError, "CrowdSec reload failed; changes rolled back", reloadOut)
		return
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"ok":          true,
		"kind":        req.Kind,
		"filename":    filename,
		"path":        target,
		"snapshot_id": snapshotID,
		"output":      testOut,
	})
}

type ruleDeleteRequest struct {
	Kind     string `json:"kind"`
	Filename string `json:"filename"`
}

func (a *Agent) handleRulesDelete(w http.ResponseWriter, r *http.Request) {
	var req ruleDeleteRequest
	if err := json.NewDecoder(io.LimitReader(r.Body, 16*1024)).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "Invalid JSON payload")
		return
	}
	filename, target, err := sanitizeRuleTarget(a.cfg.ConfigDir, req.Kind, req.Filename)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}

	a.mu.Lock()
	defer a.mu.Unlock()

	prevBytes, err := os.ReadFile(target)
	if err != nil {
		if os.IsNotExist(err) {
			writeError(w, http.StatusNotFound, "Rule file not found")
			return
		}
		writeError(w, http.StatusInternalServerError, "Failed to read rule file", err.Error())
		return
	}

	snapshotID, _ := a.createSnapshot(req.Kind, filename, true, prevBytes)
	if err := os.Remove(target); err != nil {
		writeError(w, http.StatusInternalServerError, "Failed to delete rule file", err.Error())
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
	defer cancel()

	if testOut, testErr := a.validateCrowdsecConfig(ctx); testErr != nil {
		_ = os.WriteFile(target, prevBytes, 0o644)
		writeError(w, http.StatusUnprocessableEntity, "CrowdSec config validation failed after delete; restored file", testOut)
		return
	}
	if reloadOut, reloadErr := a.reloadCrowdsec(ctx); reloadErr != nil {
		_ = os.WriteFile(target, prevBytes, 0o644)
		_, _ = a.reloadCrowdsec(ctx)
		writeError(w, http.StatusInternalServerError, "CrowdSec reload failed after delete; restored file", reloadOut)
		return
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"ok":          true,
		"filename":    filename,
		"snapshot_id": snapshotID,
	})
}

func (a *Agent) handleProfilesGet(w http.ResponseWriter, _ *http.Request) {
	target := filepath.Join(a.cfg.ConfigDir, "profiles.yaml")
	data, err := os.ReadFile(target)
	if err != nil {
		if os.IsNotExist(err) {
			writeError(w, http.StatusNotFound, "profiles.yaml not found")
			return
		}
		writeError(w, http.StatusInternalServerError, "Failed to read profiles.yaml", err.Error())
		return
	}
	info, _ := os.Stat(target)
	updatedAt := ""
	if info != nil {
		updatedAt = info.ModTime().UTC().Format(time.RFC3339)
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"path":       target,
		"content":    string(data),
		"updated_at": updatedAt,
	})
}

type profilesPutRequest struct {
	Content string `json:"content"`
	DryRun  bool   `json:"dry_run"`
}

func (a *Agent) handleProfilesPut(w http.ResponseWriter, r *http.Request) {
	var req profilesPutRequest
	if err := json.NewDecoder(io.LimitReader(r.Body, 512*1024)).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "Invalid JSON payload")
		return
	}
	if strings.TrimSpace(req.Content) == "" {
		writeError(w, http.StatusBadRequest, "profiles.yaml content must not be empty")
		return
	}

	a.mu.Lock()
	defer a.mu.Unlock()

	target := filepath.Join(a.cfg.ConfigDir, "profiles.yaml")
	prevBytes, prevErr := os.ReadFile(target)
	hadPrev := prevErr == nil

	snapshotID := ""
	if !req.DryRun {
		snapshotID, _ = a.createSnapshot("profile", "profiles.yaml", hadPrev, prevBytes)
	}

	if err := os.WriteFile(target, []byte(req.Content), 0o644); err != nil {
		writeError(w, http.StatusInternalServerError, "Failed to write profiles.yaml", err.Error())
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
	defer cancel()

	rollback := func() {
		if hadPrev {
			_ = os.WriteFile(target, prevBytes, 0o644)
		}
	}

	testOut, testErr := a.validateCrowdsecConfig(ctx)
	if testErr != nil {
		rollback()
		writeError(w, http.StatusUnprocessableEntity, "CrowdSec config validation (crowdsec -t) failed; profiles.yaml rolled back", testOut)
		return
	}

	if req.DryRun {
		rollback()
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":      true,
			"dry_run": true,
			"output":  testOut,
		})
		return
	}

	reloadOut, reloadErr := a.reloadCrowdsec(ctx)
	if reloadErr != nil {
		rollback()
		_, _ = a.reloadCrowdsec(ctx)
		writeError(w, http.StatusInternalServerError, "CrowdSec reload failed; profiles.yaml rolled back", reloadOut)
		return
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"ok":          true,
		"path":        target,
		"snapshot_id": snapshotID,
		"output":      testOut,
	})
}

type SnapshotMeta struct {
	ID        string `json:"id"`
	Kind      string `json:"kind"`
	Filename  string `json:"filename"`
	Existed   bool   `json:"existed"`
	CreatedAt string `json:"created_at"`
	Content   string `json:"content,omitempty"`
}

func (a *Agent) createSnapshot(kind, filename string, existed bool, prev []byte) (string, error) {
	if err := os.MkdirAll(a.cfg.SnapshotDir, 0o700); err != nil {
		return "", err
	}
	safeBase := strings.TrimSuffix(strings.TrimSuffix(filename, ".yaml"), ".yml")
	id := fmt.Sprintf("%s-%s-%s", time.Now().UTC().Format("20060102-150405"), kind, safeBase)
	meta := SnapshotMeta{
		ID:        id,
		Kind:      kind,
		Filename:  filename,
		Existed:   existed,
		CreatedAt: time.Now().UTC().Format(time.RFC3339),
		Content:   string(prev),
	}
	raw, err := json.MarshalIndent(meta, "", "  ")
	if err != nil {
		return "", err
	}
	if err := os.WriteFile(filepath.Join(a.cfg.SnapshotDir, id+".json"), raw, 0o600); err != nil {
		return "", err
	}
	a.pruneSnapshots(30)
	return id, nil
}

func (a *Agent) pruneSnapshots(maxKeep int) {
	entries, err := os.ReadDir(a.cfg.SnapshotDir)
	if err != nil || len(entries) <= maxKeep {
		return
	}
	names := make([]string, 0, len(entries))
	for _, e := range entries {
		if !e.IsDir() && strings.HasSuffix(e.Name(), ".json") {
			names = append(names, e.Name())
		}
	}
	sort.Strings(names)
	for len(names) > maxKeep {
		_ = os.Remove(filepath.Join(a.cfg.SnapshotDir, names[0]))
		names = names[1:]
	}
}

func (a *Agent) handleSnapshotsList(w http.ResponseWriter, _ *http.Request) {
	entries, err := os.ReadDir(a.cfg.SnapshotDir)
	if err != nil {
		writeJSON(w, http.StatusOK, map[string]any{"snapshots": []SnapshotMeta{}})
		return
	}
	snaps := make([]SnapshotMeta, 0, len(entries))
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
			continue
		}
		raw, err := os.ReadFile(filepath.Join(a.cfg.SnapshotDir, entry.Name()))
		if err != nil {
			continue
		}
		var meta SnapshotMeta
		if err := json.Unmarshal(raw, &meta); err == nil {
			meta.Content = ""
			snaps = append(snaps, meta)
		}
	}
	sort.Slice(snaps, func(i, j int) bool {
		return snaps[i].CreatedAt > snaps[j].CreatedAt
	})
	writeJSON(w, http.StatusOK, map[string]any{"snapshots": snaps})
}

func (a *Agent) handleSnapshotRestore(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if !snapshotPattern.MatchString(id) {
		writeError(w, http.StatusBadRequest, "Invalid snapshot ID")
		return
	}

	a.mu.Lock()
	defer a.mu.Unlock()

	raw, err := os.ReadFile(filepath.Join(a.cfg.SnapshotDir, id+".json"))
	if err != nil {
		if os.IsNotExist(err) {
			writeError(w, http.StatusNotFound, "Snapshot not found")
			return
		}
		writeError(w, http.StatusInternalServerError, "Failed to read snapshot", err.Error())
		return
	}
	var meta SnapshotMeta
	if err := json.Unmarshal(raw, &meta); err != nil {
		writeError(w, http.StatusInternalServerError, "Corrupt snapshot file")
		return
	}
	var target string
	if meta.Kind == "profile" && meta.Filename == "profiles.yaml" {
		target = filepath.Join(a.cfg.ConfigDir, "profiles.yaml")
	} else {
		var err error
		_, target, err = sanitizeRuleTarget(a.cfg.ConfigDir, meta.Kind, meta.Filename)
		if err != nil {
			writeError(w, http.StatusBadRequest, err.Error())
			return
		}
	}

	if meta.Existed {
		if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
			writeError(w, http.StatusInternalServerError, "Failed to prepare target directory", err.Error())
			return
		}
		if err := os.WriteFile(target, []byte(meta.Content), 0o644); err != nil {
			writeError(w, http.StatusInternalServerError, "Failed to restore rule file", err.Error())
			return
		}
	} else {
		_ = os.Remove(target)
	}

	ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
	defer cancel()

	if testOut, testErr := a.validateCrowdsecConfig(ctx); testErr != nil {
		writeError(w, http.StatusUnprocessableEntity, "Snapshot restored, but crowdsec -t failed", testOut)
		return
	}
	if reloadOut, reloadErr := a.reloadCrowdsec(ctx); reloadErr != nil {
		writeError(w, http.StatusInternalServerError, "Snapshot restored, but CrowdSec reload failed", reloadOut)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "restored": meta.ID, "filename": meta.Filename})
}

func (a *Agent) handleServiceReload(w http.ResponseWriter, r *http.Request) {
	a.mu.Lock()
	defer a.mu.Unlock()

	ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
	defer cancel()

	if testOut, testErr := a.validateCrowdsecConfig(ctx); testErr != nil {
		writeError(w, http.StatusUnprocessableEntity, "crowdsec -t failed", testOut)
		return
	}
	reloadOut, reloadErr := a.reloadCrowdsec(ctx)
	if reloadErr != nil {
		writeError(w, http.StatusInternalServerError, "systemctl reload crowdsec failed", reloadOut)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "output": reloadOut})
}

type SelfUpdateResult struct {
	Updated      bool   `json:"updated"`
	CurrentSHA   string `json:"current_sha"`
	RemoteSHA    string `json:"remote_sha"`
	Restarting   bool   `json:"restarting"`
	Message      string `json:"message"`
}

func sha256File(path string) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

func parseChecksumForAsset(sumsText, assetName string) string {
	for _, line := range strings.Split(sumsText, "\n") {
		fields := strings.Fields(line)
		if len(fields) >= 2 && strings.TrimPrefix(fields[1], "*") == assetName {
			return strings.ToLower(fields[0])
		}
	}
	return ""
}

func (a *Agent) performSelfUpdate(ctx context.Context) (SelfUpdateResult, error) {
	a.mu.Lock()
	defer a.mu.Unlock()

	exePath, err := os.Executable()
	if err != nil {
		return SelfUpdateResult{}, fmt.Errorf("cannot resolve executable path: %w", err)
	}
	if resolved, err := filepath.EvalSymlinks(exePath); err == nil {
		exePath = resolved
	}
	currentSHA, err := sha256File(exePath)
	if err != nil {
		return SelfUpdateResult{}, fmt.Errorf("cannot hash current binary: %w", err)
	}

	assetName := fmt.Sprintf("crowdsec-node-agent-%s-%s", runtime.GOOS, runtime.GOARCH)
	baseURL := fmt.Sprintf("https://github.com/%s/releases/download/%s", a.cfg.UpdateRepo, a.cfg.UpdateTag)
	httpClient := &http.Client{Timeout: 60 * time.Second}

	sumsReq, err := http.NewRequestWithContext(ctx, http.MethodGet, baseURL+"/SHA256SUMS.txt", nil)
	if err != nil {
		return SelfUpdateResult{}, err
	}
	sumsResp, err := httpClient.Do(sumsReq)
	if err != nil {
		return SelfUpdateResult{}, fmt.Errorf("failed to fetch SHA256SUMS.txt: %w", err)
	}
	defer sumsResp.Body.Close()
	if sumsResp.StatusCode != http.StatusOK {
		return SelfUpdateResult{}, fmt.Errorf("SHA256SUMS.txt returned HTTP %d", sumsResp.StatusCode)
	}
	sumsBytes, err := io.ReadAll(io.LimitReader(sumsResp.Body, 64*1024))
	if err != nil {
		return SelfUpdateResult{}, err
	}
	remoteSHA := parseChecksumForAsset(string(sumsBytes), assetName)
	if remoteSHA == "" {
		return SelfUpdateResult{}, fmt.Errorf("asset %s not found in SHA256SUMS.txt", assetName)
	}
	if remoteSHA == currentSHA {
		return SelfUpdateResult{
			Updated:    false,
			CurrentSHA: currentSHA,
			RemoteSHA:  remoteSHA,
			Restarting: false,
			Message:    "Already up to date",
		}, nil
	}

	binReq, err := http.NewRequestWithContext(ctx, http.MethodGet, baseURL+"/"+assetName, nil)
	if err != nil {
		return SelfUpdateResult{}, err
	}
	binResp, err := httpClient.Do(binReq)
	if err != nil {
		return SelfUpdateResult{}, fmt.Errorf("failed to download %s: %w", assetName, err)
	}
	defer binResp.Body.Close()
	if binResp.StatusCode != http.StatusOK {
		return SelfUpdateResult{}, fmt.Errorf("binary download returned HTTP %d", binResp.StatusCode)
	}

	tmpPath := exePath + ".new"
	tmpFile, err := os.OpenFile(tmpPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o755)
	if err != nil {
		return SelfUpdateResult{}, fmt.Errorf("failed to create temp binary: %w", err)
	}
	h := sha256.New()
	if _, err := io.Copy(io.MultiWriter(tmpFile, h), io.LimitReader(binResp.Body, 64*1024*1024)); err != nil {
		_ = tmpFile.Close()
		_ = os.Remove(tmpPath)
		return SelfUpdateResult{}, fmt.Errorf("failed to write temp binary: %w", err)
	}
	if err := tmpFile.Close(); err != nil {
		_ = os.Remove(tmpPath)
		return SelfUpdateResult{}, err
	}

	downloadedSHA := hex.EncodeToString(h.Sum(nil))
	if downloadedSHA != remoteSHA {
		_ = os.Remove(tmpPath)
		return SelfUpdateResult{}, fmt.Errorf("SHA256 mismatch: expected %s, got %s", remoteSHA, downloadedSHA)
	}
	if err := os.Chmod(tmpPath, 0o755); err != nil {
		_ = os.Remove(tmpPath)
		return SelfUpdateResult{}, err
	}
	if err := os.Rename(tmpPath, exePath); err != nil {
		_ = os.Remove(tmpPath)
		return SelfUpdateResult{}, fmt.Errorf("atomic binary replace failed: %w", err)
	}

	return SelfUpdateResult{
		Updated:    true,
		CurrentSHA: currentSHA,
		RemoteSHA:  remoteSHA,
		Restarting: true,
		Message:    "Updated binary verified (SHA256) and replaced; restarting via systemd",
	}, nil
}

func (a *Agent) handleSelfUpdate(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 90*time.Second)
	defer cancel()

	res, err := a.performSelfUpdate(ctx)
	if err != nil {
		writeError(w, http.StatusBadGateway, "Self-update failed", err.Error())
		return
	}
	writeJSON(w, http.StatusOK, res)
	if res.Updated && res.Restarting {
		go func() {
			time.Sleep(400 * time.Millisecond)
			log.Printf("self-update applied (%s -> %s), exiting for systemd restart", res.CurrentSHA[:8], res.RemoteSHA[:8])
			os.Exit(0)
		}()
	}
}

func (a *Agent) startAutoUpdateLoop() {
	if !a.cfg.AutoUpdate {
		return
	}
	go func() {
		ticker := time.NewTicker(a.cfg.AutoUpdateInterval)
		defer ticker.Stop()
		for range ticker.C {
			ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
			res, err := a.performSelfUpdate(ctx)
			cancel()
			if err != nil {
				log.Printf("auto-update check failed: %v", err)
				continue
			}
			if res.Updated {
				log.Printf("auto-update applied (%s -> %s), exiting for systemd restart", res.CurrentSHA[:8], res.RemoteSHA[:8])
				os.Exit(0)
			}
		}
	}()
}

func (a *Agent) validateCrowdsecConfig(ctx context.Context) (string, error) {
	stdout, stderr, err := a.runner.Run(ctx, a.cfg.CrowdsecBin, "-t")
	combined := strings.TrimSpace(stdout + "\n" + stderr)
	return combined, err
}

func (a *Agent) reloadCrowdsec(ctx context.Context) (string, error) {
	stdout, stderr, err := a.runner.Run(ctx, a.cfg.SystemctlBin, "reload", "crowdsec")
	combined := strings.TrimSpace(stdout + "\n" + stderr)
	return combined, err
}

func splitCSV(raw string) []string {
	if strings.TrimSpace(raw) == "" {
		return nil
	}
	parts := strings.Split(raw, ",")
	out := make([]string, 0, len(parts))
	for _, p := range parts {
		if trimmed := strings.TrimSpace(p); trimmed != "" {
			out = append(out, trimmed)
		}
	}
	return out
}

func envOr(key, fallback string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return fallback
}

func main() {
	token := strings.TrimSpace(os.Getenv("AGENT_TOKEN"))
	if len(token) < 16 {
		log.Fatal("AGENT_TOKEN must be set and at least 16 characters long")
	}

	autoUpdate := strings.ToLower(envOr("AGENT_AUTOUPDATE", "true")) != "false"
	autoUpdateInterval, err := time.ParseDuration(envOr("AGENT_AUTOUPDATE_INTERVAL", "1h"))
	if err != nil || autoUpdateInterval < 5*time.Minute {
		autoUpdateInterval = time.Hour
	}

	cfg := AgentConfig{
		ListenAddr:         envOr("AGENT_LISTEN", "0.0.0.0:8095"),
		Token:              token,
		AllowedIPs:         splitCSV(os.Getenv("AGENT_ALLOWED_IPS")),
		ConfigDir:          envOr("CROWDSEC_CONFIG_DIR", "/etc/crowdsec"),
		SnapshotDir:        envOr("CROWDSEC_SNAPSHOT_DIR", "/var/lib/crowdsec-node-agent/snapshots"),
		CscliBin:           envOr("CSCLI_BIN", "cscli"),
		CrowdsecBin:        envOr("CROWDSEC_BIN", "crowdsec"),
		SystemctlBin:       envOr("SYSTEMCTL_BIN", "systemctl"),
		AutoUpdate:         autoUpdate,
		AutoUpdateInterval: autoUpdateInterval,
		UpdateRepo:         envOr("AGENT_UPDATE_REPO", "TheDuffman85/crowdsec-web-ui"),
		UpdateTag:          envOr("AGENT_UPDATE_TAG", "agent-latest"),
	}

	agent := NewAgent(cfg, OSCommandRunner{})
	agent.startAutoUpdateLoop()
	srv := &http.Server{
		Addr:              cfg.ListenAddr,
		Handler:           agent.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       30 * time.Second,
		WriteTimeout:      120 * time.Second,
		IdleTimeout:       60 * time.Second,
	}

	log.Printf("crowdsec-node-agent %s (%s) listening on %s (config=%s)", version, commitSHA, cfg.ListenAddr, cfg.ConfigDir)
	if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		log.Fatalf("server error: %v", err)
	}
}
