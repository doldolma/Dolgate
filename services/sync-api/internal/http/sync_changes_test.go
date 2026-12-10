package http_test

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sort"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"

	httpserver "dolssh/services/sync-api/internal/http"
)

// 바뀐 것만 받기(GET /sync?since=, GET /teams/:id/sync?since=). since 를 주면 이 모양으로, 안 주면 예전처럼 통째로 답한다.

type syncChangesBody struct {
	Revision int64                       `json:"revision"`
	Full     bool                        `json:"full"`
	Records  map[string][]map[string]any `json:"records"`
}

func (body syncChangesBody) ids() []string {
	ids := []string{}
	for kind, records := range body.Records {
		for _, record := range records {
			label := kind + ":" + record["id"].(string)
			if deleted, ok := record["deleted_at"].(string); ok && deleted != "" {
				label += "(지움)"
			}
			ids = append(ids, label)
		}
	}
	sort.Strings(ids)
	return ids
}

func getSyncChanges(t *testing.T, router *gin.Engine, account *watchTestAccount, path string) syncChangesBody {
	t.Helper()
	recorder := teamCall(router, account, http.MethodGet, path, "", nil)
	expectStatus(t, recorder, http.StatusOK, "GET "+path)
	if cache := recorder.Header().Get("Cache-Control"); strings.HasPrefix(path, "/sync?") && cache != "no-store" {
		t.Fatalf("GET %s Cache-Control = %q, want no-store", path, cache)
	}
	var body syncChangesBody
	decodeJSON(t, recorder, &body)
	if body.Records == nil {
		t.Fatalf("GET %s records = null, want an object", path)
	}
	if etag := recorder.Header().Get("ETag"); etag != "\""+strconv.FormatInt(body.Revision, 10)+"\"" {
		t.Fatalf("GET %s ETag = %q, want the revision %d", path, etag, body.Revision)
	}
	return body
}

func requireChangesBody(t *testing.T, what string, got syncChangesBody, revision int64, full bool, ids ...string) {
	t.Helper()
	if ids == nil {
		ids = []string{}
	}
	gotIDs := got.ids()
	same := got.Revision == revision && got.Full == full && len(gotIDs) == len(ids)
	for index := 0; same && index < len(ids); index++ {
		same = gotIDs[index] == ids[index]
	}
	if !same {
		t.Fatalf("%s = {revision %d, full %v, %v}, want {revision %d, full %v, %v}", what, got.Revision, got.Full, gotIDs, revision, full, ids)
	}
}

func TestSyncChangesRoute(t *testing.T) {
	env := newWatchTestEnv(t)
	router := env.router(t, httpserver.RouterConfig{SyncWatch: env.hub(t, time.Hour)})
	account := newWatchTestAccount(t, router, "changes-route@example.com")
	epoch := strconv.FormatInt(account.epoch, 10)

	first := account.send(t, router, `{"hosts":[{"id":"h1","encrypted_payload":"one","updated_at":"2026-11-19T01:00:00.000Z"}]}`)
	requireChangesBody(t, "empty since", getSyncChanges(t, router, account, "/sync?since="), first, true, "hosts:h1")
	requireChangesBody(t, "since == revision", getSyncChanges(t, router, account, "/sync?since="+strconv.FormatInt(first, 10)+"&epoch="+epoch), first, false)

	second := account.send(t, router, `{"hosts":[{"id":"h2","encrypted_payload":"two","updated_at":"2026-11-19T01:00:00.000Z"},`+
		`{"id":"h1","encrypted_payload":"","updated_at":"2026-11-19T02:00:00.000Z","deleted_at":"2026-11-19T02:00:00.000Z"}]}`)
	requireChangesBody(t, "since first", getSyncChanges(t, router, account, "/sync?since="+strconv.FormatInt(first, 10)+"&epoch="+epoch), second, false, "hosts:h1(지움)", "hosts:h2")
	requireChangesBody(t, "unreadable since", getSyncChanges(t, router, account, "/sync?since=abc&epoch="+epoch), second, true, "hosts:h1(지움)", "hosts:h2")
	requireChangesBody(t, "no epoch", getSyncChanges(t, router, account, "/sync?since="+strconv.FormatInt(first, 10)), second, true, "hosts:h1(지움)", "hosts:h2")

	// 아는 리비전이 지금이면 since 와 상관없이 304 다(옛 서버도 같은 요청에 304 를 준다).
	current := "\"" + strconv.FormatInt(second, 10) + "\""
	expectStatus(t, teamCall(router, account, http.MethodGet, "/sync?since="+strconv.FormatInt(second, 10)+"&epoch="+epoch, "", map[string]string{"If-None-Match": current}),
		http.StatusNotModified, "since with a current If-None-Match")

	// since 가 없으면 출시된 모양(kind 마다 배열, 빈 kind 도) 그대로다.
	released := teamCall(router, account, http.MethodGet, "/sync", "", nil)
	expectStatus(t, released, http.StatusOK, "GET /sync without since")
	var snapshot map[string]json.RawMessage
	decodeJSON(t, released, &snapshot)
	if _, ok := snapshot["hosts"]; !ok || snapshot["records"] != nil || snapshot["full"] != nil || released.Header().Get("ETag") != current {
		t.Fatalf("GET /sync without since = %s (ETag %q)", released.Body.String(), released.Header().Get("ETag"))
	}

	unauthenticated := httptest.NewRecorder()
	router.ServeHTTP(unauthenticated, httptest.NewRequest(http.MethodGet, "/sync?since=", nil))
	expectStatus(t, unauthenticated, http.StatusUnauthorized, "GET /sync?since= without a token")
	gone := teamCall(router, account, http.MethodGet, "/sync/changes", "", nil)
	expectStatus(t, gone, http.StatusNotFound, "GET /sync/changes is gone")
}

