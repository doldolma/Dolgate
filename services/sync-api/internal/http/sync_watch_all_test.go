package http_test

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"

	httpserver "dolssh/services/sync-api/internal/http"
)

// 합친 감시(POST /sync/watch/all). 폰은 개인 감시 하나와 팀마다 감시 하나를 롱폴링으로 붙잡아,
// 서버당 연결 한도(iOS 4·6, 안드로이드 5)를 그것들이 다 차지하고 다른 요청이 수십 초씩 줄을 섰다. 한 요청으로 개인과
// 내 팀들을 함께 기다린다.

type watchAllTeamState struct {
	ETag            string `json:"etag"`
	Revision        int64  `json:"revision"`
	InfoRevision    int64  `json:"infoRevision"`
	PrivateRevision int64  `json:"privateRevision"`
	Gone            bool   `json:"gone"`
	Outdated        bool   `json:"outdated"`
}

type watchAllState struct {
	Personal struct {
		ETag     string `json:"etag"`
		Revision int64  `json:"revision"`
	} `json:"personal"`
	Teams map[string]watchAllTeamState `json:"teams"`
}

func watchAllCall(router *gin.Engine, account *watchTestAccount, personal string, teams map[string]string, headers map[string]string) *httptest.ResponseRecorder {
	body, _ := json.Marshal(map[string]any{"personal": personal, "teams": teams})
	return teamCall(router, account, http.MethodPost, "/sync/watch/all", string(body), headers)
}

// watchAllAsync 는 합친 감시를 고루틴에서 걸고, 허브에 실제로 걸릴 때까지 기다린다(개인 + 팀 수만큼 걸린다).
func watchAllAsync(t *testing.T, router *gin.Engine, hub *httpserver.SyncWatchHub, account *watchTestAccount, personal string, teams map[string]string) <-chan *httptest.ResponseRecorder {
	t.Helper()
	before := hub.WaitersForTest()
	result := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		result <- watchAllCall(router, account, personal, teams, nil)
	}()
	deadline := time.Now().Add(5 * time.Second)
	for hub.WaitersForTest() < before+1+len(teams) {
		select {
		case recorder := <-result:
			t.Fatalf("watch-all answered before waiting: %d %s", recorder.Code, recorder.Body.String())
		default:
		}
		if time.Now().After(deadline) {
			t.Fatal("watch-all never started waiting")
		}
		time.Sleep(2 * time.Millisecond)
	}
	return result
}

// currentWatchAll 은 지금 값을 받는다(모르는 값을 보내 바로 답을 받는다).
func currentWatchAll(t *testing.T, router *gin.Engine, account *watchTestAccount, teamIDs ...string) watchAllState {
	t.Helper()
	teams := map[string]string{}
	for _, teamID := range teamIDs {
		teams[teamID] = ""
	}
	recorder := watchAllCall(router, account, "", teams, nil)
	expectStatus(t, recorder, http.StatusOK, "first watch-all")
	var state watchAllState
	decodeJSON(t, recorder, &state)
	return state
}

func knownOf(state watchAllState) (string, map[string]string) {
	teams := map[string]string{}
	for teamID, team := range state.Teams {
		teams[teamID] = team.ETag
	}
	return state.Personal.ETag, teams
}

// watchAllAnswersAtOnce 는 합친 감시가 기다리지 않고 바로(2초 안) 답하는지 본다. 기다리면 대기 시간 뒤가 아니라 2초에 실패한다.
func watchAllAnswersAtOnce(t *testing.T, router *gin.Engine, account *watchTestAccount, personal string, teams map[string]string, headers map[string]string, what string) watchAllState {
	t.Helper()
	result := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		result <- watchAllCall(router, account, personal, teams, headers)
	}()
	recorder := awaitWatch(t, result, 2*time.Second, what)
	expectStatus(t, recorder, http.StatusOK, what)
	var state watchAllState
	decodeJSON(t, recorder, &state)
	return state
}

func pushTeamHost(t *testing.T, router *gin.Engine, account *watchTestAccount, teamID string, payload string) {
	t.Helper()
	expectStatus(t, teamCall(router, account, http.MethodPost, "/teams/"+teamID+"/sync",
		`{"hosts":[{"id":"h1","encrypted_payload":"`+payload+`","updated_at":"2026-10-19T01:00:00.000Z"}]}`, nil), http.StatusAccepted, "team push")
}

