package http_test

import (
	"bytes"
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"

	httpserver "dolssh/services/sync-api/internal/http"
	"dolssh/services/sync-api/internal/store"
)

const personalHistoryBase = "/me/history"

type personalEventItem struct {
	Seq          int64  `json:"seq"`
	ID           string `json:"id"`
	Source       string `json:"source"`
	AuthorUserID string `json:"authorUserId"`
	AuthorEmail  string `json:"authorEmail"`
	CreatedAt    string `json:"createdAt"`
	ReceivedAt   string `json:"receivedAt"`
	Payload      string `json:"payload"`
}

type personalReplayItem struct {
	RecordingID    string `json:"recordingId"`
	AuthorUserID   string `json:"authorUserId"`
	AuthorEmail    string `json:"authorEmail"`
	State          string `json:"state"`
	SegmentCount   int64  `json:"segmentCount"`
	LastSegment    int64  `json:"lastSegment"`
	TotalBytes     int64  `json:"totalBytes"`
	CreatedAt      string `json:"createdAt"`
	LastActivityAt string `json:"lastActivityAt"`
	EndedAt        string `json:"endedAt"`
	Viewable       bool   `json:"viewable"`
}

// withEpoch 는 쓰기 요청 헤더다 — 볼트 세대에 더해 extra 를 싣는다.
func withEpoch(account *watchTestAccount, extra map[string]string) map[string]string {
	headers := epochHeader(account)
	for name, value := range extra {
		headers[name] = value
	}
	return headers
}

func putPersonalSegment(router *gin.Engine, account *watchTestAccount, recordingID string, index int, info string, data []byte) *httptest.ResponseRecorder {
	headers := withEpoch(account, map[string]string{"Content-Type": "application/octet-stream"})
	if info != "" {
		headers["X-Dolgate-Segment-Info"] = info
	}
	return teamCall(router, account, http.MethodPut,
		fmt.Sprintf("%s/replays/%s/segments/%d", personalHistoryBase, recordingID, index), string(data), headers)
}

func listPersonalEvents(t *testing.T, router *gin.Engine, account *watchTestAccount, query string) []personalEventItem {
	t.Helper()
	recorder := teamCall(router, account, http.MethodGet, personalHistoryBase+"/events"+query, "", nil)
	expectStatus(t, recorder, http.StatusOK, "list personal events")
	var body struct {
		Events []personalEventItem `json:"events"`
	}
	decodeJSON(t, recorder, &body)
	return body.Events
}

func listPersonalReplays(t *testing.T, router *gin.Engine, account *watchTestAccount, query string) []personalReplayItem {
	t.Helper()
	recorder := teamCall(router, account, http.MethodGet, personalHistoryBase+"/replays"+query, "", nil)
	expectStatus(t, recorder, http.StatusOK, "list personal replays")
	var body struct {
		Replays []personalReplayItem `json:"replays"`
	}
	decodeJSON(t, recorder, &body)
	return body.Replays
}

func storeUserID(t *testing.T, env *watchTestEnv, email string) string {
	t.Helper()
	user, err := env.store.GetUserByEmail(context.Background(), email)
	if err != nil {
		t.Fatalf("GetUserByEmail(%s) error = %v", email, err)
	}
	return user.ID
}

type historyCapabilities struct {
	Enabled                    bool  `json:"enabled"`
	EventMaxCount              int64 `json:"eventMaxCount"`
	ReplayMaxCount             int64 `json:"replayMaxCount"`
	ReplayMaxBytes             int64 `json:"replayMaxBytes"`
	ReplayMaxBytesPerRecording int64 `json:"replayMaxBytesPerRecording"`
	SegmentMaxBytes            int64 `json:"segmentMaxBytes"`
}

func readServerInfoHistory(t *testing.T, router *gin.Engine) (*historyCapabilities, *historyCapabilities) {
	t.Helper()
	recorder := httptest.NewRecorder()
	router.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/api/info", nil))
	expectStatus(t, recorder, http.StatusOK, "api info")
	var body struct {
		Capabilities struct {
			History *historyCapabilities `json:"history"`
			Teams   struct {
				History *historyCapabilities `json:"history"`
			} `json:"teams"`
		} `json:"capabilities"`
	}
	decodeJSON(t, recorder, &body)
	if body.Capabilities.History == nil || body.Capabilities.Teams.History == nil {
		t.Fatalf("history capabilities missing: %s", recorder.Body.String())
	}
	return body.Capabilities.History, body.Capabilities.Teams.History
}