func TestTeamSyncChangesRoute(t *testing.T) {
	env := newWatchTestEnv(t)
	router := env.router(t, httpserver.RouterConfig{SyncWatch: env.hub(t, time.Hour)})
	owner := newWatchTestAccount(t, router, "changes-owner@example.com")
	outsider := newWatchTestAccount(t, router, "changes-outsider@example.com")
	teamID := createTeamOverHTTP(t, router, owner, "Acme")
	path := "/teams/" + teamID + "/sync"

	expectStatus(t, teamCall(router, owner, http.MethodPost, path,
		`{"hosts":[{"id":"h1","encrypted_payload":"one","updated_at":"2026-11-19T01:00:00.000Z"}]}`, nil), http.StatusAccepted, "first team push")
	expectStatus(t, teamCall(router, owner, http.MethodPost, path,
		`{"hosts":[{"id":"h2","encrypted_payload":"two","updated_at":"2026-11-19T01:00:00.000Z"}]}`, nil), http.StatusAccepted, "second team push")

	requireChangesBody(t, "team empty since", getSyncChanges(t, router, owner, path+"?since="), 2, true, "hosts:h1", "hosts:h2")
	requireChangesBody(t, "team since 1", getSyncChanges(t, router, owner, path+"?since=1"), 2, false, "hosts:h2")
	requireChangesBody(t, "team since 2", getSyncChanges(t, router, owner, path+"?since=2"), 2, false)

	expectTeamCode(t, teamCall(router, outsider, http.MethodGet, path+"?since=1", "", nil), http.StatusNotFound, "team_not_found", "outsider team changes")
	expectStatus(t, teamCall(router, owner, http.MethodGet, path+"/changes", "", nil), http.StatusNotFound, "team /sync/changes is gone")
	expectStatus(t, teamCall(router, owner, http.MethodGet, path+"/watch", "", nil), http.StatusNotFound, "team /sync/watch is gone")
}

// 바뀐 것만 받기·팀까지 기다리기는 옛 길의 선택 값이라 /api/info 에 표시가 없다. 출시된 표시는 그대로다.
func TestServerInfoKeepsOnlyTheReleasedSyncFlags(t *testing.T) {
	router := createTestRouter(t)
	recorder := httptest.NewRecorder()
	router.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/api/info", nil))
	expectStatus(t, recorder, http.StatusOK, "GET /api/info")
	var info struct {
		Capabilities struct {
			Sync map[string]bool `json:"sync"`
		} `json:"capabilities"`
	}
	decodeJSON(t, recorder, &info)
	want := map[string]bool{"awsProfiles": true, "dataFloor": true, "watch": true}
	if len(info.Capabilities.Sync) != len(want) {
		t.Fatalf("capabilities.sync = %v, want %v", info.Capabilities.Sync, want)
	}
	for flag, value := range want {
		if info.Capabilities.Sync[flag] != value {
			t.Fatalf("capabilities.sync = %v, want %v", info.Capabilities.Sync, want)
		}
	}
}
