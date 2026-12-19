package config

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestLoadUsesDefaultsAndEnvironmentWithoutConfigFile(t *testing.T) {
	t.Setenv("PORT", "9191")
	t.Setenv("DATABASE_URL", "file:override.db")
	t.Setenv("AUTH_SIGNING_PRIVATE_KEY_PATH", "/secure/override.pem")
	t.Setenv("TRUSTED_PROXIES", "127.0.0.1,10.0.0.0/8")
	t.Setenv("LOCAL_AUTH_ENABLED", "false")
	t.Setenv("OIDC_ENABLED", "true")
	t.Setenv("OIDC_DISPLAY_NAME", "Workspace SSO")
	t.Setenv("OIDC_SCOPES", "openid,profile,email")
	t.Setenv("OIDC_HIDE_ON_IOS", "true")

	cfg, source, err := Load()
	if err != nil {
		t.Fatalf("Load() error = %v", err)
	}
	if source != "defaults+env" {
		t.Fatalf("source = %q, want defaults+env", source)
	}
	if cfg.Server.Port != "9191" || cfg.Database.URL != "file:override.db" || cfg.Auth.SigningPrivateKeyPath != "/secure/override.pem" {
		t.Fatalf("cfg = %+v", cfg)
	}
	if len(cfg.Server.TrustedProxies) != 2 || cfg.Server.TrustedProxies[0] != "127.0.0.1" || cfg.Server.TrustedProxies[1] != "10.0.0.0/8" {
		t.Fatalf("cfg.Server.TrustedProxies = %#v", cfg.Server.TrustedProxies)
	}
	if cfg.Auth.Local.Enabled {
		t.Fatalf("cfg.Auth.Local.Enabled = true, want false")
	}
	if !cfg.Auth.OIDC.Enabled || cfg.Auth.OIDC.DisplayName != "Workspace SSO" {
		t.Fatalf("cfg.Auth.OIDC = %+v", cfg.Auth.OIDC)
	}
	if len(cfg.Auth.OIDC.Scopes) != 3 || cfg.Auth.OIDC.Scopes[0] != "openid" {
		t.Fatalf("cfg.Auth.OIDC.Scopes = %#v", cfg.Auth.OIDC.Scopes)
	}
	if !cfg.Auth.OIDC.HideOnIOS {
		t.Fatalf("cfg.Auth.OIDC.HideOnIOS = false, want true")
	}
}

func TestLoadReadsExplicitConfigPath(t *testing.T) {
	tempDir := t.TempDir()
	configPath := filepath.Join(tempDir, "sync-api.json")
	if err := os.WriteFile(configPath, []byte(`{"server":{"port":"9090"},"auth":{"signingPrivateKeyPath":"./example-key.pem"}}`), 0o600); err != nil {
		t.Fatalf("os.WriteFile() error = %v", err)
	}

	t.Setenv("DOLSSH_API_CONFIG_PATH", configPath)

	cfg, resolvedPath, err := Load()
	if err != nil {
		t.Fatalf("Load() error = %v", err)
	}
	if resolvedPath != configPath {
		t.Fatalf("resolvedPath = %q, want %q", resolvedPath, configPath)
	}
	if cfg.Server.Port != "9090" || cfg.Auth.SigningPrivateKeyPath != "./example-key.pem" {
		t.Fatalf("cfg = %+v", cfg)
	}
}

func TestLoadReturnsJSONErrors(t *testing.T) {
	tempDir := t.TempDir()
	configPath := filepath.Join(tempDir, "sync-api.json")
	if err := os.WriteFile(configPath, []byte(`{"server":`), 0o600); err != nil {
		t.Fatalf("os.WriteFile() error = %v", err)
	}

	t.Setenv("DOLSSH_API_CONFIG_PATH", configPath)

	if _, _, err := Load(); err == nil {
		t.Fatal("Load() error = nil, want invalid JSON error")
	}
}