func TestServerInfoCarriesPersonalHistoryLimits(t *testing.T) {
	env := newWatchTestEnv(t)
	router := env.router(t, httpserver.RouterConfig{SyncWatch: env.hub(t, time.Hour)})

	personal, team := readServerInfoHistory(t, router)
	if *personal != (historyCapabilities{Enabled: true, EventMaxCount: 100000, ReplayMaxCount: 10000, ReplayMaxBytes: 10240 << 20,
		ReplayMaxBytesPerRecording: 200 << 20, SegmentMaxBytes: 1 << 20}) {
		t.Fatalf("default personal history capabilities = %#v", personal)
	}
	// 팀 녹화 한도는 그대로 teams.history 에 있다.
	if team.ReplayMaxCount != 1000 || team.ReplayMaxBytes != 2048<<20 || team.ReplayMaxBytesPerRecording != 200<<20 || team.SegmentMaxBytes != 1<<20 {
		t.Fatalf("team history capabilities = %#v", team)
	}

	env.store.SetPersonalHistoryLimits(store.PersonalHistoryLimits{EventMaxCount: 70, ReplayMaxCount: 7, ReplayMaxBytes: 7 << 20, ReplayMaxBytesPerRecording: 1 << 20})
	personal, team = readServerInfoHistory(t, router)
	if *personal != (historyCapabilities{Enabled: true, EventMaxCount: 70, ReplayMaxCount: 7, ReplayMaxBytes: 7 << 20,
		ReplayMaxBytesPerRecording: 1 << 20, SegmentMaxBytes: 1 << 20}) {
		t.Fatalf("configured personal history capabilities = %#v", personal)
	}
	if team.ReplayMaxCount != 1000 {
		t.Fatalf("personal limits leaked into teams.history: %#v", team)
	}
}

func TestPersonalEventsOverHTTP(t *testing.T) {
	env := newWatchTestEnv(t)
	router := env.router(t, httpserver.RouterConfig{SyncWatch: env.hub(t, time.Hour)})
	alice := newWatchTestAccount(t, router, "http-personal-events-alice@example.com")
	bob := newWatchTestAccount(t, router, "http-personal-events-bob@example.com")
	aliceID := storeUserID(t, env, "http-personal-events-alice@example.com")
	path := personalHistoryBase + "/events"
	etagBefore := alice.currentETag(t, router)

	first, second := uuid.NewString(), uuid.NewString()
	// 본문에 쓴 사람을 적어도 서버는 로그인한 계정으로 붙인다.
	forged := fmt.Sprintf(`{"id":%q,"createdAt":%q,"payload":"sealed","authorUserId":"someone-else","authorEmail":"boss@example.com","source":"server"}`,
		second, time.Now().UTC().Format(time.RFC3339Nano))
	recorder := teamCall(router, alice, http.MethodPost, path, eventsBody(appEventJSON(first, "sealed"), forged), epochHeader(alice))
	expectStatus(t, recorder, http.StatusOK, "append events")
	if cacheControl := recorder.Header().Get("Cache-Control"); cacheControl != "no-store" {
		t.Fatalf("Cache-Control = %q, want no-store", cacheControl)
	}
	var appended struct {
		Accepted int `json:"accepted"`
	}
	decodeJSON(t, recorder, &appended)
	if appended.Accepted != 2 {
		t.Fatalf("accepted = %d, want 2", appended.Accepted)
	}
	// 응답을 못 받은 재시도 — 이미 받은 줄은 다시 세지 않는다.
	recorder = teamCall(router, alice, http.MethodPost, path, eventsBody(appEventJSON(first, "sealed")), epochHeader(alice))
	expectStatus(t, recorder, http.StatusOK, "re-append")
	decodeJSON(t, recorder, &appended)
	if appended.Accepted != 0 {
		t.Fatalf("retry accepted = %d, want 0", appended.Accepted)
	}

	events := listPersonalEvents(t, router, alice, "")
	if len(events) != 2 || events[0].ID != second || events[1].ID != first || events[0].Seq != events[1].Seq+1 {
		t.Fatalf("events = %#v", events)
	}
	for _, event := range events {
		if event.Source != "app" || event.AuthorUserID != aliceID || event.AuthorEmail != "http-personal-events-alice@example.com" ||
			event.ReceivedAt == "" || event.CreatedAt == "" || event.Payload != "sealed" {
			t.Fatalf("event = %#v", event)
		}
	}
	newer := listPersonalEvents(t, router, alice, fmt.Sprintf("?after=%d", events[1].Seq))
	if len(newer) != 1 || newer[0].ID != second {
		t.Fatalf("events after the first = %#v", newer)
	}
	older := listPersonalEvents(t, router, alice, fmt.Sprintf("?before=%d&limit=1", events[0].Seq))
	if len(older) != 1 || older[0].ID != first {
		t.Fatalf("one event before the newest = %#v", older)
	}
	expectStatus(t, teamCall(router, alice, http.MethodGet, path+"?after=-1", "", nil), http.StatusBadRequest, "negative after")
	expectStatus(t, teamCall(router, alice, http.MethodGet, path+"?limit=0", "", nil), http.StatusBadRequest, "zero limit")

	// 덧붙이기만 된다 — 고치거나 지우는 길이 없다.
	for _, method := range []string{http.MethodDelete, http.MethodPut, http.MethodPatch} {
		if recorder := teamCall(router, alice, method, path, "", epochHeader(alice)); recorder.Code < 400 {
			t.Fatalf("%s %s = %d, want no such route", method, path, recorder.Code)
		}
	}
	if recorder := teamCall(router, alice, http.MethodDelete, path+"/"+first, "", epochHeader(alice)); recorder.Code < 400 {
		t.Fatalf("DELETE one event = %d, want no such route", recorder.Code)
	}

	bad := map[string]string{
		"not a uuid":      eventsBody(appEventJSON("e1", "sealed")),
		"bad time":        eventsBody(fmt.Sprintf(`{"id":%q,"createdAt":"yesterday","payload":"p"}`, uuid.NewString())),
		"empty payload":   eventsBody(appEventJSON(uuid.NewString(), "")),
		"payload too big": eventsBody(appEventJSON(uuid.NewString(), strings.Repeat("p", 16*1024+1))),
		"no events":       eventsBody(),
		"not json":        `{"events":`,
	}
	tooMany := make([]string, 0, 101)
	for index := 0; index < 101; index++ {
		tooMany = append(tooMany, appEventJSON(uuid.NewString(), "p"))
	}
	bad["too many"] = eventsBody(tooMany...)
	for name, body := range bad {
		expectStatus(t, teamCall(router, alice, http.MethodPost, path, body, epochHeader(alice)), http.StatusBadRequest, name)
	}
	expectTeamCode(t, teamCall(router, alice, http.MethodPost, path, `{"events":[`+strings.Repeat(" ", 2<<20)+`]}`, epochHeader(alice)),
		http.StatusRequestEntityTooLarge, "team_request_too_large", "body too big")

	// 볼트 세대 펜스 — 없거나, 잘못됐거나, 지금 세대가 아니면 409 이고 아무것도 쓰지 않는다.
	fresh := eventsBody(appEventJSON(uuid.NewString(), "sealed"))
	for name, headers := range map[string]map[string]string{
		"no epoch header":  nil,
		"bad epoch header": {"X-Dolgate-Vault-Epoch": "abc"},
		"negative epoch":   {"X-Dolgate-Vault-Epoch": "-1"},
		"stale epoch":      {"X-Dolgate-Vault-Epoch": strconv.FormatInt(alice.epoch-1, 10)},
		"future epoch":     {"X-Dolgate-Vault-Epoch": strconv.FormatInt(alice.epoch+1, 10)},
	} {
		expectTeamCode(t, teamCall(router, alice, http.MethodPost, path, fresh, headers), http.StatusConflict, "vault_dek_mismatch", name)
	}
	if events := listPersonalEvents(t, router, alice, ""); len(events) != 2 {
		t.Fatalf("fenced appends wrote events: %#v", events)
	}

	// 다른 계정은 남의 기록을 보지 못한다. 같은 ID 를 써도 따로다.
	if events := listPersonalEvents(t, router, bob, ""); len(events) != 0 {
		t.Fatalf("bob sees events: %#v", events)
	}
	recorder = teamCall(router, bob, http.MethodPost, path, eventsBody(appEventJSON(first, "bob-sealed")), epochHeader(bob))
	expectStatus(t, recorder, http.StatusOK, "bob append")
	decodeJSON(t, recorder, &appended)
	if appended.Accepted != 1 {
		t.Fatalf("bob accepted = %d, want 1", appended.Accepted)
	}
	bobEvents := listPersonalEvents(t, router, bob, "")
	if len(bobEvents) != 1 || bobEvents[0].Payload != "bob-sealed" || bobEvents[0].AuthorEmail != "http-personal-events-bob@example.com" || bobEvents[0].Seq != 1 {
		t.Fatalf("bob events = %#v", bobEvents)
	}
	if events := listPersonalEvents(t, router, alice, ""); len(events) != 2 || events[1].Payload != "sealed" {
		t.Fatalf("alice events after bob's = %#v", events)
	}

	// 로그인 없이는 아무것도 못 한다.
	anonymous := httptest.NewRecorder()
	router.ServeHTTP(anonymous, httptest.NewRequest(http.MethodGet, path, nil))
	expectStatus(t, anonymous, http.StatusUnauthorized, "anonymous read")

	// 기록은 감시를 깨우지 않는다 — 개인 동기화 리비전이 그대로다.
	if etagAfter := alice.currentETag(t, router); etagAfter != etagBefore {
		t.Fatalf("sync ETag moved by history writes: %s -> %s", etagBefore, etagAfter)
	}
}

