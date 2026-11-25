package http_test

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"sort"
	"testing"
	"time"

	"github.com/gin-gonic/gin"

	httpserver "dolssh/services/sync-api/internal/http"
)

// 감시 하나(GET /sync/watch?teams=) — 개인 리비전과 팀 쪽 값(팀 목록 리비전, 팀마다 팀 칸·내 칸)을 함께 기다린다. 앱은
// 지난 답의 teamsState 를 그대로 돌려준다.

type watchTeamsAnswer struct {
	Revision      int64 `json:"revision"`
	TeamsRevision int64 `json:"teamsRevision"`
	Teams         map[string]struct {
		Revision        int64 `json:"revision"`
		PrivateRevision int64 `json:"privateRevision"`
	} `json:"teams"`
	TeamsState string `json:"teamsState"`
}

// known 은 이 답을 다 받은 앱이 다음 감시에 보낼 값이다(If-None-Match, ?teams=).
func (answer watchTeamsAnswer) known() (string, string) {
	return fmt.Sprintf("\"%d\"", answer.Revision), answer.TeamsState
}

func watchTeamsCall(router *gin.Engine, account *watchTestAccount, personal string, teams string) *httptest.ResponseRecorder {
	headers := map[string]string{}
	if personal != "" {
		headers["If-None-Match"] = personal
	}
	return teamCall(router, account, http.MethodGet, "/sync/watch?teams="+url.QueryEscape(teams), "", headers)
}

// currentWatchTeams 는 지금 값을 받는다(아는 값 없이 물어 바로 답을 받는다).
func currentWatchTeams(t *testing.T, router *gin.Engine, account *watchTestAccount) watchTeamsAnswer {
	t.Helper()
	return decodeWatchTeams(t, watchTeamsCall(router, account, "", ""), "first watch")
}

func decodeWatchTeams(t *testing.T, recorder *httptest.ResponseRecorder, what string) watchTeamsAnswer {
	t.Helper()
	expectStatus(t, recorder, http.StatusOK, what)
	var answer watchTeamsAnswer
	decodeJSON(t, recorder, &answer)
	if answer.Teams == nil || answer.TeamsState == "" {
		t.Fatalf("%s: answer without the team side: %s", what, recorder.Body.String())
	}
	if etag := recorder.Header().Get("ETag"); etag != fmt.Sprintf("\"%d\"", answer.Revision) {
		t.Fatalf("%s: ETag %q, want the personal revision %d", what, etag, answer.Revision)
	}
	return answer
}

// watchTeamsAsync 는 감시를 고루틴에서 걸고, 허브에 실제로 걸릴 때까지 기다린다(사용자 묶음 + 팀 수만큼 걸린다).
func watchTeamsAsync(t *testing.T, router *gin.Engine, hub *httpserver.SyncWatchHub, account *watchTestAccount, known watchTeamsAnswer) <-chan *httptest.ResponseRecorder {
	t.Helper()
	before := hub.WaitersForTest()
	personal, teams := known.known()
	result := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		result <- watchTeamsCall(router, account, personal, teams)
	}()
	deadline := time.Now().Add(5 * time.Second)
	for hub.WaitersForTest() < before+1+len(known.Teams) {
		select {
		case recorder := <-result:
			t.Fatalf("watch answered before waiting: %d %s", recorder.Code, recorder.Body.String())
		default:
		}
		if time.Now().After(deadline) {
			t.Fatal("watch never started waiting")
		}
		time.Sleep(2 * time.Millisecond)
	}
	return result
}

func pushTeamHost(t *testing.T, router *gin.Engine, account *watchTestAccount, teamID string, payload string) {
	t.Helper()
	expectStatus(t, teamCall(router, account, http.MethodPost, "/teams/"+teamID+"/sync",
		`{"hosts":[{"id":"h1","encrypted_payload":"`+payload+`","updated_at":"2026-10-19T01:00:00.000Z"}]}`, nil), http.StatusAccepted, "team push")
}