func TestSyncWatchAllAnswersAtOnceWithEveryCurrentValue(t *testing.T) {
	env := newWatchTestEnv(t)
	router := env.router(t, httpserver.RouterConfig{SyncWatch: env.hub(t, time.Hour), SyncWatchHold: 10 * time.Second})
	owner := newWatchTestAccount(t, router, "all-now@example.com")
	first := createTeamOverHTTP(t, router, owner, "First")
	second := createTeamOverHTTP(t, router, owner, "Second")
	pushTeamHost(t, router, owner, second, "x")
	personalRevision := owner.push(t, router)

	state := currentWatchAll(t, router, owner, first, second)
	if state.Personal.Revision != personalRevision || state.Personal.ETag != fmt.Sprintf("\"%d\"", personalRevision) {
		t.Fatalf("personal = %+v, want revision %d", state.Personal, personalRevision)
	}
	if state.Teams[second].Revision != 1 || state.Teams[second].ETag != "\"t1.i1.p0\"" || state.Teams[first].Revision != 0 {
		t.Fatalf("teams = %+v", state.Teams)
	}
}

func TestSyncWatchAllWakesTheMomentAnyOfManyTeamsChanges(t *testing.T) {
	env := newWatchTestEnv(t)
	hub := env.hub(t, time.Hour)
	router := env.router(t, httpserver.RouterConfig{SyncWatch: hub, SyncWatchHold: 10 * time.Second})
	owner := newWatchTestAccount(t, router, "all-many-owner@example.com")
	member := newWatchTestAccount(t, router, "all-many-member@example.com")
	teamIDs := []string{}
	for index := 0; index < 3; index++ {
		teamID := createTeamOverHTTP(t, router, owner, fmt.Sprintf("Team %d", index))
		addMemberOverHTTP(t, router, teamID, owner, member)
		teamIDs = append(teamIDs, teamID)
	}

	personal, teams := knownOf(currentWatchAll(t, router, member, teamIDs...))
	waiting := watchAllAsync(t, router, hub, member, personal, teams)
	pushTeamHost(t, router, owner, teamIDs[1], "x")
	woke := awaitWatch(t, waiting, 2*time.Second, "member watch-all after a push to the second team")
	expectStatus(t, woke, http.StatusOK, "member watch-all after a push")
	var state watchAllState
	decodeJSON(t, woke, &state)
	if state.Teams[teamIDs[1]].Revision != 1 {
		t.Fatalf("changed team = %+v", state.Teams[teamIDs[1]])
	}
	for _, teamID := range []string{teamIDs[0], teamIDs[2]} {
		if state.Teams[teamID].ETag != teams[teamID] {
			t.Fatalf("untouched team %s etag %q, want %q", teamID, state.Teams[teamID].ETag, teams[teamID])
		}
	}
	if state.Personal.ETag != personal {
		t.Fatalf("personal changed: %q -> %q", personal, state.Personal.ETag)
	}
}

func TestSyncWatchAllWakesOnAPersonalChange(t *testing.T) {
	env := newWatchTestEnv(t)
	hub := env.hub(t, time.Hour)
	router := env.router(t, httpserver.RouterConfig{SyncWatch: hub, SyncWatchHold: 10 * time.Second})
	owner := newWatchTestAccount(t, router, "all-personal@example.com")
	teamID := createTeamOverHTTP(t, router, owner, "Acme")

	personal, teams := knownOf(currentWatchAll(t, router, owner, teamID))
	waiting := watchAllAsync(t, router, hub, owner, personal, teams)
	revision := owner.push(t, router)
	woke := awaitWatch(t, waiting, 2*time.Second, "watch-all after a personal push")
	expectStatus(t, woke, http.StatusOK, "watch-all after a personal push")
	var state watchAllState
	decodeJSON(t, woke, &state)
	if state.Personal.Revision != revision || state.Teams[teamID].ETag != teams[teamID] {
		t.Fatalf("state = %+v", state)
	}
}