func TestPersonalReplaysOverHTTP(t *testing.T) {
	env := newWatchTestEnv(t)
	router := env.router(t, httpserver.RouterConfig{SyncWatch: env.hub(t, time.Hour)})
	alice := newWatchTestAccount(t, router, "http-personal-replay-alice@example.com")
	bob := newWatchTestAccount(t, router, "http-personal-replay-bob@example.com")
	aliceID := storeUserID(t, env, "http-personal-replay-alice@example.com")
	recordingID := uuid.NewString()
	base := personalHistoryBase + "/replays"
	etagBefore := alice.currentETag(t, router)
	startBody := fmt.Sprintf(`{"recordingId":%q,"startMeta":"sealed-start"}`, recordingID)

	expectTeamCode(t, teamCall(router, alice, http.MethodPost, base, startBody, nil), http.StatusConflict, "vault_dek_mismatch", "start without epoch")
	recorder := teamCall(router, alice, http.MethodPost, base, startBody, epochHeader(alice))
	expectStatus(t, recorder, http.StatusOK, "start")
	var started personalReplayItem
	decodeJSON(t, recorder, &started)
	if started.RecordingID != recordingID || started.State != "live" || started.LastSegment != -1 || !started.Viewable ||
		started.AuthorUserID != aliceID || started.AuthorEmail != "http-personal-replay-alice@example.com" || started.CreatedAt == "" {
		t.Fatalf("started = %s", recorder.Body.String())
	}
	// 같은 녹화를 다시 시작하면 지금 상태를 그대로 준다.
	expectStatus(t, teamCall(router, alice, http.MethodPost, base, startBody, epochHeader(alice)), http.StatusOK, "restart")
	expectStatus(t, teamCall(router, alice, http.MethodPost, base, `{"recordingId":"not-a-uuid","startMeta":"s"}`, epochHeader(alice)), http.StatusBadRequest, "bad recording id")
	expectStatus(t, teamCall(router, alice, http.MethodPost, base, fmt.Sprintf(`{"recordingId":%q,"startMeta":""}`, uuid.NewString()), epochHeader(alice)), http.StatusBadRequest, "empty start meta")

	segments := [][]byte{[]byte("\x1f\x8bfirst-alice"), bytes.Repeat([]byte{0xFF, 0x00}, 300*1024)}
	for index, data := range segments {
		expectStatus(t, putPersonalSegment(router, alice, recordingID, index, fmt.Sprintf("sealed-info-%d", index), data), http.StatusNoContent, "put segment")
	}
	expectStatus(t, putPersonalSegment(router, alice, recordingID, 2, "", []byte("x")), http.StatusBadRequest, "no segment info")
	expectStatus(t, teamCall(router, alice, http.MethodPut, base+"/"+recordingID+"/segments/-1", "x",
		withEpoch(alice, map[string]string{"X-Dolgate-Segment-Info": "i"})), http.StatusBadRequest, "negative index")
	expectStatus(t, putPersonalSegment(router, alice, recordingID, 2, "i", nil), http.StatusBadRequest, "empty segment")
	expectTeamCode(t, putPersonalSegment(router, alice, recordingID, 2, "i", bytes.Repeat([]byte{'x'}, 1<<20+1)),
		http.StatusRequestEntityTooLarge, "team_request_too_large", "segment over 1MB")
	segmentPath := base + "/" + recordingID + "/segments/2"
	expectTeamCode(t, teamCall(router, alice, http.MethodPut, segmentPath, "x", map[string]string{"X-Dolgate-Segment-Info": "i"}),
		http.StatusConflict, "vault_dek_mismatch", "segment without epoch")
	expectTeamCode(t, teamCall(router, alice, http.MethodPut, segmentPath, "x",
		map[string]string{"X-Dolgate-Segment-Info": "i", "X-Dolgate-Vault-Epoch": strconv.FormatInt(alice.epoch+1, 10)}),
		http.StatusConflict, "vault_dek_mismatch", "segment with a stale epoch")
	// 다른 계정에게 이 녹화는 없다.
	expectTeamCode(t, putPersonalSegment(router, bob, recordingID, 2, "i", []byte("x")),
		http.StatusNotFound, "team_replay_not_found", "bob's segment on alice's recording")

	// 진행 중에도 연다 — 메타와 구간 목록, 그다음 구간을 묶어 받는다. 읽기는 세대 헤더가 필요 없다.
	recorder = teamCall(router, alice, http.MethodGet, base+"/"+recordingID, "", nil)
	expectStatus(t, recorder, http.StatusOK, "detail")
	var detail struct {
		personalReplayItem
		StartMeta string `json:"startMeta"`
		EndMeta   string `json:"endMeta"`
		Segments  []struct {
			Index int64  `json:"index"`
			Info  string `json:"info"`
			Size  int64  `json:"size"`
		} `json:"segments"`
		Extras []struct {
			Kind  string `json:"kind"`
			Index int64  `json:"index"`
			Size  int64  `json:"size"`
		} `json:"extras"`
	}
	decodeJSON(t, recorder, &detail)
	if detail.State != "live" || detail.AuthorEmail != "http-personal-replay-alice@example.com" || detail.StartMeta != "sealed-start" || !detail.Viewable ||
		len(detail.Segments) != 2 || detail.Segments[1].Info != "sealed-info-1" || detail.Segments[1].Size != int64(len(segments[1])+len("sealed-info-1")) ||
		detail.Extras == nil || len(detail.Extras) != 0 || detail.EndMeta != "" {
		t.Fatalf("detail = %s", recorder.Body.String())
	}
	expectTeamCode(t, teamCall(router, bob, http.MethodGet, base+"/"+recordingID, "", nil), http.StatusNotFound, "team_replay_not_found", "bob reads alice's recording")
	recorder = teamCall(router, alice, http.MethodGet, base+"/"+recordingID+"/segments?from=0", "", nil)
	expectStatus(t, recorder, http.StatusOK, "read segments")
	if contentType := recorder.Header().Get("Content-Type"); contentType != "application/octet-stream" {
		t.Fatalf("segments content type = %q", contentType)
	}
	frames := decodeReplayFrames(t, recorder.Body.Bytes())
	if len(frames) != 2 || frames[0].Index != 0 || !bytes.Equal(frames[0].Data, segments[0]) || !bytes.Equal(frames[1].Data, segments[1]) {
		t.Fatalf("frames = %d", len(frames))
	}
	frames = decodeReplayFrames(t, teamCall(router, alice, http.MethodGet, base+"/"+recordingID+"/segments?from=1&limit=1", "", nil).Body.Bytes())
	if len(frames) != 1 || frames[0].Index != 1 {
		t.Fatalf("from=1 frames = %#v", frames)
	}
	if frames := decodeReplayFrames(t, teamCall(router, alice, http.MethodGet, base+"/"+recordingID+"/segments?from=5", "", nil).Body.Bytes()); len(frames) != 0 {
		t.Fatalf("from past the end frames = %#v", frames)
	}
	expectStatus(t, teamCall(router, alice, http.MethodGet, base+"/"+recordingID+"/segments?from=x", "", nil), http.StatusBadRequest, "bad from")
	expectTeamCode(t, teamCall(router, bob, http.MethodGet, base+"/"+recordingID+"/segments?from=0", "", nil),
		http.StatusNotFound, "team_replay_not_found", "bob reads alice's segments")

	extraPath := base + "/" + recordingID + "/extras/commands/0"
	expectTeamCode(t, teamCall(router, alice, http.MethodPut, extraPath, "sealed-commands", nil), http.StatusConflict, "vault_dek_mismatch", "extra without epoch")
	expectStatus(t, teamCall(router, alice, http.MethodPut, extraPath, "sealed-commands", epochHeader(alice)), http.StatusNoContent, "put commands")
	expectStatus(t, teamCall(router, alice, http.MethodPut, base+"/"+recordingID+"/extras/bogus/0", "x", epochHeader(alice)), http.StatusBadRequest, "unknown extra kind")
	expectTeamCode(t, teamCall(router, alice, http.MethodPut, base+"/"+recordingID+"/extras/snapshot/0", string(bytes.Repeat([]byte{'s'}, 1<<20+1)), epochHeader(alice)),
		http.StatusRequestEntityTooLarge, "team_request_too_large", "extra over 1MB")
	frames = decodeReplayFrames(t, teamCall(router, alice, http.MethodGet, base+"/"+recordingID+"/extras/commands", "", nil).Body.Bytes())
	if len(frames) != 1 || frames[0].Index != 0 || string(frames[0].Data) != "sealed-commands" {
		t.Fatalf("commands frames = %#v", frames)
	}
	expectStatus(t, teamCall(router, alice, http.MethodGet, base+"/"+recordingID+"/extras/bogus", "", nil), http.StatusBadRequest, "read unknown extra kind")
	expectTeamCode(t, teamCall(router, bob, http.MethodGet, base+"/"+recordingID+"/extras/commands", "", nil),
		http.StatusNotFound, "team_replay_not_found", "bob reads alice's extras")

	completePath := base + "/" + recordingID + "/complete"
	expectTeamCode(t, teamCall(router, alice, http.MethodPost, completePath, `{"endMeta":"sealed-end","lastSegment":2}`, epochHeader(alice)),
		http.StatusConflict, "team_replay_incomplete", "complete with a missing segment")
	expectStatus(t, teamCall(router, alice, http.MethodPost, completePath, `{"endMeta":"sealed-end"}`, epochHeader(alice)), http.StatusBadRequest, "complete without lastSegment")
	expectTeamCode(t, teamCall(router, alice, http.MethodPost, completePath, `{"endMeta":"sealed-end","lastSegment":1}`, nil),
		http.StatusConflict, "vault_dek_mismatch", "complete without epoch")
	expectTeamCode(t, teamCall(router, bob, http.MethodPost, completePath, `{"endMeta":"sealed-end","lastSegment":1}`, epochHeader(bob)),
		http.StatusNotFound, "team_replay_not_found", "bob completes alice's recording")
	expectStatus(t, teamCall(router, alice, http.MethodPost, completePath, `{"endMeta":"sealed-end","lastSegment":1}`, epochHeader(alice)), http.StatusNoContent, "complete")
	expectStatus(t, teamCall(router, alice, http.MethodPost, completePath, `{"endMeta":"sealed-end","lastSegment":1}`, epochHeader(alice)), http.StatusNoContent, "complete again")
	expectTeamCode(t, putPersonalSegment(router, alice, recordingID, 2, "i", []byte("late")),
		http.StatusConflict, "team_replay_closed", "segment after the end")

	listed := listPersonalReplays(t, router, alice, fmt.Sprintf("?ids=%s,%s", recordingID, uuid.NewString()))
	if len(listed) != 1 || listed[0].RecordingID != recordingID || listed[0].State != "ended" || listed[0].EndedAt == "" || !listed[0].Viewable ||
		listed[0].SegmentCount != 2 || listed[0].LastSegment != 1 || listed[0].TotalBytes == 0 || listed[0].AuthorUserID != aliceID {
		t.Fatalf("replays by ids = %#v", listed)
	}
	if recent := listPersonalReplays(t, router, alice, "?limit=10"); len(recent) != 1 || recent[0].RecordingID != recordingID {
		t.Fatalf("recent replays = %#v", recent)
	}
	if page := listPersonalReplays(t, router, alice, "?before="+recordingID); len(page) != 0 {
		t.Fatalf("page before the only recording = %#v", page)
	}
	expectStatus(t, teamCall(router, alice, http.MethodGet, base+"?ids=nope", "", nil), http.StatusBadRequest, "bad ids")
	expectStatus(t, teamCall(router, alice, http.MethodGet, base+"?before=nope", "", nil), http.StatusBadRequest, "bad before")
	expectStatus(t, teamCall(router, alice, http.MethodGet, base+"/not-a-uuid", "", nil), http.StatusBadRequest, "bad recording path")
	expectTeamCode(t, teamCall(router, alice, http.MethodGet, base+"/"+uuid.NewString(), "", nil), http.StatusNotFound, "team_replay_not_found", "unknown recording")
	expectTeamCode(t, putPersonalSegment(router, alice, uuid.NewString(), 0, "i", []byte("x")), http.StatusNotFound, "team_replay_not_found", "segment of an unknown recording")
	if bobs := listPersonalReplays(t, router, bob, "?ids="+recordingID); len(bobs) != 0 {
		t.Fatalf("bob lists alice's recording: %#v", bobs)
	}
	if bobs := listPersonalReplays(t, router, bob, ""); len(bobs) != 0 {
		t.Fatalf("bob's recordings: %#v", bobs)
	}

	// 녹화는 감시를 깨우지 않는다.
	if etagAfter := alice.currentETag(t, router); etagAfter != etagBefore {
		t.Fatalf("sync ETag moved by replay writes: %s -> %s", etagBefore, etagAfter)
	}
}