func TestSyncWatchTeamsAnswersAtOnceWithEveryCurrentValue(t *testing.T) {
	env := newWatchTestEnv(t)
	router := env.router(t, httpserver.RouterConfig{SyncWatch: env.hub(t, time.Hour), SyncWatchHold: 10 * time.Second})
	owner := newWatchTestAccount(t, router, "teams-now@example.com")
	first := createTeamOverHTTP(t, router, owner, "First")
	second := createTeamOverHTTP(t, router, owner, "Second")
	pushTeamHost(t, router, owner, second, "x")
	personalRevision := owner.push(t, router)

	answer := currentWatchTeams(t, router, owner)
	if answer.Revision != personalRevision || answer.TeamsRevision != 2 || len(answer.Teams) != 2 ||
		answer.Teams[second].Revision != 1 || answer.Teams[first].Revision != 0 {
		t.Fatalf("answer = %+v, want personal %d, teams revision 2 (two creates), second at 1", answer, personalRevision)
	}

	// 아는 표가 지금과 다르면(옛 표) 기다리지 않는다.
	personal, _ := answer.known()
	again := decodeWatchTeams(t, watchTeamsAnswersWithin(t, router, owner, personal, "stale", 2*time.Second), "stale team state")
	if again.TeamsState != answer.TeamsState {
		t.Fatalf("team state moved without a change: %q -> %q", answer.TeamsState, again.TeamsState)
	}
}

func watchTeamsAnswersWithin(t *testing.T, router *gin.Engine, account *watchTestAccount, personal string, teams string, within time.Duration) *httptest.ResponseRecorder {
	t.Helper()
	result := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		result <- watchTeamsCall(router, account, personal, teams)
	}()
	return awaitWatch(t, result, within, "watch that should answer at once")
}

func TestSyncWatchTeamsWakesTheMomentAnyOfManyTeamsChanges(t *testing.T) {
	env := newWatchTestEnv(t)
	hub := env.hub(t, time.Hour)
	router := env.router(t, httpserver.RouterConfig{SyncWatch: hub, SyncWatchHold: 10 * time.Second})
	owner := newWatchTestAccount(t, router, "teams-many-owner@example.com")
	member := newWatchTestAccount(t, router, "teams-many-member@example.com")
	teamIDs := []string{}
	for index := 0; index < 3; index++ {
		teamID := createTeamOverHTTP(t, router, owner, fmt.Sprintf("Team %d", index))
		addMemberOverHTTP(t, router, teamID, owner, member)
		teamIDs = append(teamIDs, teamID)
	}

	known := currentWatchTeams(t, router, member)
	waiting := watchTeamsAsync(t, router, hub, member, known)
	pushTeamHost(t, router, owner, teamIDs[1], "x")
	answer := decodeWatchTeams(t, awaitWatch(t, waiting, 2*time.Second, "member watch after a push to the second team"), "member watch after a push")
	if answer.Teams[teamIDs[1]].Revision != 1 || answer.Revision != known.Revision || answer.TeamsRevision != known.TeamsRevision {
		t.Fatalf("answer = %+v, known %+v", answer, known)
	}
	for _, teamID := range []string{teamIDs[0], teamIDs[2]} {
		if answer.Teams[teamID] != known.Teams[teamID] {
			t.Fatalf("untouched team %s = %+v, want %+v", teamID, answer.Teams[teamID], known.Teams[teamID])
		}
	}
}

func TestSyncWatchTeamsWakesOnAPersonalChange(t *testing.T) {
	env := newWatchTestEnv(t)
	hub := env.hub(t, time.Hour)
	router := env.router(t, httpserver.RouterConfig{SyncWatch: hub, SyncWatchHold: 10 * time.Second})
	owner := newWatchTestAccount(t, router, "teams-personal@example.com")
	createTeamOverHTTP(t, router, owner, "Acme")

	known := currentWatchTeams(t, router, owner)
	waiting := watchTeamsAsync(t, router, hub, owner, known)
	revision := owner.push(t, router)
	answer := decodeWatchTeams(t, awaitWatch(t, waiting, 2*time.Second, "watch after a personal push"), "watch after a personal push")
	if answer.Revision != revision || answer.TeamsState != known.TeamsState {
		t.Fatalf("answer = %+v, known %+v", answer, known)
	}
}