// 내 개인 칸이 바뀌면 내 기기만 깨어난다 — 다른 멤버는 대기 시간이 다 돼 304 다.
func TestSyncWatchAllWakesOnlyTheOwnerOfAPrivateSlot(t *testing.T) {
	env := newWatchTestEnv(t)
	hub := env.hub(t, time.Hour)
	router := env.router(t, httpserver.RouterConfig{SyncWatch: hub, SyncWatchHold: 400 * time.Millisecond})
	owner := newWatchTestAccount(t, router, "all-private-owner@example.com")
	member := newWatchTestAccount(t, router, "all-private-member@example.com")
	teamID := createTeamOverHTTP(t, router, owner, "Acme")
	addMemberOverHTTP(t, router, teamID, owner, member)

	ownerPersonal, ownerTeams := knownOf(currentWatchAll(t, router, owner, teamID))
	memberPersonal, memberTeams := knownOf(currentWatchAll(t, router, member, teamID))
	ownerWaiting := watchAllAsync(t, router, hub, owner, ownerPersonal, ownerTeams)
	memberWaiting := watchAllAsync(t, router, hub, member, memberPersonal, memberTeams)
	expectStatus(t, teamCall(router, owner, http.MethodPut, "/teams/"+teamID+"/me",
		`{"hostPrefs":[{"id":"h1","encrypted_payload":"mine","updated_at":"2026-10-19T01:00:00.000Z"}]}`, epochHeader(owner)), http.StatusAccepted, "owner private push")
	ownerWoke := awaitWatch(t, ownerWaiting, 2*time.Second, "owner watch-all after private push")
	expectStatus(t, ownerWoke, http.StatusOK, "owner watch-all after private push")
	var state watchAllState
	decodeJSON(t, ownerWoke, &state)
	if state.Teams[teamID].PrivateRevision != 1 {
		t.Fatalf("owner state = %+v", state)
	}
	expectStatus(t, awaitWatch(t, memberWaiting, 2*time.Second, "member watch-all"), http.StatusNotModified, "member watch-all after the owner's private push")
}

// 빠진 팀은 그 팀만 gone 으로 알린다 — 요청 전체가 404 가 되지 않는다.
func TestSyncWatchAllReportsATeamYouAreNoLongerIn(t *testing.T) {
	env := newWatchTestEnv(t)
	hub := env.hub(t, time.Hour)
	router := env.router(t, httpserver.RouterConfig{SyncWatch: hub, SyncWatchHold: 10 * time.Second})
	owner := newWatchTestAccount(t, router, "all-gone-owner@example.com")
	member := newWatchTestAccount(t, router, "all-gone-member@example.com")
	teamID := createTeamOverHTTP(t, router, owner, "Acme")
	other := createTeamOverHTTP(t, router, owner, "Other")
	addMemberOverHTTP(t, router, teamID, owner, member)
	addMemberOverHTTP(t, router, other, owner, member)

	personal, teams := knownOf(currentWatchAll(t, router, member, teamID, other))
	waiting := watchAllAsync(t, router, hub, member, personal, teams)
	var members struct {
		Members []struct {
			UserID string `json:"userId"`
		} `json:"members"`
	}
	decodeJSON(t, teamCall(router, owner, http.MethodGet, "/teams/"+teamID+"/members", "", nil), &members)
	expectStatus(t, teamCall(router, owner, http.MethodPost, "/teams/"+teamID+"/members/"+members.Members[1].UserID+"/remove", "", nil), http.StatusNoContent, "remove")
	woke := awaitWatch(t, waiting, 2*time.Second, "removed member's watch-all")
	expectStatus(t, woke, http.StatusOK, "removed member's watch-all")
	var state watchAllState
	decodeJSON(t, woke, &state)
	if !state.Teams[teamID].Gone || state.Teams[other].Gone || state.Teams[other].ETag != teams[other] {
		t.Fatalf("state = %+v", state)
	}

	// 처음부터 멤버가 아닌 팀(다른 사람의 팀·없는 팀)도 gone 이다 — 팀이 있는지 알리지 않는다.
	stranger := uuid.NewString()
	state = currentWatchAll(t, router, member, teamID, stranger)
	if !state.Teams[teamID].Gone || !state.Teams[stranger].Gone || state.Teams[stranger].ETag != "" {
		t.Fatalf("state = %+v", state)
	}

	// 새로 연 팀처럼 아는 값이 비어 있어도, 개인이 그대로여도 빠진 팀은 바로 알린다(기다리지 않는다).
	state = watchAllAnswersAtOnce(t, router, member, state.Personal.ETag, map[string]string{teamID: ""}, nil, "gone team without a known value")
	if !state.Teams[teamID].Gone {
		t.Fatalf("state = %+v", state)
	}
}