func TestPersonalReplayLimitsOverHTTP(t *testing.T) {
	env := newWatchTestEnv(t)
	env.store.SetPersonalHistoryLimits(store.PersonalHistoryLimits{ReplayMaxCount: 1, ReplayMaxBytes: 1000, ReplayMaxBytesPerRecording: 100})
	router := env.router(t, httpserver.RouterConfig{SyncWatch: env.hub(t, time.Hour)})
	alice := newWatchTestAccount(t, router, "http-personal-limit@example.com")
	base := personalHistoryBase + "/replays"

	first := uuid.NewString()
	expectStatus(t, teamCall(router, alice, http.MethodPost, base, fmt.Sprintf(`{"recordingId":%q,"startMeta":"s"}`, first), epochHeader(alice)), http.StatusOK, "start first")
	expectStatus(t, putPersonalSegment(router, alice, first, 0, "i", bytes.Repeat([]byte{'x'}, 60)), http.StatusNoContent, "first segment")
	// 한 개 최대(100)를 넘기는 구간 — 그 녹화는 앞부분만 남는다.
	expectTeamCode(t, putPersonalSegment(router, alice, first, 1, "i", bytes.Repeat([]byte{'x'}, 60)),
		http.StatusRequestEntityTooLarge, "team_replay_too_large", "over the per-recording max")
	expectTeamCode(t, teamCall(router, alice, http.MethodPut, base+"/"+first+"/extras/snapshot/0", string(bytes.Repeat([]byte{'s'}, 60)), epochHeader(alice)),
		http.StatusRequestEntityTooLarge, "team_replay_too_large", "extra over the per-recording max")

	// 녹화 한도(1)가 진행 중인 녹화 없이 차 있으면 지우고, 진행 중이면 기다리게 한다.
	second := uuid.NewString()
	expectStatus(t, teamCall(router, alice, http.MethodPost, base, fmt.Sprintf(`{"recordingId":%q,"startMeta":"s"}`, second), epochHeader(alice)),
		http.StatusOK, "start second rotates the truncated first")
	expectTeamCode(t, teamCall(router, alice, http.MethodGet, base+"/"+first, "", nil), http.StatusGone, "team_replay_deleted", "rotated recording")
	expectTeamCode(t, putPersonalSegment(router, alice, first, 1, "i", []byte("x")), http.StatusGone, "team_replay_deleted", "segment of a rotated recording")
	// 지금 세대에서 한도로 지운 녹화는 다시 시작해도, 끝내도 지워졌다고 답하고, ids 로 물으면 "지워짐"으로 나온다.
	expectTeamCode(t, teamCall(router, alice, http.MethodPost, base, fmt.Sprintf(`{"recordingId":%q,"startMeta":"s"}`, first), epochHeader(alice)),
		http.StatusGone, "team_replay_deleted", "restart a rotated recording")
	expectTeamCode(t, teamCall(router, alice, http.MethodPost, base+"/"+first+"/complete", `{"endMeta":"e","lastSegment":0}`, epochHeader(alice)),
		http.StatusGone, "team_replay_deleted", "complete a rotated recording")
	if byID := listPersonalReplays(t, router, alice, "?ids="+first); len(byID) != 1 || byID[0].State != "deleted" {
		t.Fatalf("rotated recording by id = %#v", byID)
	}
	recorder := teamCall(router, alice, http.MethodPost, base, fmt.Sprintf(`{"recordingId":%q,"startMeta":"s"}`, uuid.NewString()), epochHeader(alice))
	expectTeamCode(t, recorder, http.StatusConflict, "team_replay_quota_busy", "start while the only slot is live")
	if retryAfter := recorder.Header().Get("Retry-After"); retryAfter != "60" {
		t.Fatalf("quota busy Retry-After = %q, want 60", retryAfter)
	}
}