func TestLoadRejectsMissingExplicitConfigFile(t *testing.T) {
	tempDir := t.TempDir()
	configPath := filepath.Join(tempDir, "missing.json")
	t.Setenv("DOLSSH_API_CONFIG_PATH", configPath)

	if _, _, err := Load(); err == nil {
		t.Fatal("Load() error = nil, want missing file error")
	}
}

func TestLoadRejectsLegacyJWTSecretConfig(t *testing.T) {
	tempDir := t.TempDir()
	configPath := filepath.Join(tempDir, "sync-api.json")
	if err := os.WriteFile(configPath, []byte(`{"auth":{"jwtSecret":"change-me-in-production"}}`), 0o600); err != nil {
		t.Fatalf("os.WriteFile() error = %v", err)
	}

	t.Setenv("DOLSSH_API_CONFIG_PATH", configPath)

	_, _, err := Load()
	if err == nil || !strings.Contains(err.Error(), "auth.jwtSecret is no longer supported") {
		t.Fatalf("Load() error = %v, want legacy jwtSecret rejection", err)
	}
}

// 앞단 점검 ③(2026-11-13): auth.rateLimit 는 더는 쓰지 않는다. 그 항목이 남은 옛 설정으로도 서버가 떠야 한다.
func TestLoadIgnoresTheRemovedRateLimitConfig(t *testing.T) {
	tempDir := t.TempDir()
	configPath := filepath.Join(tempDir, "sync-api.json")
	legacy := `{"auth":{"accessTokenTtlMinutes":20,"rateLimit":{"login":{"limit":3,"windowSeconds":60},"refresh":{"limit":1,"windowSeconds":60}}}}`
	if err := os.WriteFile(configPath, []byte(legacy), 0o600); err != nil {
		t.Fatalf("os.WriteFile() error = %v", err)
	}

	t.Setenv("DOLSSH_API_CONFIG_PATH", configPath)

	cfg, _, err := Load()
	if err != nil {
		t.Fatalf("Load() error = %v, want the old rateLimit section ignored", err)
	}
	if cfg.Auth.AccessTokenTTLMinutes != 20 {
		t.Fatalf("AccessTokenTTLMinutes = %d, want the rest of the file still read", cfg.Auth.AccessTokenTTLMinutes)
	}
}

func TestLoadRejectsLegacyOfflineLeaseKeyConfig(t *testing.T) {
	tempDir := t.TempDir()
	configPath := filepath.Join(tempDir, "sync-api.json")
	if err := os.WriteFile(configPath, []byte(`{"auth":{"offlineLeaseSigningPrivateKeyPem":"legacy"}}`), 0o600); err != nil {
		t.Fatalf("os.WriteFile() error = %v", err)
	}

	t.Setenv("DOLSSH_API_CONFIG_PATH", configPath)

	_, _, err := Load()
	if err == nil || !strings.Contains(err.Error(), "auth.offlineLeaseSigningPrivateKeyPem is no longer supported") {
		t.Fatalf("Load() error = %v, want legacy offline lease key rejection", err)
	}
}

func TestLoadRejectsLegacyJWTSecretEnvironmentVariable(t *testing.T) {
	t.Setenv("JWT_SECRET", "legacy-secret")

	_, _, err := Load()
	if err == nil || !strings.Contains(err.Error(), "JWT_SECRET is no longer supported") {
		t.Fatalf("Load() error = %v, want JWT_SECRET rejection", err)
	}
}

// 설정 파일은 DOLSSH_API_CONFIG_PATH 없이도 관례 경로에서 자동으로 잡혀야 한다.
func TestLoadDiscoversConfigFileInWorkingDirectory(t *testing.T) {
	tempDir := t.TempDir()
	chdir(t, tempDir)

	if err := os.WriteFile("config.json", []byte(`{"server":{"port":"9310"}}`), 0o600); err != nil {
		t.Fatalf("os.WriteFile() error = %v", err)
	}

	cfg, source, err := Load()
	if err != nil {
		t.Fatalf("Load() error = %v", err)
	}
	if source != "config.json" {
		t.Fatalf("source = %q, want config.json", source)
	}
	if cfg.Server.Port != "9310" {
		t.Fatalf("cfg.Server.Port = %q, want 9310", cfg.Server.Port)
	}
}