// 내 칸이 바뀌면 내 기기만 깨어난다 — 다른 멤버는 대기 시간이 다 돼 304 다.
func TestSyncWatchTeamsWakesOnlyTheOwnerOfAPrivateSlot(t *testing.T) {
	env := newWatchTestEnv(t)
	hub := env.hub(t, time.Hour)
	router := env.router(t, httpserver.RouterConfig{SyncWatch: hub, SyncWatchHold: 400 * time.Millisecond})
	owner := newWatchTestAccount(t, router, "teams-private-owner@example.com")
	member := newWatchTestAccount(t, router, "teams-private-member@example.com")
	teamID := createTeamOverHTTP(t, router, owner, "Acme")
	addMemberOverHTTP(t, router, teamID, owner, member)

	ownerWaiting := watchTeamsAsync(t, router, hub, owner, currentWatchTeams(t, router, owner))
	memberWaiting := watchTeamsAsync(t, router, hub, member, currentWatchTeams(t, router, member))
	expectStatus(t, teamCall(router, owner, http.MethodPut, "/teams/"+teamID+"/me",
		`{"hostPrefs":[{"id":"h1","encrypted_payload":"mine","updated_at":"2026-10-19T01:00:00.000Z"}]}`, epochHeader(owner)), http.StatusAccepted, "owner private push")
	answer := decodeWatchTeams(t, awaitWatch(t, ownerWaiting, 2*time.Second, "owner watch after private push"), "owner watch after private push")
	if answer.Teams[teamID].PrivateRevision != 1 {
		t.Fatalf("owner answer = %+v", answer)
	}
	expectStatus(t, awaitWatch(t, memberWaiting, 2*time.Second, "member watch"), http.StatusNotModified, "member watch after the owner's private push")
}

// 팀 목록이 바뀌면 그 목록이 바뀐 사람들이 깨어나 팀 목록 리비전이 오른 답을 받는다. 빠진 팀은 답에 없다.
func TestSyncWatchTeamsWakesOnTeamListChanges(t *testing.T) {
	env := newWatchTestEnv(t)
	hub := env.hub(t, time.Hour)
	router := env.router(t, httpserver.RouterConfig{SyncWatch: hub, SyncWatchHold: 10 * time.Second})
	owner := newWatchTestAccount(t, router, "teams-list-owner@example.com")
	member := newWatchTestAccount(t, router, "teams-list-member@example.com")
	teamID := createTeamOverHTTP(t, router, owner, "Acme")
	other := createTeamOverHTTP(t, router, owner, "Other")
	addMemberOverHTTP(t, router, teamID, owner, member)
	addMemberOverHTTP(t, router, other, owner, member)

	// 이름 바꾸기 — 멤버 모두.
	ownerKnown := currentWatchTeams(t, router, owner)
	memberKnown := currentWatchTeams(t, router, member)
	ownerWaiting := watchTeamsAsync(t, router, hub, owner, ownerKnown)
	memberWaiting := watchTeamsAsync(t, router, hub, member, memberKnown)
	expectStatus(t, teamCall(router, owner, http.MethodPatch, "/teams/"+teamID, `{"name":"Renamed"}`, nil), http.StatusNoContent, "rename")
	for _, waiting := range []struct {
		result <-chan *httptest.ResponseRecorder
		known  watchTeamsAnswer
		who    string
	}{{ownerWaiting, ownerKnown, "owner"}, {memberWaiting, memberKnown, "member"}} {
		answer := decodeWatchTeams(t, awaitWatch(t, waiting.result, 2*time.Second, waiting.who+" watch after rename"), waiting.who+" watch after rename")
		if answer.TeamsRevision != waiting.known.TeamsRevision+1 || answer.Teams[teamID] != waiting.known.Teams[teamID] {
			t.Fatalf("%s answer after rename = %+v, known %+v", waiting.who, answer, waiting.known)
		}
	}

	// 빼기 — 빠진 사람에게서는 그 팀이 사라지고, 다른 팀은 그대로다.
	memberKnown = currentWatchTeams(t, router, member)
	memberWaiting = watchTeamsAsync(t, router, hub, member, memberKnown)
	memberID := teamMemberIDByEmail(t, router, owner, teamID, "teams-list-member@example.com")
	expectStatus(t, teamCall(router, owner, http.MethodPost, "/teams/"+teamID+"/members/"+memberID+"/remove", "", nil), http.StatusNoContent, "remove")
	answer := decodeWatchTeams(t, awaitWatch(t, memberWaiting, 2*time.Second, "removed member's watch"), "removed member's watch")
	if _, still := answer.Teams[teamID]; still || answer.Teams[other] != memberKnown.Teams[other] || answer.TeamsRevision <= memberKnown.TeamsRevision {
		t.Fatalf("removed member's answer = %+v, known %+v", answer, memberKnown)
	}
}