// 볼트 초기화 뒤에는 옛 세대로 쓸 수 없고, 새 동기화 암호를 설정하기 전(볼트 행 없음)에는 새 세대로도 쓸 수 없다. 옛
// 기록은 사라지고 옛 녹화는 없는 것처럼 보인다(ids 로 물어도 빠지고 404). 새 볼트로 다시 시작하면 기록 순번이 이어지고,
// 올리던 녹화는 404 를 받아 처음부터 다시 올리며, 같은 녹화 ID 로 다시 시작하면 새 녹화로 되살아난다.
func TestPersonalHistoryAfterVaultResetOverHTTP(t *testing.T) {
	env := newWatchTestEnv(t)
	router := env.router(t, httpserver.RouterConfig{SyncWatch: env.hub(t, time.Hour)})
	alice := newWatchTestAccount(t, router, "http-personal-reset@example.com")
	events := personalHistoryBase + "/events"
	base := personalHistoryBase + "/replays"

	expectStatus(t, teamCall(router, alice, http.MethodPost, events,
		eventsBody(appEventJSON(uuid.NewString(), "old-1"), appEventJSON(uuid.NewString(), "old-2")), epochHeader(alice)), http.StatusOK, "append")
	finished := uuid.NewString()
	expectStatus(t, teamCall(router, alice, http.MethodPost, base, fmt.Sprintf(`{"recordingId":%q,"startMeta":"old-start"}`, finished), epochHeader(alice)), http.StatusOK, "start")
	expectStatus(t, putPersonalSegment(router, alice, finished, 0, "old-info", []byte("old-segment")), http.StatusNoContent, "segment")
	expectStatus(t, teamCall(router, alice, http.MethodPost, base+"/"+finished+"/complete", `{"endMeta":"e","lastSegment":0}`, epochHeader(alice)), http.StatusNoContent, "complete")
	inFlight := uuid.NewString()
	expectStatus(t, teamCall(router, alice, http.MethodPost, base, fmt.Sprintf(`{"recordingId":%q,"startMeta":"s"}`, inFlight), epochHeader(alice)), http.StatusOK, "start in-flight")
	expectStatus(t, putPersonalSegment(router, alice, inFlight, 0, "i", []byte("in-flight-0")), http.StatusNoContent, "in-flight segment")
	lastSeq := listPersonalEvents(t, router, alice, "")[0].Seq

	reset := teamCall(router, alice, http.MethodPost, "/auth/vault/reset", fmt.Sprintf(`{"expectedEpoch":%d}`, alice.epoch), nil)
	expectStatus(t, reset, http.StatusOK, "vault reset")
	resetEpoch := vaultEpochFromResponse(t, reset)

	if left := listPersonalEvents(t, router, alice, ""); len(left) != 0 {
		t.Fatalf("events after reset = %#v", left)
	}
	expectTeamCode(t, teamCall(router, alice, http.MethodGet, base+"/"+finished, "", nil), http.StatusNotFound, "team_replay_not_found", "recording after reset")
	expectTeamCode(t, teamCall(router, alice, http.MethodGet, base+"/"+finished+"/segments?from=0", "", nil), http.StatusNotFound, "team_replay_not_found", "segments after reset")
	if left := listPersonalReplays(t, router, alice, ""); len(left) != 0 {
		t.Fatalf("recordings after reset = %#v", left)
	}
	if byID := listPersonalReplays(t, router, alice, fmt.Sprintf("?ids=%s,%s", finished, inFlight)); len(byID) != 0 {
		t.Fatalf("recordings by id after reset = %#v", byID)
	}
	// 옛 세대의 기기는 409 를 받는다. 새 세대여도 새 동기화 암호를 설정하기 전(볼트 행 없음)에는 409 다.
	expectTeamCode(t, teamCall(router, alice, http.MethodPost, events, eventsBody(appEventJSON(uuid.NewString(), "late")), epochHeader(alice)),
		http.StatusConflict, "vault_dek_mismatch", "old-epoch append after reset")
	noVault := map[string]string{"X-Dolgate-Vault-Epoch": strconv.FormatInt(resetEpoch, 10)}
	expectTeamCode(t, teamCall(router, alice, http.MethodPost, events, eventsBody(appEventJSON(uuid.NewString(), "too-early")), noVault),
		http.StatusConflict, "vault_dek_mismatch", "append before re-setup")
	expectTeamCode(t, teamCall(router, alice, http.MethodPost, base, fmt.Sprintf(`{"recordingId":%q,"startMeta":"s"}`, finished), noVault),
		http.StatusConflict, "vault_dek_mismatch", "start before re-setup")

	// 새 동기화 암호를 설정하면 그 세대로 이어 쓴다. 순번은 초기화 전에서 이어진다.
	wrappedDek := bytes.Repeat([]byte{0xC3}, 60)
	setup := httptest.NewRecorder()
	router.ServeHTTP(setup, vaultTestRequest(http.MethodPost, "/auth/vault",
		buildVaultMutationBody(wrappedDek, bytes.Repeat([]byte{0xD4}, 16), resetEpoch, testVaultVerifier(wrappedDek), nil), alice.token, vaultE2EECapableVersion))
	expectStatus(t, setup, http.StatusOK, "vault re-setup")
	alice.epoch = vaultEpochFromResponse(t, setup)
	expectStatus(t, teamCall(router, alice, http.MethodPost, events, eventsBody(appEventJSON(uuid.NewString(), "new-1")), epochHeader(alice)), http.StatusOK, "append after re-setup")
	fresh := listPersonalEvents(t, router, alice, fmt.Sprintf("?after=%d", lastSeq))
	if len(fresh) != 1 || fresh[0].Seq != lastSeq+1 || fresh[0].Payload != "new-1" {
		t.Fatalf("events after re-setup = %#v (last seq before reset %d)", fresh, lastSeq)
	}

	// 올리던 녹화를 새 세대로 이어 올리면 404 다 — 앱은 처음부터 다시 올린다.
	expectTeamCode(t, putPersonalSegment(router, alice, inFlight, 1, "i", []byte("in-flight-1")), http.StatusNotFound, "team_replay_not_found", "in-flight segment after reset")
	expectTeamCode(t, teamCall(router, alice, http.MethodPut, base+"/"+inFlight+"/extras/commands/0", "c", epochHeader(alice)),
		http.StatusNotFound, "team_replay_not_found", "in-flight extra after reset")
	expectTeamCode(t, teamCall(router, alice, http.MethodPost, base+"/"+inFlight+"/complete", `{"endMeta":"e","lastSegment":0}`, epochHeader(alice)),
		http.StatusNotFound, "team_replay_not_found", "in-flight complete after reset")

	// 같은 녹화 ID 로 다시 시작하면 새 녹화로 되살아나고, 새로 올린 것만 읽힌다.
	recorder := teamCall(router, alice, http.MethodPost, base, fmt.Sprintf(`{"recordingId":%q,"startMeta":"new-start"}`, finished), epochHeader(alice))
	expectStatus(t, recorder, http.StatusOK, "re-upload start")
	var restarted personalReplayItem
	decodeJSON(t, recorder, &restarted)
	if restarted.RecordingID != finished || restarted.State != "live" || restarted.SegmentCount != 0 || restarted.LastSegment != -1 || restarted.TotalBytes != 0 || restarted.EndedAt != "" {
		t.Fatalf("re-upload start = %s", recorder.Body.String())
	}
	expectStatus(t, putPersonalSegment(router, alice, finished, 0, "new-info", []byte("new-segment")), http.StatusNoContent, "re-upload segment")
	expectStatus(t, teamCall(router, alice, http.MethodPost, base+"/"+finished+"/complete", `{"endMeta":"new-end","lastSegment":0}`, epochHeader(alice)), http.StatusNoContent, "re-upload complete")
	frames := decodeReplayFrames(t, teamCall(router, alice, http.MethodGet, base+"/"+finished+"/segments?from=0", "", nil).Body.Bytes())
	if len(frames) != 1 || frames[0].Index != 0 || string(frames[0].Data) != "new-segment" {
		t.Fatalf("re-uploaded frames = %#v", frames)
	}
	recorder = teamCall(router, alice, http.MethodGet, base+"/"+finished, "", nil)
	expectStatus(t, recorder, http.StatusOK, "re-uploaded detail")
	var detail struct {
		State     string `json:"state"`
		StartMeta string `json:"startMeta"`
		EndMeta   string `json:"endMeta"`
		Segments  []struct {
			Info string `json:"info"`
		} `json:"segments"`
	}
	decodeJSON(t, recorder, &detail)
	if detail.State != "ended" || detail.StartMeta != "new-start" || detail.EndMeta != "new-end" || len(detail.Segments) != 1 || detail.Segments[0].Info != "new-info" {
		t.Fatalf("re-uploaded detail = %s", recorder.Body.String())
	}
	if byID := listPersonalReplays(t, router, alice, fmt.Sprintf("?ids=%s,%s", finished, inFlight)); len(byID) != 1 || byID[0].RecordingID != finished || byID[0].State != "ended" {
		t.Fatalf("recordings by id after re-upload = %#v", byID)
	}
}