func TestLoadDiscoversConfigFileInConfigDirectory(t *testing.T) {
	tempDir := t.TempDir()
	chdir(t, tempDir)

	if err := os.MkdirAll("config", 0o700); err != nil {
		t.Fatalf("os.MkdirAll() error = %v", err)
	}
	if err := os.WriteFile(filepath.Join("config", "config.json"), []byte(`{"server":{"port":"9311"}}`), 0o600); err != nil {
		t.Fatalf("os.WriteFile() error = %v", err)
	}

	cfg, source, err := Load()
	if err != nil {
		t.Fatalf("Load() error = %v", err)
	}
	// 기대값은 filepath.Join 이 아니라 슬래시 리터럴이어야 한다. Load() 가 돌려주는 source 는
	// configSearchPaths 항목을 그대로 쓴 진단용 라벨이고(파일을 못 찾으면 "defaults+env" 가
	// 들어간다), 그 목록은 컨테이너 마운트 지점을 뜻하는 슬래시 형태 상수다. filepath.Join 으로
	// 만들면 Windows 에서만 백슬래시가 되어 정상 동작인데도 실패한다.
	const wantSource = "config/config.json"
	if source != wantSource {
		t.Fatalf("source = %q, want %q", source, wantSource)
	}
	if cfg.Server.Port != "9311" {
		t.Fatalf("cfg.Server.Port = %q, want 9311", cfg.Server.Port)
	}
}

// 작업 디렉터리의 파일이 config/ 보다 먼저다.
func TestLoadPrefersWorkingDirectoryOverConfigDirectory(t *testing.T) {
	tempDir := t.TempDir()
	chdir(t, tempDir)

	if err := os.WriteFile("config.json", []byte(`{"server":{"port":"9312"}}`), 0o600); err != nil {
		t.Fatalf("os.WriteFile() error = %v", err)
	}
	if err := os.MkdirAll("config", 0o700); err != nil {
		t.Fatalf("os.MkdirAll() error = %v", err)
	}
	if err := os.WriteFile(filepath.Join("config", "config.json"), []byte(`{"server":{"port":"9999"}}`), 0o600); err != nil {
		t.Fatalf("os.WriteFile() error = %v", err)
	}

	cfg, source, err := Load()
	if err != nil {
		t.Fatalf("Load() error = %v", err)
	}
	if source != "config.json" || cfg.Server.Port != "9312" {
		t.Fatalf("source = %q, port = %q; want config.json / 9312", source, cfg.Server.Port)
	}
}

// 명시 경로가 있으면 자동 탐색 결과를 무시한다.
func TestLoadExplicitConfigPathWinsOverDiscoveredFile(t *testing.T) {
	tempDir := t.TempDir()
	chdir(t, tempDir)

	if err := os.WriteFile("config.json", []byte(`{"server":{"port":"9313"}}`), 0o600); err != nil {
		t.Fatalf("os.WriteFile() error = %v", err)
	}
	explicitPath := filepath.Join(tempDir, "explicit.json")
	if err := os.WriteFile(explicitPath, []byte(`{"server":{"port":"9314"}}`), 0o600); err != nil {
		t.Fatalf("os.WriteFile() error = %v", err)
	}
	t.Setenv("DOLSSH_API_CONFIG_PATH", explicitPath)

	cfg, source, err := Load()
	if err != nil {
		t.Fatalf("Load() error = %v", err)
	}
	if source != explicitPath || cfg.Server.Port != "9314" {
		t.Fatalf("source = %q, port = %q; want %q / 9314", source, cfg.Server.Port, explicitPath)
	}
}