// 출시된 앱의 감시(?teams= 없음)는 모양이 그대로다 — {revision} 만 싣고, 팀 쪽 변화에는 답하지 않는다(그 앱은 팀을
// 모른다). 팀 목록 리비전이 올라 깨어나도 다시 기다린다.
func TestSyncWatchWithoutTeamsKeepsTheReleasedShape(t *testing.T) {
	env := newWatchTestEnv(t)
	hub := env.hub(t, time.Hour)
	router := env.router(t, httpserver.RouterConfig{SyncWatch: hub, SyncWatchHold: 500 * time.Millisecond})
	owner := newWatchTestAccount(t, router, "teams-released@example.com")
	revision := owner.push(t, router)
	etag := owner.currentETag(t, router)

	teamID := createTeamOverHTTP(t, router, owner, "Acme")
	waiting := owner.watchAsync(t, router, hub, etag)
	expectStatus(t, teamCall(router, owner, http.MethodPatch, "/teams/"+teamID, `{"name":"Renamed"}`, nil), http.StatusNoContent, "rename")
	pushTeamHost(t, router, owner, teamID, "x")
	expectStatus(t, awaitWatch(t, waiting, 2*time.Second, "released watch during team changes"), http.StatusNotModified, "released watch during team changes")

	waiting = owner.watchAsync(t, router, hub, etag)
	next := owner.push(t, router)
	recorder := awaitWatch(t, waiting, 2*time.Second, "released watch after a personal push")
	assertWatchChanged(t, recorder, next)
	var body map[string]any
	if err := json.Unmarshal(recorder.Body.Bytes(), &body); err != nil || len(body) != 1 {
		t.Fatalf("released watch body = %s (%v), want only revision", recorder.Body.String(), err)
	}
	if next != revision+1 {
		t.Fatalf("personal revision %d -> %d: team changes moved the personal revision", revision, next)
	}
}

// 기다리는 사이 계정이 지워지면 401 이다 — 앱은 로그인으로 돌아간다.
func TestSyncWatchTeamsTellsADeletedAccountToSignIn(t *testing.T) {
	env := newWatchTestEnv(t)
	hub := env.hub(t, time.Hour)
	router := env.router(t, httpserver.RouterConfig{SyncWatch: hub, SyncWatchHold: 10 * time.Second})
	owner := newWatchTestAccount(t, router, "teams-delete-owner@example.com")
	member := newWatchTestAccount(t, router, "teams-delete-member@example.com")
	teamID := createTeamOverHTTP(t, router, owner, "Acme")
	addMemberOverHTTP(t, router, teamID, owner, member)

	waiting := watchTeamsAsync(t, router, hub, member, currentWatchTeams(t, router, member))
	ownerWaiting := watchTeamsAsync(t, router, hub, owner, currentWatchTeams(t, router, owner))
	deletion := httptest.NewRecorder()
	router.ServeHTTP(deletion, vaultTestRequest(http.MethodDelete, "/auth/account", "", member.token, vaultE2EECapableVersion))
	if deletion.Code != http.StatusNoContent {
		t.Fatalf("delete account failed: %d %s", deletion.Code, deletion.Body.String())
	}
	expectStatus(t, awaitWatch(t, waiting, 2*time.Second, "watch after account deletion"), http.StatusUnauthorized, "watch after account deletion")
	// 같은 팀 사람은 멤버 수가 바뀌어 팀 목록 리비전이 오른 답을 받는다.
	decodeWatchTeams(t, awaitWatch(t, ownerWaiting, 2*time.Second, "owner watch after the member's deletion"), "owner watch after the member's deletion")
}

