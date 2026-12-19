package http_test

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"testing"
	"time"

	httpserver "dolssh/services/sync-api/internal/http"
	syncmodel "dolssh/services/sync-api/internal/sync"
)

// 초기화에 새 동기화 암호로 감싼 DEK 를 실으면 지우기와 새 볼트 설정을 한 번에 한다. 다른 기기는 "암호 없음"
// (version 0) 사이를 보지 않고 곧바로 새 볼트(version 2)를 받아 새 암호의 잠금 해제로 간다.
func TestVaultResetWithNewKeyReplacesTheVaultInOneStep(t *testing.T) {
	env := newWatchTestEnv(t)
	hub := env.hub(t, time.Hour)
	router := env.router(t, httpserver.RouterConfig{SyncWatch: hub, SyncWatchHold: 10 * time.Second})
	account := newWatchTestAccount(t, router, "reset-with-key@example.com")
	oldEpoch := account.epoch
	account.push(t, router)

	// 같은 계정의 다른 기기가 변경을 기다리는 중이다.
	waiting := account.watchAsync(t, router, hub, account.currentETag(t, router))

	wrappedDek := bytes.Repeat([]byte{0xC3}, 60)
	salt := bytes.Repeat([]byte{0xD4}, 16)
	verifier := testVaultVerifier(wrappedDek)
	reset := teamCall(router, account, http.MethodPost, "/auth/vault/reset",
		buildVaultMutationBody(wrappedDek, salt, oldEpoch, verifier, nil), nil)
	expectStatus(t, reset, http.StatusOK, "vault reset with new key")
	var answer struct {
		Epoch        int64  `json:"epoch"`
		WrapRevision *int64 `json:"wrapRevision"`
	}
	decodeJSON(t, reset, &answer)
	// 초기화(+1)와 새 볼트(+1) — 두 번에 나눠 했을 때와 같은 세대다. wrapRevision 이 있어야 앱이 "새 볼트까지
	// 만들어졌다"고 안다(옛 서버는 초기화만 하고 epoch 만 준다).
	if answer.Epoch != oldEpoch+2 || answer.WrapRevision == nil || *answer.WrapRevision != 1 {
		t.Fatalf("reset with key answer = %s, want epoch %d and wrapRevision 1", reset.Body.String(), oldEpoch+2)
	}

	if recorder := awaitWatch(t, waiting, 2*time.Second, "watch after reset with key"); recorder.Code != http.StatusOK {
		t.Fatalf("watch after reset with key = %d %s", recorder.Code, recorder.Body.String())
	}

	// 다른 기기가 세션을 새로 받으면 곧바로 새 볼트다.
	login, loginRecorder := vaultTestSession(t, router, http.MethodPost, "/auth/login",
		`{"email":"reset-with-key@example.com","password":"supersecure"}`, vaultE2EECapableVersion)
	expectStatus(t, loginRecorder, http.StatusOK, "login after reset with key")
	descriptor := login.VaultBootstrap
	if descriptor.Version != 2 || descriptor.Epoch != oldEpoch+2 ||
		descriptor.WrappedDekBase64 != base64.StdEncoding.EncodeToString(wrappedDek) ||
		descriptor.DekVerifierBase64 != base64.StdEncoding.EncodeToString(verifier) ||
		descriptor.Kdf == nil || descriptor.Kdf.SaltBase64 != base64.StdEncoding.EncodeToString(salt) {
		t.Fatalf("descriptor after reset with key = %+v", descriptor)
	}

	// 옛 데이터는 지워졌고, 옛 세대의 push 는 거절된다.
	var snapshot syncmodel.Payload
	decodeJSON(t, teamCall(router, account, http.MethodGet, "/sync", "", nil), &snapshot)
	if len(snapshot[syncmodel.KindHosts]) != 0 {
		t.Fatalf("records survived reset with key: %#v", snapshot[syncmodel.KindHosts])
	}
	stalePush := teamCall(router, account, http.MethodPost, "/sync",
		`{"hosts":[{"id":"host-1","encrypted_payload":"stale","updated_at":"2026-12-19T00:00:00Z"}]}`, epochHeader(account))
	expectTeamCode(t, stalePush, http.StatusConflict, "vault_dek_mismatch", "old-epoch push after reset with key")

	// 새 세대로는 바로 올릴 수 있다 — 설정을 따로 기다리지 않는다.
	account.epoch = answer.Epoch
	account.push(t, router)

	// 옛 세대를 들고 늦게 온 같은 요청은 새 볼트를 건드리지 못한다.
	otherDek := bytes.Repeat([]byte{0xE5}, 60)
	late := teamCall(router, account, http.MethodPost, "/auth/vault/reset",
		buildVaultMutationBody(otherDek, salt, oldEpoch, testVaultVerifier(otherDek), nil), nil)
	expectTeamCode(t, late, http.StatusConflict, "vault_dek_mismatch", "late reset with key")
	again, againRecorder := vaultTestSession(t, router, http.MethodPost, "/auth/login",
		`{"email":"reset-with-key@example.com","password":"supersecure"}`, vaultE2EECapableVersion)
	expectStatus(t, againRecorder, http.StatusOK, "login after late reset")
	if again.VaultBootstrap.Epoch != oldEpoch+2 || again.VaultBootstrap.WrappedDekBase64 != base64.StdEncoding.EncodeToString(wrappedDek) {
		t.Fatalf("late reset changed the vault: %+v", again.VaultBootstrap)
	}
}