// 탈퇴한 계정의 남은 토큰으로는 개인 기록·녹화를 읽지도 쓰지도 못하고, 기록은 남지 않는다.
func TestPersonalHistoryAfterAccountDeletionOverHTTP(t *testing.T) {
	env := newWatchTestEnv(t)
	router := env.router(t, httpserver.RouterConfig{SyncWatch: env.hub(t, time.Hour)})
	alice := newWatchTestAccount(t, router, "http-personal-delete@example.com")
	aliceID := storeUserID(t, env, "http-personal-delete@example.com")
	events := personalHistoryBase + "/events"

	expectStatus(t, teamCall(router, alice, http.MethodPost, events, eventsBody(appEventJSON(uuid.NewString(), "p")), epochHeader(alice)), http.StatusOK, "append")
	expectStatus(t, teamCall(router, alice, http.MethodDelete, "/auth/account", "", nil), http.StatusNoContent, "account deletion")
	expectStatus(t, teamCall(router, alice, http.MethodGet, events, "", nil), http.StatusUnauthorized, "read after deletion")
	expectStatus(t, teamCall(router, alice, http.MethodPost, events, eventsBody(appEventJSON(uuid.NewString(), "p")), epochHeader(alice)),
		http.StatusUnauthorized, "append after deletion")
	left, err := env.store.ListPersonalEvents(context.Background(), aliceID, store.TeamEventQuery{Limit: 10})
	if err != nil || len(left) != 0 {
		t.Fatalf("events of a deleted account = %#v, %v", left, err)
	}
}