// 다른 기기 몫의 신호로 깨어도(이 기기는 이미 그 값이다) 답하지 않고 남은 시간을 더 기다린다.
func TestSyncWatchTeamsKeepsWaitingWhenWokenForAnotherDevice(t *testing.T) {
	env := newWatchTestEnv(t)
	hub := env.hub(t, time.Hour)
	router := env.router(t, httpserver.RouterConfig{SyncWatch: hub, SyncWatchHold: 600 * time.Millisecond})
	owner := newWatchTestAccount(t, router, "teams-spurious@example.com")
	teamID := createTeamOverHTTP(t, router, owner, "Acme")

	known := currentWatchTeams(t, router, owner)
	started := time.Now()
	waiting := watchTeamsAsync(t, router, hub, owner, known)
	hub.NotifyTeamForTest(teamID)
	recorder := awaitWatch(t, waiting, 3*time.Second, "watch woken for another device")
	expectStatus(t, recorder, http.StatusNotModified, "watch woken for another device")
	if elapsed := time.Since(started); elapsed < 400*time.Millisecond {
		t.Fatalf("watch answered after %v, before the hold", elapsed)
	}
	if hub.WaitersForTest() != 0 {
		t.Fatalf("waiters left behind: %d", hub.WaitersForTest())
	}
}

// 다른 서버로 들어온 변경도 묶음 확인이 잡는다(서버 여러 대, DB 하나) — 팀 칸도, 팀 목록도.
func TestSyncWatchTeamsWakesWhenTheChangeLandsOnAnotherServer(t *testing.T) {
	env := newWatchTestEnv(t)
	hubA := env.hub(t, 20*time.Millisecond)
	routerA := env.router(t, httpserver.RouterConfig{SyncWatch: hubA, SyncWatchHold: 10 * time.Second})
	routerB := env.router(t, httpserver.RouterConfig{SyncWatch: env.hub(t, time.Hour)})
	owner := newWatchTestAccount(t, routerA, "teams-other-server@example.com")
	teamID := createTeamOverHTTP(t, routerA, owner, "Acme")

	waiting := watchTeamsAsync(t, routerA, hubA, owner, currentWatchTeams(t, routerA, owner))
	pushTeamHost(t, routerB, owner, teamID, "x")
	decodeWatchTeams(t, awaitWatch(t, waiting, 2*time.Second, "watch on server A after a team push"), "watch on server A after a team push")

	known := currentWatchTeams(t, routerA, owner)
	waiting = watchTeamsAsync(t, routerA, hubA, owner, known)
	expectStatus(t, teamCall(routerB, owner, http.MethodPatch, "/teams/"+teamID, `{"name":"Renamed"}`, nil), http.StatusNoContent, "rename on server B")
	answer := decodeWatchTeams(t, awaitWatch(t, waiting, 2*time.Second, "watch on server A after a rename"), "watch on server A after a rename")
	if answer.TeamsRevision != known.TeamsRevision+1 {
		t.Fatalf("answer = %+v, known %+v", answer, known)
	}
}

// 압축 프록시가 ETag 를 W/ 로 약하게 바꿔 돌려줘도 같은 값으로 보고 기다린다.
func TestSyncWatchTeamsTreatsWeakETagsAsTheSameValue(t *testing.T) {
	env := newWatchTestEnv(t)
	hub := env.hub(t, time.Hour)
	router := env.router(t, httpserver.RouterConfig{SyncWatch: hub, SyncWatchHold: 400 * time.Millisecond})
	owner := newWatchTestAccount(t, router, "teams-weak@example.com")
	createTeamOverHTTP(t, router, owner, "Acme")

	known := currentWatchTeams(t, router, owner)
	personal, teams := known.known()
	result := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		result <- watchTeamsCall(router, owner, "W/"+personal, teams)
	}()
	expectStatus(t, awaitWatch(t, result, 3*time.Second, "weak watch"), http.StatusNotModified, "weak watch")
}