// 설정 파일이 없으면 예전처럼 기본값+환경 변수로 동작한다.
func TestLoadFallsBackWhenNoConfigFileExists(t *testing.T) {
	chdir(t, t.TempDir())

	_, source, err := Load()
	if err != nil {
		t.Fatalf("Load() error = %v", err)
	}
	if source != "defaults+env" {
		t.Fatalf("source = %q, want defaults+env", source)
	}
}

func chdir(t *testing.T, dir string) {
	t.Helper()
	previous, err := os.Getwd()
	if err != nil {
		t.Fatalf("os.Getwd() error = %v", err)
	}
	if err := os.Chdir(dir); err != nil {
		t.Fatalf("os.Chdir() error = %v", err)
	}
	t.Cleanup(func() {
		if err := os.Chdir(previous); err != nil {
			t.Fatalf("os.Chdir(restore) error = %v", err)
		}
	})
}

func TestLoadTeamsHistoryRetention(t *testing.T) {
	t.Setenv("AUTH_SIGNING_PRIVATE_KEY_PATH", "/secure/key.pem")
	cfg, _, err := Load()
	if err != nil {
		t.Fatalf("Load() error = %v", err)
	}
	if cfg.Teams.HistoryRetentionDays != 90 {
		t.Fatalf("default history retention = %d, want 90", cfg.Teams.HistoryRetentionDays)
	}

	t.Setenv("TEAM_HISTORY_RETENTION_DAYS", "30")
	cfg, _, err = Load()
	if err != nil || cfg.Teams.HistoryRetentionDays != 30 {
		t.Fatalf("env history retention = %d, %v, want 30", cfg.Teams.HistoryRetentionDays, err)
	}

	t.Setenv("TEAM_HISTORY_RETENTION_DAYS", "0")
	if _, _, err := Load(); err == nil || !strings.Contains(err.Error(), "historyRetentionDays") {
		t.Fatalf("zero retention error = %v, want a historyRetentionDays error", err)
	}
}

func TestLoadTeamsReplayAndEventLimits(t *testing.T) {
	t.Setenv("AUTH_SIGNING_PRIVATE_KEY_PATH", "/secure/key.pem")
	cfg, _, err := Load()
	if err != nil {
		t.Fatalf("Load() error = %v", err)
	}
	if cfg.Teams.ReplayMaxCount != 1000 || cfg.Teams.ReplayMaxMegabytes != 2048 ||
		cfg.Teams.ReplayMaxMegabytesPerRecording != 200 || cfg.Teams.EventMaxCount != 100000 {
		t.Fatalf("default limits = %#v", cfg.Teams)
	}

	t.Setenv("TEAM_REPLAY_MAX_COUNT", "10")
	t.Setenv("TEAM_REPLAY_MAX_MEGABYTES", "64")
	t.Setenv("TEAM_REPLAY_MAX_MEGABYTES_PER_RECORDING", "8")
	t.Setenv("TEAM_EVENT_MAX_COUNT", "500")
	cfg, _, err = Load()
	if err != nil || cfg.Teams.ReplayMaxCount != 10 || cfg.Teams.ReplayMaxMegabytes != 64 ||
		cfg.Teams.ReplayMaxMegabytesPerRecording != 8 || cfg.Teams.EventMaxCount != 500 {
		t.Fatalf("env limits = %#v, %v", cfg.Teams, err)
	}

	for name, value := range map[string]string{
		"TEAM_REPLAY_MAX_COUNT":                   "0",
		"TEAM_REPLAY_MAX_MEGABYTES":               "0",
		"TEAM_REPLAY_MAX_MEGABYTES_PER_RECORDING": "0",
		"TEAM_EVENT_MAX_COUNT":                    "0",
	} {
		t.Run(name, func(t *testing.T) {
			t.Setenv(name, value)
			if _, _, err := Load(); err == nil {
				t.Fatalf("%s=%s loaded without error", name, value)
			}
		})
	}

	// 한 개 최대가 팀 전체보다 크면 그 녹화는 들어갈 자리가 없다.
	t.Setenv("TEAM_REPLAY_MAX_MEGABYTES_PER_RECORDING", "65")
	if _, _, err := Load(); err == nil || !strings.Contains(err.Error(), "replayMaxMegabytesPerRecording") {
		t.Fatalf("per-recording over total error = %v", err)
	}
}