// 기다리는 사이 계정이 지워지면 401 이다 — 앱은 로그인으로 돌아간다(개인 감시와 같다).
func TestSyncWatchAllTellsADeletedAccountToSignIn(t *testing.T) {
	env := newWatchTestEnv(t)
	hub := env.hub(t, time.Hour)
	router := env.router(t, httpserver.RouterConfig{SyncWatch: hub, SyncWatchHold: 10 * time.Second})
	owner := newWatchTestAccount(t, router, "all-delete-owner@example.com")
	member := newWatchTestAccount(t, router, "all-delete-member@example.com")
	teamID := createTeamOverHTTP(t, router, owner, "Acme")
	addMemberOverHTTP(t, router, teamID, owner, member)

	personal, teams := knownOf(currentWatchAll(t, router, member, teamID))
	waiting := watchAllAsync(t, router, hub, member, personal, teams)
	deletion := httptest.NewRecorder()
	router.ServeHTTP(deletion, vaultTestRequest(http.MethodDelete, "/auth/account", "", member.token, vaultE2EECapableVersion))
	if deletion.Code != http.StatusNoContent {
		t.Fatalf("delete account failed: %d %s", deletion.Code, deletion.Body.String())
	}
	expectStatus(t, awaitWatch(t, waiting, 2*time.Second, "watch-all after account deletion"), http.StatusUnauthorized, "watch-all after account deletion")
}

// 다른 기기 몫의 신호로 깨어도(이 기기는 이미 그 값이다) 답하지 않고 남은 시간을 더 기다린다.
func TestSyncWatchAllKeepsWaitingWhenWokenForAnotherDevice(t *testing.T) {
	env := newWatchTestEnv(t)
	hub := env.hub(t, time.Hour)
	router := env.router(t, httpserver.RouterConfig{SyncWatch: hub, SyncWatchHold: 600 * time.Millisecond})
	owner := newWatchTestAccount(t, router, "all-spurious@example.com")
	teamID := createTeamOverHTTP(t, router, owner, "Acme")

	personal, teams := knownOf(currentWatchAll(t, router, owner, teamID))
	started := time.Now()
	waiting := watchAllAsync(t, router, hub, owner, personal, teams)
	hub.NotifyTeamForTest(teamID)
	recorder := awaitWatch(t, waiting, 3*time.Second, "watch-all woken for another device")
	expectStatus(t, recorder, http.StatusNotModified, "watch-all woken for another device")
	if elapsed := time.Since(started); elapsed < 400*time.Millisecond {
		t.Fatalf("watch-all answered after %v, before the hold", elapsed)
	}
}

func TestSyncWatchAllTimesOutWithNotModified(t *testing.T) {
	env := newWatchTestEnv(t)
	hub := env.hub(t, time.Hour)
	router := env.router(t, httpserver.RouterConfig{SyncWatch: hub, SyncWatchHold: 400 * time.Millisecond})
	owner := newWatchTestAccount(t, router, "all-timeout@example.com")
	teamID := createTeamOverHTTP(t, router, owner, "Acme")

	personal, teams := knownOf(currentWatchAll(t, router, owner, teamID))
	started := time.Now()
	recorder := awaitWatch(t, watchAllAsync(t, router, hub, owner, personal, teams), 3*time.Second, "idle watch-all")
	expectStatus(t, recorder, http.StatusNotModified, "idle watch-all")
	if elapsed := time.Since(started); elapsed < 300*time.Millisecond {
		t.Fatalf("watch-all answered after %v, before the hold", elapsed)
	}
	if hub.WaitersForTest() != 0 {
		t.Fatalf("waiters left behind: %d", hub.WaitersForTest())
	}
}

// 다른 서버로 들어온 변경도 묶음 확인이 잡는다(서버 여러 대, DB 하나).
func TestSyncWatchAllWakesWhenThePushLandsOnAnotherServer(t *testing.T) {
	env := newWatchTestEnv(t)
	hubA := env.hub(t, 20*time.Millisecond)
	routerA := env.router(t, httpserver.RouterConfig{SyncWatch: hubA, SyncWatchHold: 10 * time.Second})
	routerB := env.router(t, httpserver.RouterConfig{SyncWatch: env.hub(t, time.Hour)})
	owner := newWatchTestAccount(t, routerA, "all-other-server@example.com")
	teamID := createTeamOverHTTP(t, routerA, owner, "Acme")

	personal, teams := knownOf(currentWatchAll(t, routerA, owner, teamID))
	waiting := watchAllAsync(t, routerA, hubA, owner, personal, teams)
	pushTeamHost(t, routerB, owner, teamID, "x")
	expectStatus(t, awaitWatch(t, waiting, 2*time.Second, "watch-all on server A"), http.StatusOK, "watch-all on server A")
}