// 팀 목록 리비전은 그 사람의 GET /teams 답이 바뀌는 일마다 오른다 — 누가 오르는지를 일마다 본다. 개인 리비전은 그대로다.
func TestTeamsRevisionRisesForEveryoneWhoseTeamListChanged(t *testing.T) {
	env := newWatchTestEnv(t)
	router := env.router(t, httpserver.RouterConfig{SyncWatch: env.hub(t, time.Hour)})
	owner := newWatchTestAccount(t, router, "list-owner@example.com")
	member := newWatchTestAccount(t, router, "list-member@example.com")
	joiner := newWatchTestAccount(t, router, "list-joiner@example.com")
	outsider := newWatchTestAccount(t, router, "list-outsider@example.com")
	accounts := map[string]*watchTestAccount{"owner": owner, "member": member, "joiner": joiner, "outsider": outsider}

	teamsRevision := func(account *watchTestAccount) int64 {
		t.Helper()
		var list struct {
			TeamsRevision *int64 `json:"teamsRevision"`
		}
		decodeJSON(t, teamCall(router, account, http.MethodGet, "/teams", "", nil), &list)
		if list.TeamsRevision == nil {
			t.Fatal("GET /teams without teamsRevision")
		}
		return *list.TeamsRevision
	}
	personalETags := map[string]string{}
	for name, account := range accounts {
		personalETags[name] = account.currentETag(t, router)
	}
	step := func(what string, rise []string, action func()) {
		t.Helper()
		before := map[string]int64{}
		for name, account := range accounts {
			before[name] = teamsRevision(account)
		}
		action()
		risen := []string{}
		for name, account := range accounts {
			if teamsRevision(account) != before[name] {
				risen = append(risen, name)
			}
		}
		sort.Strings(risen)
		sort.Strings(rise)
		if fmt.Sprint(risen) != fmt.Sprint(rise) {
			t.Fatalf("%s: teams revision rose for %v, want %v", what, risen, rise)
		}
	}

	var teamID string
	step("create", []string{"owner"}, func() { teamID = createTeamOverHTTP(t, router, owner, "Acme") })
	code, token := createInviteOverHTTP(t, router, owner, teamID, time.Hour)
	step("join", []string{"member", "owner"}, func() {
		expectStatus(t, joinOverHTTP(router, member, code, token), http.StatusOK, "join")
	})
	step("join again before the key copy", nil, func() {
		expectStatus(t, joinOverHTTP(router, member, code, token), http.StatusOK, "join again")
	})
	otherEpoch := map[string]string{"X-Dolgate-Vault-Epoch": fmt.Sprint(member.epoch + 1)}
	step("refused key copy", nil, func() {
		expectStatus(t, teamCall(router, member, http.MethodPut, "/teams/"+teamID+"/key", `{"wrappedTeamDek":"member-copy"}`, otherEpoch), http.StatusConflict, "put key with another vault epoch")
	})
	step("key copy", []string{"member"}, func() {
		expectStatus(t, teamCall(router, member, http.MethodPut, "/teams/"+teamID+"/key", `{"wrappedTeamDek":"member-copy"}`, epochHeader(member)), http.StatusNoContent, "put key")
	})
	step("invite link", nil, func() { createInviteOverHTTP(t, router, owner, teamID, time.Hour) })
	step("rename", []string{"member", "owner"}, func() {
		expectStatus(t, teamCall(router, owner, http.MethodPatch, "/teams/"+teamID, `{"name":"Renamed"}`, nil), http.StatusNoContent, "rename")
	})
	memberID := teamMemberIDByEmail(t, router, owner, teamID, "list-member@example.com")
	step("role", []string{"member"}, func() { setTeamRoleOverHTTP(t, router, owner, teamID, memberID, "admin") })
	step("team push", nil, func() { pushTeamHost(t, router, owner, teamID, "x") })
	step("ownership", []string{"member", "owner"}, func() {
		expectStatus(t, teamCall(router, owner, http.MethodPost, "/teams/"+teamID+"/owner", fmt.Sprintf(`{"userId":%q}`, memberID), nil), http.StatusNoContent, "transfer")
	})
	step("join by link", []string{"joiner", "member", "owner"}, func() { addMemberOverHTTP(t, router, teamID, member, joiner) })
	joinerID := teamMemberIDByEmail(t, router, member, teamID, "list-joiner@example.com")
	step("remove", []string{"joiner", "member", "owner"}, func() {
		expectStatus(t, teamCall(router, member, http.MethodPost, "/teams/"+teamID+"/members/"+joinerID+"/remove", "", nil), http.StatusNoContent, "remove")
	})
	step("leave", []string{"member", "owner"}, func() {
		expectStatus(t, teamCall(router, owner, http.MethodPost, "/teams/"+teamID+"/leave", "", nil), http.StatusOK, "leave")
	})
	addMemberOverHTTP(t, router, teamID, member, owner)
	step("delete", []string{"member", "owner"}, func() {
		expectStatus(t, teamCall(router, member, http.MethodDelete, "/teams/"+teamID, "", nil), http.StatusNoContent, "delete")
	})

	// 볼트 초기화 — 나와 같은 팀 사람들(멤버 수·잇는 소유자).
	teamID = createTeamOverHTTP(t, router, owner, "Again")
	addMemberOverHTTP(t, router, teamID, owner, member)
	step("vault reset", []string{"member", "owner"}, func() {
		expectStatus(t, teamCall(router, owner, http.MethodPost, "/auth/vault/reset", fmt.Sprintf(`{"expectedEpoch":%d}`, owner.epoch), nil), http.StatusOK, "vault reset")
	})

	// 팀 일은 개인 리비전을 올리지 않는다.
	for _, name := range []string{"member", "joiner", "outsider"} {
		if got := accounts[name].currentETag(t, router); got != personalETags[name] {
			t.Fatalf("%s personal revision moved with team changes: %s -> %s", name, personalETags[name], got)
		}
	}
}