// 새 키가 형식에 맞지 않으면 아무것도 지우지 않는다 — 지운 뒤 설정만 실패해 "암호 없음"이 남는 일이 없다.
func TestVaultResetWithBrokenKeyChangesNothing(t *testing.T) {
	env := newWatchTestEnv(t)
	router := env.router(t, httpserver.RouterConfig{SyncWatch: env.hub(t, time.Hour)})
	account := newWatchTestAccount(t, router, "reset-broken-key@example.com")
	account.push(t, router)

	wrappedDek := bytes.Repeat([]byte{0xC3}, 60)
	valid := buildVaultMutationBody(wrappedDek, bytes.Repeat([]byte{0xD4}, 16), account.epoch, testVaultVerifier(wrappedDek), nil)
	broken := func(edit func(body map[string]any)) string {
		var body map[string]any
		if err := json.Unmarshal([]byte(valid), &body); err != nil {
			t.Fatalf("decode body: %v", err)
		}
		edit(body)
		encoded, err := json.Marshal(body)
		if err != nil {
			t.Fatalf("encode body: %v", err)
		}
		return string(encoded)
	}
	cases := map[string]string{
		"missing verifier": broken(func(body map[string]any) { delete(body, "dekVerifierBase64") }),
		"missing kdf":      broken(func(body map[string]any) { delete(body, "kdf") }),
		"unsupported kdf":  broken(func(body map[string]any) { body["kdf"].(map[string]any)["algorithm"] = "scrypt" }),
		"short wrapped key": broken(func(body map[string]any) {
			body["wrappedDekBase64"] = base64.StdEncoding.EncodeToString([]byte("short"))
		}),
	}
	for name, body := range cases {
		expectStatus(t, teamCall(router, account, http.MethodPost, "/auth/vault/reset", body, nil), http.StatusBadRequest, name)
	}

	login, loginRecorder := vaultTestSession(t, router, http.MethodPost, "/auth/login",
		`{"email":"reset-broken-key@example.com","password":"supersecure"}`, vaultE2EECapableVersion)
	expectStatus(t, loginRecorder, http.StatusOK, "login after rejected resets")
	if login.VaultBootstrap.Version != 2 || login.VaultBootstrap.Epoch != account.epoch {
		t.Fatalf("rejected reset changed the vault: %+v (epoch before %d)", login.VaultBootstrap, account.epoch)
	}
	var snapshot syncmodel.Payload
	decodeJSON(t, teamCall(router, account, http.MethodGet, "/sync", "", nil), &snapshot)
	if len(snapshot[syncmodel.KindHosts]) != 1 {
		t.Fatalf("rejected reset wiped records: %#v", snapshot[syncmodel.KindHosts])
	}
	// 형식이 맞는 요청은 그대로 받는다.
	expectStatus(t, teamCall(router, account, http.MethodPost, "/auth/vault/reset", valid, nil), http.StatusOK, "valid reset with key")
}