func TestLoadPersonalHistoryLimits(t *testing.T) {
	t.Setenv("AUTH_SIGNING_PRIVATE_KEY_PATH", "/secure/key.pem")
	cfg, _, err := Load()
	if err != nil {
		t.Fatalf("Load() error = %v", err)
	}
	if cfg.History.EventMaxCount != 100000 || cfg.History.ReplayMaxCount != 10000 ||
		cfg.History.ReplayMaxMegabytes != 10240 || cfg.History.ReplayMaxMegabytesPerRecording != 200 {
		t.Fatalf("default personal limits = %#v", cfg.History)
	}

	t.Setenv("HISTORY_EVENT_MAX_COUNT", "500")
	t.Setenv("HISTORY_REPLAY_MAX_COUNT", "10")
	t.Setenv("HISTORY_REPLAY_MAX_MEGABYTES", "64")
	t.Setenv("HISTORY_REPLAY_MAX_MEGABYTES_PER_RECORDING", "8")
	cfg, _, err = Load()
	if err != nil || cfg.History.EventMaxCount != 500 || cfg.History.ReplayMaxCount != 10 ||
		cfg.History.ReplayMaxMegabytes != 64 || cfg.History.ReplayMaxMegabytesPerRecording != 8 {
		t.Fatalf("env personal limits = %#v, %v", cfg.History, err)
	}
	// 개인 한도는 팀 한도를 건드리지 않는다.
	if cfg.Teams.ReplayMaxCount != 1000 || cfg.Teams.ReplayMaxMegabytes != 2048 || cfg.Teams.EventMaxCount != 100000 {
		t.Fatalf("team limits changed by personal env = %#v", cfg.Teams)
	}

	for name, value := range map[string]string{
		"HISTORY_EVENT_MAX_COUNT":                    "0",
		"HISTORY_REPLAY_MAX_COUNT":                   "0",
		"HISTORY_REPLAY_MAX_MEGABYTES":               "0",
		"HISTORY_REPLAY_MAX_MEGABYTES_PER_RECORDING": "0",
	} {
		t.Run(name, func(t *testing.T) {
			t.Setenv(name, value)
			if _, _, err := Load(); err == nil || !strings.Contains(err.Error(), "history.") {
				t.Fatalf("%s=%s error = %v, want a history.* error", name, value, err)
			}
		})
	}

	// 한 개 최대가 계정 전체보다 크면 그 녹화는 들어갈 자리가 없다.
	t.Setenv("HISTORY_REPLAY_MAX_MEGABYTES_PER_RECORDING", "65")
	if _, _, err := Load(); err == nil || !strings.Contains(err.Error(), "history.replayMaxMegabytesPerRecording") {
		t.Fatalf("per-recording over total error = %v", err)
	}
}

func TestLoadPersonalHistoryLimitsFromConfigFile(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "config.json")
	content := `{"auth":{"signingPrivateKeyPath":"/secure/key.pem"},"history":{"eventMaxCount":50,"replayMaxCount":5,"replayMaxMegabytes":100,"replayMaxMegabytesPerRecording":20}}`
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatalf("WriteFile() error = %v", err)
	}
	t.Setenv("DOLSSH_API_CONFIG_PATH", path)
	cfg, _, err := Load()
	if err != nil {
		t.Fatalf("Load() error = %v", err)
	}
	if cfg.History != (HistoryConfig{EventMaxCount: 50, ReplayMaxCount: 5, ReplayMaxMegabytes: 100, ReplayMaxMegabytesPerRecording: 20}) {
		t.Fatalf("file personal limits = %#v", cfg.History)
	}
}