// 팀 수준이 실제로 오를 때만 멤버 모두의 팀 목록이 바뀐다(dataFloor).
func TestTeamsRevisionRisesWhenTheTeamDataFloorRises(t *testing.T) {
	restore := httpserver.SetTeamDataFloorMinimumVersionsForTest(map[int]map[string]string{1: {"desktop": "1.0.0"}})
	defer restore()
	env := newWatchTestEnv(t)
	router := env.router(t, httpserver.RouterConfig{SyncWatch: env.hub(t, time.Hour)})
	owner := newWatchTestAccount(t, router, "floor-list-owner@example.com")
	member := newWatchTestAccount(t, router, "floor-list-member@example.com")
	teamID := createTeamOverHTTP(t, router, owner, "Acme")
	addMemberOverHTTP(t, router, teamID, owner, member)

	revision := func(account *watchTestAccount) int64 {
		t.Helper()
		var list struct {
			TeamsRevision int64 `json:"teamsRevision"`
		}
		decodeJSON(t, teamCall(router, account, http.MethodGet, "/teams", "", nil), &list)
		return list.TeamsRevision
	}
	floorPush := func() {
		t.Helper()
		expectStatus(t, teamCall(router, owner, http.MethodPost, "/teams/"+teamID+"/sync",
			`{"hosts":[{"id":"h1","encrypted_payload":"x","updated_at":"2026-10-19T01:00:00.000Z"}]}`,
			map[string]string{"X-Dolgate-Sync-Data-Floor": "1"}), http.StatusAccepted, "push with a data floor")
	}
	before := revision(member)
	floorPush()
	if revision(member) != before+1 {
		t.Fatalf("member teams revision %d -> %d, want +1 when the floor rose", before, revision(member))
	}
	floorPush()
	if revision(member) != before+1 {
		t.Fatalf("a push that kept the floor moved the teams revision")
	}
}