func TestSyncWatchAllRejectsAMalformedRequest(t *testing.T) {
	env := newWatchTestEnv(t)
	router := env.router(t, httpserver.RouterConfig{SyncWatch: env.hub(t, time.Hour)})
	owner := newWatchTestAccount(t, router, "all-bad@example.com")

	expectStatus(t, watchAllCall(router, owner, "", map[string]string{"not-a-team": ""}, nil), http.StatusBadRequest, "invalid team id")
	tooMany := map[string]string{}
	for index := 0; index < 201; index++ {
		tooMany[uuid.NewString()] = ""
	}
	expectStatus(t, watchAllCall(router, owner, "", tooMany, nil), http.StatusBadRequest, "too many teams")
	expectStatus(t, teamCall(router, owner, http.MethodPost, "/sync/watch/all", "{not json", nil), http.StatusBadRequest, "not json")
	unauthenticated := httptest.NewRecorder()
	router.ServeHTTP(unauthenticated, httptest.NewRequest(http.MethodPost, "/sync/watch/all", strings.NewReader(`{}`)))
	expectStatus(t, unauthenticated, http.StatusUnauthorized, "no token")
}

// 이 앱 버전이 그 팀 데이터 수준을 못 다루면 그 팀만 outdated 다(팀 감시의 426 과 같다).
func TestSyncWatchAllMarksATeamTheClientIsTooOldFor(t *testing.T) {
	restore := httpserver.SetTeamDataFloorMinimumVersionsForTest(map[int]map[string]string{1: {"desktop": "9.0.0"}})
	defer restore()
	env := newWatchTestEnv(t)
	router := env.router(t, httpserver.RouterConfig{SyncWatch: env.hub(t, time.Hour)})
	owner := newWatchTestAccount(t, router, "all-floor@example.com")
	gated := createTeamOverHTTP(t, router, owner, "New format")
	plain := createTeamOverHTTP(t, router, owner, "Old format")
	expectStatus(t, teamCall(router, owner, http.MethodPost, "/teams/"+gated+"/sync",
		`{"hosts":[{"id":"h1","encrypted_payload":"x","updated_at":"2026-10-19T01:00:00.000Z"}]}`,
		map[string]string{"X-Dolgate-Sync-Data-Floor": "1"}), http.StatusAccepted, "push raising floor")

	recorder := watchAllCall(router, owner, "", map[string]string{gated: "", plain: ""},
		map[string]string{"X-Dolgate-Client": "desktop", "X-Dolgate-Client-Version": "1.9.14"})
	expectStatus(t, recorder, http.StatusOK, "old desktop watch-all")
	var state watchAllState
	decodeJSON(t, recorder, &state)
	if !state.Teams[gated].Outdated || state.Teams[plain].Outdated || state.Teams[plain].ETag == "" {
		t.Fatalf("state = %+v", state)
	}

	// 아는 값이 비어 있어도, 개인이 그대로여도 바로 알린다(기다리지 않는다).
	state = watchAllAnswersAtOnce(t, router, owner, state.Personal.ETag, map[string]string{gated: ""},
		map[string]string{"X-Dolgate-Client": "desktop", "X-Dolgate-Client-Version": "1.9.14"}, "outdated team without a known value")
	if !state.Teams[gated].Outdated {
		t.Fatalf("state = %+v", state)
	}
}

// 압축 프록시가 ETag 를 W/ 로 약하게 바꿔 돌려줘도 같은 값으로 보고 기다린다.
func TestSyncWatchAllTreatsWeakETagsAsTheSameValue(t *testing.T) {
	env := newWatchTestEnv(t)
	hub := env.hub(t, time.Hour)
	router := env.router(t, httpserver.RouterConfig{SyncWatch: hub, SyncWatchHold: 400 * time.Millisecond})
	owner := newWatchTestAccount(t, router, "all-weak@example.com")
	teamID := createTeamOverHTTP(t, router, owner, "Acme")

	personal, teams := knownOf(currentWatchAll(t, router, owner, teamID))
	teams[teamID] = "W/" + teams[teamID]
	recorder := awaitWatch(t, watchAllAsync(t, router, hub, owner, "W/"+personal, teams), 3*time.Second, "weak watch-all")
	expectStatus(t, recorder, http.StatusNotModified, "weak watch-all")
}

func TestServerInfoAdvertisesWatchAll(t *testing.T) {
	env := newWatchTestEnv(t)
	router := env.router(t, httpserver.RouterConfig{SyncWatch: env.hub(t, time.Hour)})
	recorder := httptest.NewRecorder()
	router.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/api/info", nil))
	expectStatus(t, recorder, http.StatusOK, "server info")
	var info struct {
		Capabilities struct {
			Sync struct {
				WatchAll bool `json:"watchAll"`
			} `json:"sync"`
		} `json:"capabilities"`
	}
	decodeJSON(t, recorder, &info)
	if !info.Capabilities.Sync.WatchAll {
		t.Fatalf("server info = %s", recorder.Body.String())
	}
}
