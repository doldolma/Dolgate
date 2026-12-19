package store

import (
	"bytes"
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
)

// requirePersonalReplayTotals 는 계정 합계(users.history_replay_*)가 남아 있는 녹화의 실제 합과 같은지 본다.
func requirePersonalReplayTotals(t *testing.T, store *GormStore, userID string) (int64, int64) {
	t.Helper()
	var user userRow
	if err := store.db.Where("id = ?", userID).Take(&user).Error; err != nil {
		t.Fatalf("read user: %v", err)
	}
	var live []userReplayRow
	if err := store.db.Where("user_id = ? AND state <> ?", userID, TeamReplayDeleted).Find(&live).Error; err != nil {
		t.Fatalf("read replays: %v", err)
	}
	var bytesSum int64
	for _, replay := range live {
		var segments, extras int64
		store.db.Model(&userReplaySegmentRow{}).Where("user_id = ? AND recording_id = ?", userID, replay.RecordingID).Select("COALESCE(SUM(size), 0)").Row().Scan(&segments)
		store.db.Model(&userReplayExtraRow{}).Where("user_id = ? AND recording_id = ?", userID, replay.RecordingID).Select("COALESCE(SUM(size), 0)").Row().Scan(&extras)
		if replay.TotalBytes != segments+extras {
			t.Fatalf("replay %s total_bytes = %d, rows say %d", replay.RecordingID, replay.TotalBytes, segments+extras)
		}
		bytesSum += replay.TotalBytes
	}
	if user.HistoryReplayCount != int64(len(live)) || user.HistoryReplayBytes != bytesSum {
		t.Fatalf("account totals = %d recordings / %d bytes, rows say %d / %d", user.HistoryReplayCount, user.HistoryReplayBytes, len(live), bytesSum)
	}
	return user.HistoryReplayCount, user.HistoryReplayBytes
}

func requirePersonalReplayState(t *testing.T, store *GormStore, userID string, recordingID string, want string) {
	t.Helper()
	var replay userReplayRow
	if err := store.db.Where("user_id = ? AND recording_id = ?", userID, recordingID).Take(&replay).Error; err != nil {
		t.Fatalf("read replay %s: %v", recordingID, err)
	}
	if replay.State != want {
		t.Fatalf("replay %s state = %q, want %q", recordingID, replay.State, want)
	}
}

func startPersonalTestReplay(t *testing.T, store *GormStore, user teamTestUser) string {
	t.Helper()
	recordingID := uuid.NewString()
	if _, err := store.StartPersonalReplay(context.Background(), user.ID, user.VaultEpoch, recordingID, "start-"+recordingID); err != nil {
		t.Fatalf("StartPersonalReplay() error = %v", err)
	}
	return recordingID
}

func putPersonalTestSegment(t *testing.T, store *GormStore, user teamTestUser, recordingID string, index int64, size int) {
	t.Helper()
	if err := store.PutPersonalReplaySegment(context.Background(), user.ID, user.VaultEpoch, recordingID, index, "i", bytes.Repeat([]byte{'x'}, size-1)); err != nil {
		t.Fatalf("PutPersonalReplaySegment(%s #%d) error = %v", recordingID, index, err)
	}
}

func completePersonalTestReplay(t *testing.T, store *GormStore, user teamTestUser, recordingID string, lastSegment int64) {
	t.Helper()
	if err := store.CompletePersonalReplay(context.Background(), user.ID, user.VaultEpoch, recordingID, TeamReplayCompleteInput{EndMeta: "e", LastSegment: lastSegment}); err != nil {
		t.Fatalf("CompletePersonalReplay(%s) error = %v", recordingID, err)
	}
}

func readHistoryCounters(t *testing.T, store *GormStore, userID string) userRow {
	t.Helper()
	var user userRow
	if err := store.db.Select("history_event_seq", "history_replay_count", "history_replay_bytes").Where("id = ?", userID).Take(&user).Error; err != nil {
		t.Fatalf("read history counters: %v", err)
	}
	return user
}

// 개인 기록·녹화 칸이 없던 배포에서 올라오면 AutoMigrate 가 사용자 행에 0 으로 칸을 더하고 표를 만든다 — 이미 있던
// 계정이 그대로 기록·녹화를 쓴다.
func TestPersonalHistoryColumnsAreAddedOnUpgrade(t *testing.T) {
	store := openSQLiteTestStore(t)
	ctx := context.Background()
	user := createTeamTestUser(t, store, "personal-upgrade@example.com", true)

	// 옛 스키마로 되돌린다 — 사용자 행의 칸과 개인 기록·녹화 표가 없던 때.
	for _, statement := range []string{
		`DROP TABLE user_events`,
		`DROP TABLE user_replays`,
		`DROP TABLE user_replay_segments`,
		`DROP TABLE user_replay_extras`,
		`ALTER TABLE users DROP COLUMN history_event_seq`,
		`ALTER TABLE users DROP COLUMN history_replay_count`,
		`ALTER TABLE users DROP COLUMN history_replay_bytes`,
	} {
		if err := store.db.Exec(statement).Error; err != nil {
			t.Fatalf("%s: %v", statement, err)
		}
	}
	if store.db.Migrator().HasColumn(&userRow{}, "history_event_seq") || store.db.Migrator().HasTable(&userEventRow{}) {
		t.Fatalf("legacy schema still has personal history")
	}

	if err := store.migrate(); err != nil {
		t.Fatalf("migrate: %v", err)
	}
	if counters := readHistoryCounters(t, store, user.ID); counters.HistoryEventSeq != 0 || counters.HistoryReplayCount != 0 || counters.HistoryReplayBytes != 0 {
		t.Fatalf("upgraded counters = %#v", counters)
	}
	if appended, err := store.AppendPersonalEvents(ctx, user.ID, user.VaultEpoch, []TeamEventInput{appTeamEvent("after-upgrade", time.Now())}); err != nil || appended != 1 {
		t.Fatalf("append after upgrade = %d, %v", appended, err)
	}
	recordingID := startPersonalTestReplay(t, store, user)
	putPersonalTestSegment(t, store, user, recordingID, 0, 10)
	if count, total := requirePersonalReplayTotals(t, store, user.ID); count != 1 || total != 10 {
		t.Fatalf("totals after upgrade = %d / %d", count, total)
	}
}

func TestPersonalEventsAreAppendOnlyDedupedAndPaged(t *testing.T) {
	for _, testCase := range storeTestCases() {
		t.Run(testCase.name, func(t *testing.T) {
			store := testCase.open(t)
			ctx := context.Background()
			user := createTeamTestUser(t, store, "personal-events@example.com", true)
			base := time.Date(2026, 12, 19, 1, 2, 3, 456_000_000, time.UTC)
			gateBefore, err := store.GetSyncGate(ctx, user.ID)
			if err != nil {
				t.Fatalf("GetSyncGate() error = %v", err)
			}

			first := []TeamEventInput{appTeamEvent("e1", base), appTeamEvent("e2", base.Add(time.Second))}
			if appended, err := store.AppendPersonalEvents(ctx, user.ID, user.VaultEpoch, first); err != nil || appended != 2 {
				t.Fatalf("append = %d, %v", appended, err)
			}
			// 응답을 못 받고 다시 올리면 이미 받은 줄은 건너뛴다. 한 묶음 안에서 겹친 것도 한 줄이다.
			again := []TeamEventInput{appTeamEvent("e2", base.Add(time.Second)), appTeamEvent("e3", base.Add(2*time.Second)), appTeamEvent("e3", base)}
			if appended, err := store.AppendPersonalEvents(ctx, user.ID, user.VaultEpoch, again); err != nil || appended != 1 {
				t.Fatalf("re-append = %d, %v", appended, err)
			}
			// 똑같은 묶음을 또 보내도(재시도) 아무것도 늘지 않는다.
			if appended, err := store.AppendPersonalEvents(ctx, user.ID, user.VaultEpoch, again); err != nil || appended != 0 {
				t.Fatalf("identical retry = %d, %v", appended, err)
			}
			if count := countTeamRows(t, store, &userEventRow{}, "user_id = ?", user.ID); count != 3 {
				t.Fatalf("event rows = %d, want 3", count)
			}
			if counters := readHistoryCounters(t, store, user.ID); counters.HistoryEventSeq != 3 {
				t.Fatalf("history_event_seq = %d, want 3", counters.HistoryEventSeq)
			}

			newest, err := store.ListPersonalEvents(ctx, user.ID, TeamEventQuery{Limit: 2})
			if err != nil || len(newest) != 2 || newest[0].EventID != "e3" || newest[1].EventID != "e2" {
				t.Fatalf("newest events = %#v, %v", newest, err)
			}
			if newest[0].AuthorUserID != user.ID || newest[0].AuthorEmail != user.Email || newest[0].Source != TeamEventSourceApp || newest[0].Payload != "sealed-e3" {
				t.Fatalf("event author = %#v", newest[0])
			}
			if !newest[1].CreatedAt.Equal(base.Add(time.Second)) || newest[1].ReceivedAt.IsZero() {
				t.Fatalf("event times = %#v", newest[1])
			}
			older, err := store.ListPersonalEvents(ctx, user.ID, TeamEventQuery{Before: newest[1].Seq, Limit: 10})
			if err != nil || len(older) != 1 || older[0].EventID != "e1" || older[0].Seq != 1 {
				t.Fatalf("older events = %#v, %v", older, err)
			}
			later, err := store.ListPersonalEvents(ctx, user.ID, TeamEventQuery{After: older[0].Seq, Limit: 10})
			if err != nil || len(later) != 2 || later[0].EventID != "e2" || later[1].EventID != "e3" || later[1].Seq != later[0].Seq+1 {
				t.Fatalf("later events = %#v, %v", later, err)
			}
			if none, err := store.ListPersonalEvents(ctx, user.ID, TeamEventQuery{After: later[1].Seq}); err != nil || len(none) != 0 {
				t.Fatalf("events after the newest = %#v, %v", none, err)
			}

			// 기록은 감시를 깨우지 않는다 — 동기화 리비전과 팀 목록 리비전이 그대로다.
			gateAfter, err := store.GetSyncGate(ctx, user.ID)
			if err != nil || gateAfter.Revision != gateBefore.Revision || gateAfter.TeamsRevision != gateBefore.TeamsRevision {
				t.Fatalf("sync gate moved: %#v -> %#v (%v)", gateBefore, gateAfter, err)
			}
		})
	}
}

func TestPersonalHistoryWritesAreFencedByTheVaultEpoch(t *testing.T) {
	for _, testCase := range storeTestCases() {
		t.Run(testCase.name, func(t *testing.T) {
			store := testCase.open(t)
			ctx := context.Background()
			user := createTeamTestUser(t, store, "personal-fence@example.com", true)
			recordingID := startPersonalTestReplay(t, store, user)
			putPersonalTestSegment(t, store, user, recordingID, 0, 10)
			stale := user.VaultEpoch - 1

			if _, err := store.AppendPersonalEvents(ctx, user.ID, stale, []TeamEventInput{appTeamEvent("e1", time.Now())}); !errors.Is(err, ErrVaultEpochMismatch) {
				t.Fatalf("stale append = %v, want ErrVaultEpochMismatch", err)
			}
			if _, err := store.StartPersonalReplay(ctx, user.ID, stale, uuid.NewString(), "s"); !errors.Is(err, ErrVaultEpochMismatch) {
				t.Fatalf("stale start = %v, want ErrVaultEpochMismatch", err)
			}
			// 이미 있는 녹화를 다시 시작하는 것도 펜스에 걸린다.
			if _, err := store.StartPersonalReplay(ctx, user.ID, stale, recordingID, "s"); !errors.Is(err, ErrVaultEpochMismatch) {
				t.Fatalf("stale restart = %v, want ErrVaultEpochMismatch", err)
			}
			if err := store.PutPersonalReplaySegment(ctx, user.ID, stale, recordingID, 1, "i", []byte("x")); !errors.Is(err, ErrVaultEpochMismatch) {
				t.Fatalf("stale segment = %v, want ErrVaultEpochMismatch", err)
			}
			if err := store.PutPersonalReplayExtra(ctx, user.ID, stale, recordingID, "commands", 0, []byte("c")); !errors.Is(err, ErrVaultEpochMismatch) {
				t.Fatalf("stale extra = %v, want ErrVaultEpochMismatch", err)
			}
			if err := store.CompletePersonalReplay(ctx, user.ID, user.VaultEpoch+1, recordingID, TeamReplayCompleteInput{EndMeta: "e", LastSegment: 0}); !errors.Is(err, ErrVaultEpochMismatch) {
				t.Fatalf("future-epoch complete = %v, want ErrVaultEpochMismatch", err)
			}

			// 아무것도 바뀌지 않았다.
			if count := countTeamRows(t, store, &userEventRow{}, "user_id = ?", user.ID); count != 0 {
				t.Fatalf("event rows after fenced writes = %d", count)
			}
			if count := countTeamRows(t, store, &userReplayRow{}, "user_id = ?", user.ID); count != 1 {
				t.Fatalf("replay rows after fenced writes = %d", count)
			}
			if count := countTeamRows(t, store, &userReplaySegmentRow{}, "user_id = ?", user.ID); count != 1 {
				t.Fatalf("segment rows after fenced writes = %d", count)
			}
			if count := countTeamRows(t, store, &userReplayExtraRow{}, "user_id = ?", user.ID); count != 0 {
				t.Fatalf("extra rows after fenced writes = %d", count)
			}
			requirePersonalReplayState(t, store, user.ID, recordingID, TeamReplayLive)
			if counters := readHistoryCounters(t, store, user.ID); counters.HistoryEventSeq != 0 {
				t.Fatalf("history_event_seq after fenced writes = %d", counters.HistoryEventSeq)
			}
			requirePersonalReplayTotals(t, store, user.ID)
		})
	}
}

func TestPersonalEventsKeepTheNewestWithinTheLimit(t *testing.T) {
	for _, testCase := range storeTestCases() {
		t.Run(testCase.name, func(t *testing.T) {
			store := testCase.open(t)
			ctx := context.Background()
			store.SetPersonalHistoryLimits(PersonalHistoryLimits{EventMaxCount: 5})
			user := createTeamTestUser(t, store, "personal-events-limit@example.com", true)
			for index := 1; index <= 8; index++ {
				if _, err := store.AppendPersonalEvents(ctx, user.ID, user.VaultEpoch, []TeamEventInput{appTeamEvent(fmt.Sprintf("e%d", index), time.Now())}); err != nil {
					t.Fatalf("append %d: %v", index, err)
				}
			}
			events, err := store.ListPersonalEvents(ctx, user.ID, TeamEventQuery{Limit: 100})
			if err != nil || len(events) != 5 || events[0].EventID != "e8" || events[4].EventID != "e4" {
				t.Fatalf("events within the limit = %#v, %v", events, err)
			}
			if count := countTeamRows(t, store, &userEventRow{}, "user_id = ?", user.ID); count != 5 {
				t.Fatalf("event rows = %d, want 5", count)
			}
			// 한 묶음이 한도를 넘겨도 최신 것만 남는다.
			batch := make([]TeamEventInput, 0, 7)
			for index := 9; index <= 15; index++ {
				batch = append(batch, appTeamEvent(fmt.Sprintf("e%d", index), time.Now()))
			}
			if appended, err := store.AppendPersonalEvents(ctx, user.ID, user.VaultEpoch, batch); err != nil || appended != 7 {
				t.Fatalf("big batch = %d, %v", appended, err)
			}
			events, err = store.ListPersonalEvents(ctx, user.ID, TeamEventQuery{Limit: 100})
			if err != nil || len(events) != 5 || events[0].EventID != "e15" || events[4].EventID != "e11" {
				t.Fatalf("events after a big batch = %#v, %v", events, err)
			}
		})
	}
}

func TestPersonalReplayLifecycle(t *testing.T) {
	for _, testCase := range storeTestCases() {
		t.Run(testCase.name, func(t *testing.T) {
			store := testCase.open(t)
			ctx := context.Background()
			user := createTeamTestUser(t, store, "personal-replay@example.com", true)
			epoch := user.VaultEpoch
			recordingID := uuid.NewString()

			started, err := store.StartPersonalReplay(ctx, user.ID, epoch, recordingID, "start-meta")
			if err != nil || started.State != TeamReplayLive || started.LastSegment != -1 || started.AuthorUserID != user.ID ||
				started.AuthorEmail != user.Email || !started.Viewable {
				t.Fatalf("start = %#v, %v", started, err)
			}
			if again, err := store.StartPersonalReplay(ctx, user.ID, epoch, recordingID, "other"); err != nil || again.RecordingID != recordingID || again.State != TeamReplayLive {
				t.Fatalf("restart = %#v, %v", again, err)
			}
			if count, _ := requirePersonalReplayTotals(t, store, user.ID); count != 1 {
				t.Fatalf("restart counted twice: %d", count)
			}

			// 1MB 남짓한 구간이 DB 셋 모두에서 그대로 왕복해야 한다.
			big := make([]byte, 1<<20)
			if _, err := rand.Read(big); err != nil {
				t.Fatalf("rand: %v", err)
			}
			segments := [][]byte{[]byte("first"), big, []byte("third")}
			for index, data := range segments {
				if err := store.PutPersonalReplaySegment(ctx, user.ID, epoch, recordingID, int64(index), fmt.Sprintf("info-%d", index), data); err != nil {
					t.Fatalf("put segment %d: %v", index, err)
				}
			}
			// 같은 번호를 다시 올리면 덮어쓴다 — 합계를 두 번 세지 않는다.
			if err := store.PutPersonalReplaySegment(ctx, user.ID, epoch, recordingID, 2, "info-2", []byte("third")); err != nil {
				t.Fatalf("re-put segment: %v", err)
			}
			count, total := requirePersonalReplayTotals(t, store, user.ID)
			if count != 1 || total != int64(len("first")+len(big)+len("third")+3*len("info-0")) {
				t.Fatalf("totals = %d / %d", count, total)
			}

			detail, err := store.GetPersonalReplay(ctx, user.ID, recordingID)
			if err != nil || detail.State != TeamReplayLive || detail.StartMeta != "start-meta" || len(detail.Segments) != 3 ||
				detail.Segments[1].Info != "info-1" || !detail.Viewable || detail.AuthorEmail != user.Email {
				t.Fatalf("detail = %#v, %v", detail, err)
			}
			blobs, err := store.ReadPersonalReplaySegments(ctx, user.ID, recordingID, 0, 10, 1024)
			if err != nil || len(blobs) != 1 || blobs[0].Index != 0 || string(blobs[0].Data) != "first" {
				t.Fatalf("small batch = %#v, %v", blobs, err)
			}
			blobs, err = store.ReadPersonalReplaySegments(ctx, user.ID, recordingID, 1, 10, 8<<20)
			if err != nil || len(blobs) != 2 || !bytes.Equal(blobs[0].Data, big) || blobs[1].Index != 2 {
				t.Fatalf("big batch = %d blobs, %v", len(blobs), err)
			}
			if blobs, err := store.ReadPersonalReplaySegments(ctx, user.ID, recordingID, 0, 1, 8<<20); err != nil || len(blobs) != 1 || blobs[0].Index != 0 {
				t.Fatalf("limit 1 = %#v, %v", blobs, err)
			}
			if _, err := store.GetPersonalReplay(ctx, user.ID, uuid.NewString()); !errors.Is(err, ErrPersonalReplayNotFound) {
				t.Fatalf("unknown recording = %v, want ErrPersonalReplayNotFound", err)
			}
			if err := store.PutPersonalReplaySegment(ctx, user.ID, epoch, uuid.NewString(), 0, "i", []byte("x")); !errors.Is(err, ErrPersonalReplayNotFound) {
				t.Fatalf("segment of an unknown recording = %v, want ErrPersonalReplayNotFound", err)
			}

			if err := store.CompletePersonalReplay(ctx, user.ID, epoch, recordingID, TeamReplayCompleteInput{EndMeta: "end", LastSegment: 3}); !errors.Is(err, ErrPersonalReplayIncomplete) {
				t.Fatalf("complete with a missing segment = %v, want ErrPersonalReplayIncomplete", err)
			}
			if err := store.CompletePersonalReplay(ctx, user.ID, epoch, recordingID, TeamReplayCompleteInput{EndMeta: "end", LastSegment: 1}); !errors.Is(err, ErrPersonalReplayIncomplete) {
				t.Fatalf("complete short of the last segment = %v, want ErrPersonalReplayIncomplete", err)
			}
			requirePersonalReplayState(t, store, user.ID, recordingID, TeamReplayLive)
			if err := store.CompletePersonalReplay(ctx, user.ID, epoch, recordingID, TeamReplayCompleteInput{EndMeta: "end", LastSegment: 2}); err != nil {
				t.Fatalf("complete: %v", err)
			}
			if err := store.CompletePersonalReplay(ctx, user.ID, epoch, recordingID, TeamReplayCompleteInput{EndMeta: "other-end", LastSegment: 2}); err != nil {
				t.Fatalf("complete again: %v", err)
			}
			if err := store.PutPersonalReplaySegment(ctx, user.ID, epoch, recordingID, 3, "i", []byte("late")); !errors.Is(err, ErrPersonalReplayClosed) {
				t.Fatalf("segment after the end = %v, want ErrPersonalReplayClosed", err)
			}
			detail, err = store.GetPersonalReplay(ctx, user.ID, recordingID)
			if err != nil || detail.State != TeamReplayEnded || detail.EndMeta != "end" || detail.EndedAt == nil {
				t.Fatalf("ended detail = %#v, %v", detail, err)
			}
			listed, err := store.ListPersonalReplays(ctx, user.ID, TeamReplayQuery{Limit: 10})
			if err != nil || len(listed) != 1 || listed[0].RecordingID != recordingID || listed[0].State != TeamReplayEnded || !listed[0].Viewable {
				t.Fatalf("listed = %#v, %v", listed, err)
			}
			requirePersonalReplayTotals(t, store, user.ID)

			// 빈 녹화(구간 없음)도 lastSegment -1 로 끝난다. 끊김으로 알리면 끊김이다.
			empty := startPersonalTestReplay(t, store, user)
			if err := store.CompletePersonalReplay(ctx, user.ID, epoch, empty, TeamReplayCompleteInput{EndMeta: "e", LastSegment: -1, Cut: true}); err != nil {
				t.Fatalf("complete empty as cut: %v", err)
			}
			requirePersonalReplayState(t, store, user.ID, empty, TeamReplayCut)
		})
	}
}

func TestPersonalReplayRotationByCount(t *testing.T) {
	for _, testCase := range storeTestCases() {
		t.Run(testCase.name, func(t *testing.T) {
			store := testCase.open(t)
			ctx := context.Background()
			store.SetPersonalHistoryLimits(PersonalHistoryLimits{ReplayMaxCount: 2})
			user := createTeamTestUser(t, store, "personal-count@example.com", true)

			first := startPersonalTestReplay(t, store, user)
			putPersonalTestSegment(t, store, user, first, 0, 10)
			completePersonalTestReplay(t, store, user, first, 0)
			time.Sleep(5 * time.Millisecond)
			second := startPersonalTestReplay(t, store, user)
			completePersonalTestReplay(t, store, user, second, -1)
			time.Sleep(5 * time.Millisecond)
			// 셋째는 자리가 없다 — 끝난 둘 중 오래된 첫째가 지워진다.
			third := startPersonalTestReplay(t, store, user)
			requirePersonalReplayState(t, store, user.ID, first, TeamReplayDeleted)
			requirePersonalReplayState(t, store, user.ID, second, TeamReplayEnded)
			if _, err := store.GetPersonalReplay(ctx, user.ID, first); !errors.Is(err, ErrPersonalReplayDeleted) {
				t.Fatalf("rotated recording = %v, want ErrPersonalReplayDeleted", err)
			}
			if _, err := store.ReadPersonalReplaySegments(ctx, user.ID, first, 0, 10, 1<<20); !errors.Is(err, ErrPersonalReplayDeleted) {
				t.Fatalf("rotated recording segments = %v, want ErrPersonalReplayDeleted", err)
			}
			// 지워진 녹화는 다시 시작할 수도, 더 올릴 수도 없다.
			if _, err := store.StartPersonalReplay(ctx, user.ID, user.VaultEpoch, first, "s"); !errors.Is(err, ErrPersonalReplayDeleted) {
				t.Fatalf("restart a rotated recording = %v, want ErrPersonalReplayDeleted", err)
			}
			if err := store.PutPersonalReplaySegment(ctx, user.ID, user.VaultEpoch, first, 1, "i", []byte("x")); !errors.Is(err, ErrPersonalReplayDeleted) {
				t.Fatalf("segment of a rotated recording = %v, want ErrPersonalReplayDeleted", err)
			}
			// 지운 녹화의 구간은 정리가 지운다.
			if count := countTeamRows(t, store, &userReplaySegmentRow{}, "user_id = ? AND recording_id = ?", user.ID, first); count != 0 {
				t.Fatalf("segments of a rotated recording = %d rows", count)
			}
			listed, err := store.ListPersonalReplays(ctx, user.ID, TeamReplayQuery{RecordingIDs: []string{first, second}})
			if err != nil || len(listed) != 2 {
				t.Fatalf("listed by ids = %#v, %v", listed, err)
			}
			states := map[string]string{}
			for _, replay := range listed {
				states[replay.RecordingID] = replay.State
			}
			if states[first] != TeamReplayDeleted || states[second] != TeamReplayEnded {
				t.Fatalf("states by ids = %#v", states)
			}
			time.Sleep(5 * time.Millisecond)
			fourth := startPersonalTestReplay(t, store, user)
			requirePersonalReplayState(t, store, user.ID, second, TeamReplayDeleted)
			// 남은 둘은 진행 중이라 지울 수 없다 — 다섯째는 기다린다.
			if _, err := store.StartPersonalReplay(ctx, user.ID, user.VaultEpoch, uuid.NewString(), "s"); !errors.Is(err, ErrPersonalReplayQuotaBusy) {
				t.Fatalf("start while full of live recordings = %v, want ErrPersonalReplayQuotaBusy", err)
			}
			completePersonalTestReplay(t, store, user, third, -1)
			time.Sleep(5 * time.Millisecond)
			fifth := startPersonalTestReplay(t, store, user)
			requirePersonalReplayState(t, store, user.ID, third, TeamReplayDeleted)
			requirePersonalReplayState(t, store, user.ID, fourth, TeamReplayLive)
			requirePersonalReplayState(t, store, user.ID, fifth, TeamReplayLive)
			recent, err := store.ListPersonalReplays(ctx, user.ID, TeamReplayQuery{Limit: 10})
			if err != nil || len(recent) != 2 || recent[0].RecordingID != fifth || recent[1].RecordingID != fourth {
				t.Fatalf("recent replays = %#v, %v", recent, err)
			}
			page, err := store.ListPersonalReplays(ctx, user.ID, TeamReplayQuery{Before: fifth, Limit: 10})
			if err != nil || len(page) != 1 || page[0].RecordingID != fourth {
				t.Fatalf("next page = %#v, %v", page, err)
			}
			requirePersonalReplayTotals(t, store, user.ID)
		})
	}
}

func TestPersonalReplayRotationByBytesAndTruncation(t *testing.T) {
	for _, testCase := range storeTestCases() {
		t.Run(testCase.name, func(t *testing.T) {
			store := testCase.open(t)
			ctx := context.Background()
			store.SetPersonalHistoryLimits(PersonalHistoryLimits{ReplayMaxBytes: 100, ReplayMaxBytesPerRecording: 80})
			user := createTeamTestUser(t, store, "personal-bytes@example.com", true)

			first := startPersonalTestReplay(t, store, user)
			putPersonalTestSegment(t, store, user, first, 0, 60)
			completePersonalTestReplay(t, store, user, first, 0)
			time.Sleep(5 * time.Millisecond)
			second := startPersonalTestReplay(t, store, user)
			putPersonalTestSegment(t, store, user, second, 0, 30)
			// 90 + 30 > 100 — 끝난 첫째(60)를 지워 자리를 만든다. 진행 중인 둘째는 지우지 않는다.
			putPersonalTestSegment(t, store, user, second, 1, 30)
			requirePersonalReplayState(t, store, user.ID, first, TeamReplayDeleted)
			if _, total := requirePersonalReplayTotals(t, store, user.ID); total != 60 {
				t.Fatalf("account bytes = %d, want 60", total)
			}
			third := startPersonalTestReplay(t, store, user)
			// 60 + 50 > 100 인데 남은 녹화는 진행 중이다 — 받지 않고 나중에 다시 보내게 한다.
			if err := store.PutPersonalReplaySegment(ctx, user.ID, user.VaultEpoch, third, 0, "i", bytes.Repeat([]byte{'x'}, 49)); !errors.Is(err, ErrPersonalReplayQuotaBusy) {
				t.Fatalf("segment while full = %v, want ErrPersonalReplayQuotaBusy", err)
			}

			// 한 개 최대(80)를 넘게 하는 구간부터는 받지 않고, 녹화는 잘린 채 앞부분이 남는다.
			if err := store.PutPersonalReplaySegment(ctx, user.ID, user.VaultEpoch, second, 2, "i", bytes.Repeat([]byte{'x'}, 29)); !errors.Is(err, ErrPersonalReplayTooLarge) {
				t.Fatalf("segment over the per-recording max = %v, want ErrPersonalReplayTooLarge", err)
			}
			requirePersonalReplayState(t, store, user.ID, second, TeamReplayTruncated)
			if err := store.PutPersonalReplaySegment(ctx, user.ID, user.VaultEpoch, second, 2, "i", []byte("x")); !errors.Is(err, ErrPersonalReplayTooLarge) {
				t.Fatalf("segment after truncation = %v, want ErrPersonalReplayTooLarge", err)
			}
			// 잘린 녹화의 끝은 빠진 구간을 따지지 않고 받는다(뒤는 오지 않는다).
			if err := store.CompletePersonalReplay(ctx, user.ID, user.VaultEpoch, second, TeamReplayCompleteInput{EndMeta: "end", LastSegment: 7}); err != nil {
				t.Fatalf("complete truncated: %v", err)
			}
			detail, err := store.GetPersonalReplay(ctx, user.ID, second)
			if err != nil || detail.State != TeamReplayTruncated || detail.EndMeta != "end" || detail.EndedAt == nil || len(detail.Segments) != 2 {
				t.Fatalf("truncated detail = %#v, %v", detail, err)
			}
			if _, total := requirePersonalReplayTotals(t, store, user.ID); total != 60 {
				t.Fatalf("account bytes after truncation = %d, want 60", total)
			}
			// 이제 둘째는 지울 수 있다 — 셋째의 구간이 들어간다.
			putPersonalTestSegment(t, store, user, third, 0, 50)
			requirePersonalReplayState(t, store, user.ID, second, TeamReplayDeleted)
			requirePersonalReplayTotals(t, store, user.ID)
		})
	}
}

func TestPersonalReplayExtras(t *testing.T) {
	for _, testCase := range storeTestCases() {
		t.Run(testCase.name, func(t *testing.T) {
			store := testCase.open(t)
			ctx := context.Background()
			store.SetPersonalHistoryLimits(PersonalHistoryLimits{ReplayMaxBytesPerRecording: 100})
			user := createTeamTestUser(t, store, "personal-extras@example.com", true)
			recordingID := startPersonalTestReplay(t, store, user)
			putPersonalTestSegment(t, store, user, recordingID, 0, 20)

			// 진행 중에도 구간을 따라 올라온다.
			if err := store.PutPersonalReplayExtra(ctx, user.ID, user.VaultEpoch, recordingID, "commands", 0, []byte("cmd-0")); err != nil {
				t.Fatalf("put commands: %v", err)
			}
			completePersonalTestReplay(t, store, user, recordingID, 0)
			// 훑기가 뒤따라와 끝난 뒤에 오는 덧붙임도 받는다.
			if err := store.PutPersonalReplayExtra(ctx, user.ID, user.VaultEpoch, recordingID, "snapshot", 0, []byte("screen")); err != nil {
				t.Fatalf("put snapshot after the end: %v", err)
			}
			// 덧붙임이 한 개 최대를 넘기면 그 덧붙임만 받지 않는다 — 녹화는 그대로다.
			if err := store.PutPersonalReplayExtra(ctx, user.ID, user.VaultEpoch, recordingID, "snapshot", 1, bytes.Repeat([]byte{'s'}, 80)); !errors.Is(err, ErrPersonalReplayTooLarge) {
				t.Fatalf("extra over the per-recording max = %v, want ErrPersonalReplayTooLarge", err)
			}
			requirePersonalReplayState(t, store, user.ID, recordingID, TeamReplayEnded)

			detail, err := store.GetPersonalReplay(ctx, user.ID, recordingID)
			if err != nil || len(detail.Extras) != 2 || detail.Extras[0].Kind != "commands" || detail.Extras[1].Kind != "snapshot" {
				t.Fatalf("extras in detail = %#v, %v", detail.Extras, err)
			}
			commands, err := store.ReadPersonalReplayExtras(ctx, user.ID, recordingID, "commands", 0, 10, 1<<20)
			if err != nil || len(commands) != 1 || commands[0].Index != 0 || string(commands[0].Data) != "cmd-0" {
				t.Fatalf("commands = %#v, %v", commands, err)
			}
			snapshots, err := store.ReadPersonalReplayExtras(ctx, user.ID, recordingID, "snapshot", 1, 10, 1<<20)
			if err != nil || len(snapshots) != 0 {
				t.Fatalf("snapshots from 1 = %#v, %v", snapshots, err)
			}
			if _, total := requirePersonalReplayTotals(t, store, user.ID); total != 20+5+6 {
				t.Fatalf("account bytes with extras = %d", total)
			}
		})
	}
}

// 다른 계정의 기록·녹화는 보이지도 고쳐지지도 않는다. 같은 ID 를 써도 계정마다 따로다.
func TestPersonalHistoryIsIsolatedPerAccount(t *testing.T) {
	for _, testCase := range storeTestCases() {
		t.Run(testCase.name, func(t *testing.T) {
			store := testCase.open(t)
			ctx := context.Background()
			alice := createTeamTestUser(t, store, "personal-alice@example.com", true)
			bob := createTeamTestUser(t, store, "personal-bob@example.com", true)

			if _, err := store.AppendPersonalEvents(ctx, alice.ID, alice.VaultEpoch, []TeamEventInput{appTeamEvent("shared", time.Now()), appTeamEvent("alice-only", time.Now())}); err != nil {
				t.Fatalf("alice append: %v", err)
			}
			// 같은 event_id 라도 계정이 다르면 따로 받는다. 순번도 계정마다 1 부터다.
			if appended, err := store.AppendPersonalEvents(ctx, bob.ID, bob.VaultEpoch, []TeamEventInput{appTeamEvent("shared", time.Now())}); err != nil || appended != 1 {
				t.Fatalf("bob append = %d, %v", appended, err)
			}
			bobEvents, err := store.ListPersonalEvents(ctx, bob.ID, TeamEventQuery{Limit: 100})
			if err != nil || len(bobEvents) != 1 || bobEvents[0].EventID != "shared" || bobEvents[0].Seq != 1 ||
				bobEvents[0].AuthorUserID != bob.ID || bobEvents[0].AuthorEmail != bob.Email || bobEvents[0].Payload != "sealed-shared" {
				t.Fatalf("bob events = %#v, %v", bobEvents, err)
			}
			aliceEvents, err := store.ListPersonalEvents(ctx, alice.ID, TeamEventQuery{Limit: 100})
			if err != nil || len(aliceEvents) != 2 || aliceEvents[0].AuthorUserID != alice.ID || aliceEvents[1].AuthorUserID != alice.ID {
				t.Fatalf("alice events = %#v, %v", aliceEvents, err)
			}

			aliceRecording := startPersonalTestReplay(t, store, alice)
			putPersonalTestSegment(t, store, alice, aliceRecording, 0, 40)
			if err := store.PutPersonalReplayExtra(ctx, alice.ID, alice.VaultEpoch, aliceRecording, "commands", 0, []byte("cmd")); err != nil {
				t.Fatalf("alice extra: %v", err)
			}
			for name, err := range map[string]error{
				"segment": store.PutPersonalReplaySegment(ctx, bob.ID, bob.VaultEpoch, aliceRecording, 1, "i", []byte("x")),
				"extra":   store.PutPersonalReplayExtra(ctx, bob.ID, bob.VaultEpoch, aliceRecording, "commands", 1, []byte("x")),
				"complete": store.CompletePersonalReplay(ctx, bob.ID, bob.VaultEpoch, aliceRecording,
					TeamReplayCompleteInput{EndMeta: "e", LastSegment: 0}),
			} {
				if !errors.Is(err, ErrPersonalReplayNotFound) {
					t.Fatalf("bob %s on alice's recording = %v, want ErrPersonalReplayNotFound", name, err)
				}
			}
			if _, err := store.GetPersonalReplay(ctx, bob.ID, aliceRecording); !errors.Is(err, ErrPersonalReplayNotFound) {
				t.Fatalf("bob reads alice's recording = %v, want ErrPersonalReplayNotFound", err)
			}
			if _, err := store.ReadPersonalReplaySegments(ctx, bob.ID, aliceRecording, 0, 10, 1<<20); !errors.Is(err, ErrPersonalReplayNotFound) {
				t.Fatalf("bob reads alice's segments = %v, want ErrPersonalReplayNotFound", err)
			}
			if _, err := store.ReadPersonalReplayExtras(ctx, bob.ID, aliceRecording, "commands", 0, 10, 1<<20); !errors.Is(err, ErrPersonalReplayNotFound) {
				t.Fatalf("bob reads alice's extras = %v, want ErrPersonalReplayNotFound", err)
			}
			if listed, err := store.ListPersonalReplays(ctx, bob.ID, TeamReplayQuery{RecordingIDs: []string{aliceRecording}}); err != nil || len(listed) != 0 {
				t.Fatalf("bob lists alice's recording by id = %#v, %v", listed, err)
			}
			if listed, err := store.ListPersonalReplays(ctx, bob.ID, TeamReplayQuery{Limit: 10}); err != nil || len(listed) != 0 {
				t.Fatalf("bob's recordings = %#v, %v", listed, err)
			}
			// bob 이 같은 녹화 ID 로 시작해도 bob 의 녹화가 따로 생긴다 — alice 의 것은 그대로다.
			bobSame, err := store.StartPersonalReplay(ctx, bob.ID, bob.VaultEpoch, aliceRecording, "bob-start")
			if err != nil || bobSame.State != TeamReplayLive || bobSame.SegmentCount != 0 || bobSame.AuthorUserID != bob.ID {
				t.Fatalf("bob start with the same id = %#v, %v", bobSame, err)
			}
			putPersonalTestSegment(t, store, bob, aliceRecording, 0, 10)
			aliceDetail, err := store.GetPersonalReplay(ctx, alice.ID, aliceRecording)
			if err != nil || aliceDetail.StartMeta != "start-"+aliceRecording || aliceDetail.TotalBytes != 40+3 || len(aliceDetail.Extras) != 1 {
				t.Fatalf("alice's recording after bob's = %#v, %v", aliceDetail, err)
			}
			bobDetail, err := store.GetPersonalReplay(ctx, bob.ID, aliceRecording)
			if err != nil || bobDetail.StartMeta != "bob-start" || bobDetail.TotalBytes != 10 || len(bobDetail.Extras) != 0 {
				t.Fatalf("bob's recording = %#v, %v", bobDetail, err)
			}
			if count, total := requirePersonalReplayTotals(t, store, alice.ID); count != 1 || total != 43 {
				t.Fatalf("alice totals = %d / %d", count, total)
			}
			if count, total := requirePersonalReplayTotals(t, store, bob.ID); count != 1 || total != 10 {
				t.Fatalf("bob totals = %d / %d", count, total)
			}
		})
	}
}

// 볼트 초기화는 개인 기록을 지우고 녹화를 "지워짐"으로 돌리고 녹화 합계를 0 으로 돌린다. 기록 순번은 그대로라 앱이
// 쥔 after 기준이 새 기록에도 맞는다. 초기화 전 녹화는 없는 것처럼 보이고, 새 동기화 암호를 설정하기 전(볼트 행 없음)에는
// 아무것도 쓸 수 없다. 다른 계정은 그대로다.
func TestPersonalHistoryVaultResetClearsEventsAndReplays(t *testing.T) {
	for _, testCase := range storeTestCases() {
		t.Run(testCase.name, func(t *testing.T) {
			store := testCase.open(t)
			ctx := context.Background()
			user := createTeamTestUser(t, store, "personal-reset@example.com", true)
			other := createTeamTestUser(t, store, "personal-reset-other@example.com", true)

			for index := 1; index <= 3; index++ {
				if _, err := store.AppendPersonalEvents(ctx, user.ID, user.VaultEpoch, []TeamEventInput{appTeamEvent(fmt.Sprintf("e%d", index), time.Now())}); err != nil {
					t.Fatalf("append %d: %v", index, err)
				}
			}
			ended := startPersonalTestReplay(t, store, user)
			putPersonalTestSegment(t, store, user, ended, 0, 30)
			if err := store.PutPersonalReplayExtra(ctx, user.ID, user.VaultEpoch, ended, "commands", 0, []byte("cmd")); err != nil {
				t.Fatalf("put extra: %v", err)
			}
			completePersonalTestReplay(t, store, user, ended, 0)
			live := startPersonalTestReplay(t, store, user)
			putPersonalTestSegment(t, store, user, live, 0, 20)
			if _, err := store.AppendPersonalEvents(ctx, other.ID, other.VaultEpoch, []TeamEventInput{appTeamEvent("keep", time.Now())}); err != nil {
				t.Fatalf("other append: %v", err)
			}
			otherRecording := startPersonalTestReplay(t, store, other)
			putPersonalTestSegment(t, store, other, otherRecording, 0, 25)

			newEpoch, err := store.ResetUserVault(ctx, user.ID, user.VaultEpoch)
			if err != nil {
				t.Fatalf("ResetUserVault() error = %v", err)
			}
			if count := countTeamRows(t, store, &userEventRow{}, "user_id = ?", user.ID); count != 0 {
				t.Fatalf("events after reset = %d rows", count)
			}
			for _, recordingID := range []string{ended, live} {
				var replay userReplayRow
				if err := store.db.Where("user_id = ? AND recording_id = ?", user.ID, recordingID).Take(&replay).Error; err != nil {
					t.Fatalf("read replay: %v", err)
				}
				if replay.State != TeamReplayDeleted || replay.StartMeta != "" || replay.EndMeta != nil || replay.Purged || replay.VaultEpoch != user.VaultEpoch {
					t.Fatalf("replay after reset = %#v", replay)
				}
			}
			counters := readHistoryCounters(t, store, user.ID)
			if counters.HistoryEventSeq != 3 || counters.HistoryReplayCount != 0 || counters.HistoryReplayBytes != 0 {
				t.Fatalf("counters after reset = seq %d / %d recordings / %d bytes", counters.HistoryEventSeq, counters.HistoryReplayCount, counters.HistoryReplayBytes)
			}
			requirePersonalReplayTotals(t, store, user.ID)
			// 초기화 전 녹화는 없는 것이다 — ids 로 물어도 빠진다.
			if _, err := store.GetPersonalReplay(ctx, user.ID, ended); !errors.Is(err, ErrPersonalReplayNotFound) {
				t.Fatalf("recording after reset = %v, want ErrPersonalReplayNotFound", err)
			}
			if listed, err := store.ListPersonalReplays(ctx, user.ID, TeamReplayQuery{Limit: 10}); err != nil || len(listed) != 0 {
				t.Fatalf("recordings after reset = %#v, %v", listed, err)
			}
			if listed, err := store.ListPersonalReplays(ctx, user.ID, TeamReplayQuery{RecordingIDs: []string{ended, live}}); err != nil || len(listed) != 0 {
				t.Fatalf("recordings by id after reset = %#v, %v", listed, err)
			}
			// 옛 세대의 기기는 더 쓰지 못한다. 새 세대로도 볼트 행이 생기기 전(새 동기화 암호 설정 전)에는 못 쓴다.
			if _, err := store.AppendPersonalEvents(ctx, user.ID, user.VaultEpoch, []TeamEventInput{appTeamEvent("late", time.Now())}); !errors.Is(err, ErrVaultEpochMismatch) {
				t.Fatalf("old-epoch append after reset = %v, want ErrVaultEpochMismatch", err)
			}
			if err := store.PutPersonalReplaySegment(ctx, user.ID, user.VaultEpoch, live, 1, "i", []byte("x")); !errors.Is(err, ErrVaultEpochMismatch) {
				t.Fatalf("old-epoch segment after reset = %v, want ErrVaultEpochMismatch", err)
			}
			if _, err := store.AppendPersonalEvents(ctx, user.ID, newEpoch, []TeamEventInput{appTeamEvent("no-vault", time.Now())}); !errors.Is(err, ErrVaultEpochMismatch) {
				t.Fatalf("append before re-setup = %v, want ErrVaultEpochMismatch", err)
			}

			// 정리가 구간·덧붙임을 지운다. 계정은 남아 있으니 "지워짐" 행은 남는다.
			store.sweepPersonalReplaysNow()
			for _, model := range []any{&userReplaySegmentRow{}, &userReplayExtraRow{}} {
				if count := countTeamRows(t, store, model, "user_id = ?", user.ID); count != 0 {
					t.Fatalf("%T rows after reset and sweep = %d", model, count)
				}
			}
			if count := countTeamRows(t, store, &userReplayRow{}, "user_id = ? AND state = ? AND purged = ?", user.ID, TeamReplayDeleted, true); count != 2 {
				t.Fatalf("purged tombstones = %d, want 2", count)
			}

			// 새 볼트로 다시 시작하면 순번은 이어진다.
			user.VaultEpoch = createTeamTestVault(t, store, user.ID)
			if _, err := store.AppendPersonalEvents(ctx, user.ID, user.VaultEpoch, []TeamEventInput{appTeamEvent("e1", time.Now())}); err != nil {
				t.Fatalf("append after re-setup: %v", err)
			}
			fresh, err := store.ListPersonalEvents(ctx, user.ID, TeamEventQuery{After: 3})
			if err != nil || len(fresh) != 1 || fresh[0].Seq != 4 || fresh[0].EventID != "e1" {
				t.Fatalf("events after re-setup = %#v, %v", fresh, err)
			}
			restarted := startPersonalTestReplay(t, store, user)
			putPersonalTestSegment(t, store, user, restarted, 0, 15)
			if count, total := requirePersonalReplayTotals(t, store, user.ID); count != 1 || total != 15 {
				t.Fatalf("totals after re-setup = %d / %d", count, total)
			}

			// 다른 계정은 그대로다.
			if count := countTeamRows(t, store, &userEventRow{}, "user_id = ?", other.ID); count != 1 {
				t.Fatalf("other account events = %d", count)
			}
			requirePersonalReplayState(t, store, other.ID, otherRecording, TeamReplayLive)
			if count, total := requirePersonalReplayTotals(t, store, other.ID); count != 1 || total != 25 {
				t.Fatalf("other account totals = %d / %d", count, total)
			}
		})
	}
}

// resetAndSetUpAgain 은 볼트를 초기화하고 새 동기화 암호를 설정한 계정(새 세대)을 돌려준다. 다음 쓰기에 정리 작업이
// 바로 돌지 않게 해 둔다 — 초기화 전 녹화의 구간이 남아 있는 채로 시험하려고.
func resetAndSetUpAgain(t *testing.T, store *GormStore, user teamTestUser) teamTestUser {
	t.Helper()
	if _, err := store.ResetUserVault(context.Background(), user.ID, user.VaultEpoch); err != nil {
		t.Fatalf("ResetUserVault() error = %v", err)
	}
	user.VaultEpoch = createTeamTestVault(t, store, user.ID)
	holdPersonalReplaySweep(store)
	return user
}

// holdPersonalReplaySweep 은 개인 녹화 정리를 방금 돈 것으로 쳐서, 간격(5분) 안의 쓰기가 정리를 부르지 않게 한다.
func holdPersonalReplaySweep(store *GormStore) {
	store.shouldSweepExpired(personalReplaySweepKey, time.Now().UTC())
}

func readPersonalSegmentData(t *testing.T, store *GormStore, user teamTestUser, recordingID string) map[int64]string {
	t.Helper()
	blobs, err := store.ReadPersonalReplaySegments(context.Background(), user.ID, recordingID, 0, 256, 64<<20)
	if err != nil {
		t.Fatalf("ReadPersonalReplaySegments(%s) error = %v", recordingID, err)
	}
	data := make(map[int64]string, len(blobs))
	for _, blob := range blobs {
		data[blob.Index] = string(blob.Data)
	}
	return data
}

// 볼트 초기화 뒤 앱은 로컬 녹화를 같은 녹화 ID 로 새 키로 다시 올린다. 초기화 전 녹화는 목록·읽기·올리기 모두에서 없는
// 것이고(올리던 녹화는 404 라 앱이 처음부터 다시 올린다), 같은 ID 로 시작하면 남은 구간을 지우고 새 녹화로 되살아난다.
func TestPersonalReplaysFromBeforeAVaultResetCanBeUploadedAgain(t *testing.T) {
	for _, testCase := range storeTestCases() {
		t.Run(testCase.name, func(t *testing.T) {
			store := testCase.open(t)
			ctx := context.Background()
			user := createTeamTestUser(t, store, "personal-reupload@example.com", true)
			oldEpoch := user.VaultEpoch

			finished := startPersonalTestReplay(t, store, user)
			for index := int64(0); index < 3; index++ {
				if err := store.PutPersonalReplaySegment(ctx, user.ID, oldEpoch, finished, index, "old-info", []byte(fmt.Sprintf("old-%d", index))); err != nil {
					t.Fatalf("old segment %d: %v", index, err)
				}
			}
			for _, kind := range []string{"commands", "snapshot"} {
				if err := store.PutPersonalReplayExtra(ctx, user.ID, oldEpoch, finished, kind, 0, []byte("old-"+kind)); err != nil {
					t.Fatalf("old %s: %v", kind, err)
				}
			}
			completePersonalTestReplay(t, store, user, finished, 2)
			inFlight := startPersonalTestReplay(t, store, user)
			putPersonalTestSegment(t, store, user, inFlight, 0, 20)

			user = resetAndSetUpAgain(t, store, user)
			if user.VaultEpoch <= oldEpoch {
				t.Fatalf("epoch did not move: %d -> %d", oldEpoch, user.VaultEpoch)
			}

			// 초기화 전 녹화는 없는 것이다 — 목록·읽기.
			if listed, err := store.ListPersonalReplays(ctx, user.ID, TeamReplayQuery{RecordingIDs: []string{finished, inFlight}}); err != nil || len(listed) != 0 {
				t.Fatalf("old recordings by id = %#v, %v", listed, err)
			}
			if listed, err := store.ListPersonalReplays(ctx, user.ID, TeamReplayQuery{Before: finished, Limit: 10}); err != nil || len(listed) != 0 {
				t.Fatalf("page before an old recording = %#v, %v", listed, err)
			}
			if _, err := store.GetPersonalReplay(ctx, user.ID, finished); !errors.Is(err, ErrPersonalReplayNotFound) {
				t.Fatalf("old recording detail = %v, want ErrPersonalReplayNotFound", err)
			}
			if _, err := store.ReadPersonalReplaySegments(ctx, user.ID, finished, 0, 10, 1<<20); !errors.Is(err, ErrPersonalReplayNotFound) {
				t.Fatalf("old recording segments = %v, want ErrPersonalReplayNotFound", err)
			}
			if _, err := store.ReadPersonalReplayExtras(ctx, user.ID, finished, "commands", 0, 10, 1<<20); !errors.Is(err, ErrPersonalReplayNotFound) {
				t.Fatalf("old recording extras = %v, want ErrPersonalReplayNotFound", err)
			}
			// 올리던 녹화를 새 세대로 이어 올려도 없는 녹화다 — 앱은 처음부터 다시 올린다.
			if err := store.PutPersonalReplaySegment(ctx, user.ID, user.VaultEpoch, inFlight, 1, "i", []byte("x")); !errors.Is(err, ErrPersonalReplayNotFound) {
				t.Fatalf("in-flight segment after reset = %v, want ErrPersonalReplayNotFound", err)
			}
			if err := store.PutPersonalReplayExtra(ctx, user.ID, user.VaultEpoch, inFlight, "commands", 0, []byte("c")); !errors.Is(err, ErrPersonalReplayNotFound) {
				t.Fatalf("in-flight extra after reset = %v, want ErrPersonalReplayNotFound", err)
			}
			if err := store.CompletePersonalReplay(ctx, user.ID, user.VaultEpoch, inFlight, TeamReplayCompleteInput{EndMeta: "e", LastSegment: 0}); !errors.Is(err, ErrPersonalReplayNotFound) {
				t.Fatalf("in-flight complete after reset = %v, want ErrPersonalReplayNotFound", err)
			}
			// 정리가 아직 돌지 않아 옛 구간이 남아 있다.
			if count := countTeamRows(t, store, &userReplaySegmentRow{}, "user_id = ? AND recording_id = ?", user.ID, finished); count != 3 {
				t.Fatalf("leftover segments before re-upload = %d, want 3", count)
			}

			// 같은 ID 로 다시 시작하면 새 녹화로 되살아난다 — 남은 구간·덧붙임은 지워진다.
			started, err := store.StartPersonalReplay(ctx, user.ID, user.VaultEpoch, finished, "new-start")
			if err != nil || started.State != TeamReplayLive || started.SegmentCount != 0 || started.LastSegment != -1 || started.TotalBytes != 0 ||
				started.EndedAt != nil || started.AuthorUserID != user.ID {
				t.Fatalf("resurrected = %#v, %v", started, err)
			}
			var row userReplayRow
			if err := store.db.Where("user_id = ? AND recording_id = ?", user.ID, finished).Take(&row).Error; err != nil {
				t.Fatalf("read resurrected row: %v", err)
			}
			if row.VaultEpoch != user.VaultEpoch || row.StartMeta != "new-start" || row.EndMeta != nil || row.Purged || row.State != TeamReplayLive {
				t.Fatalf("resurrected row = %#v", row)
			}
			for _, model := range []any{&userReplaySegmentRow{}, &userReplayExtraRow{}} {
				if count := countTeamRows(t, store, model, "user_id = ? AND recording_id = ?", user.ID, finished); count != 0 {
					t.Fatalf("%T leftovers after resurrection = %d", model, count)
				}
			}
			if err := store.PutPersonalReplaySegment(ctx, user.ID, user.VaultEpoch, finished, 0, "new-info-0", []byte("new-0")); err != nil {
				t.Fatalf("new segment 0: %v", err)
			}
			// 같은 녹화를 다시 시작하면(응답을 못 받은 재시도) 지금 상태를 그대로 준다 — 다시 되살리지 않는다.
			if again, err := store.StartPersonalReplay(ctx, user.ID, user.VaultEpoch, finished, "other-start"); err != nil || again.SegmentCount != 1 || again.LastSegment != 0 {
				t.Fatalf("restart after resurrection = %#v, %v", again, err)
			}
			if err := store.PutPersonalReplaySegment(ctx, user.ID, user.VaultEpoch, finished, 1, "new-info-1", []byte("new-1")); err != nil {
				t.Fatalf("new segment 1: %v", err)
			}
			if err := store.PutPersonalReplayExtra(ctx, user.ID, user.VaultEpoch, finished, "commands", 0, []byte("new-commands")); err != nil {
				t.Fatalf("new commands: %v", err)
			}
			if err := store.CompletePersonalReplay(ctx, user.ID, user.VaultEpoch, finished, TeamReplayCompleteInput{EndMeta: "new-end", LastSegment: 1}); err != nil {
				t.Fatalf("complete resurrected: %v", err)
			}

			detail, err := store.GetPersonalReplay(ctx, user.ID, finished)
			if err != nil || detail.State != TeamReplayEnded || detail.StartMeta != "new-start" || detail.EndMeta != "new-end" ||
				len(detail.Segments) != 2 || detail.Segments[1].Info != "new-info-1" || len(detail.Extras) != 1 || detail.Extras[0].Kind != "commands" {
				t.Fatalf("resurrected detail = %#v, %v", detail, err)
			}
			if data := readPersonalSegmentData(t, store, user, finished); len(data) != 2 || data[0] != "new-0" || data[1] != "new-1" {
				t.Fatalf("resurrected segments = %#v", data)
			}
			commands, err := store.ReadPersonalReplayExtras(ctx, user.ID, finished, "commands", 0, 10, 1<<20)
			if err != nil || len(commands) != 1 || string(commands[0].Data) != "new-commands" {
				t.Fatalf("resurrected commands = %#v, %v", commands, err)
			}
			if snapshots, err := store.ReadPersonalReplayExtras(ctx, user.ID, finished, "snapshot", 0, 10, 1<<20); err != nil || len(snapshots) != 0 {
				t.Fatalf("old snapshot survived = %#v, %v", snapshots, err)
			}
			listed, err := store.ListPersonalReplays(ctx, user.ID, TeamReplayQuery{RecordingIDs: []string{finished, inFlight}})
			if err != nil || len(listed) != 1 || listed[0].RecordingID != finished || listed[0].State != TeamReplayEnded {
				t.Fatalf("listed after re-upload = %#v, %v", listed, err)
			}
			if count, total := requirePersonalReplayTotals(t, store, user.ID); count != 1 || total != int64(len("new-0")+len("new-info-0")+len("new-1")+len("new-info-1")+len("new-commands")) {
				t.Fatalf("totals after re-upload = %d / %d", count, total)
			}

			// 올리던 녹화도 같은 ID 로 처음부터 다시 올린다.
			if _, err := store.StartPersonalReplay(ctx, user.ID, user.VaultEpoch, inFlight, "again"); err != nil {
				t.Fatalf("restart in-flight recording: %v", err)
			}
			putPersonalTestSegment(t, store, user, inFlight, 0, 10)
			if count, _ := requirePersonalReplayTotals(t, store, user.ID); count != 2 {
				t.Fatalf("recordings after both re-uploads = %d", count)
			}
		})
	}
}

// 되살리기는 새로 시작하는 것과 같은 한도·자리 만들기를 거친다. 자리가 없으면 아무것도 바꾸지 않는다.
func TestPersonalReplayResurrectionFollowsTheQuota(t *testing.T) {
	for _, testCase := range storeTestCases() {
		t.Run(testCase.name, func(t *testing.T) {
			store := testCase.open(t)
			ctx := context.Background()
			store.SetPersonalHistoryLimits(PersonalHistoryLimits{ReplayMaxCount: 1})
			user := createTeamTestUser(t, store, "personal-resurrect-quota@example.com", true)

			first := startPersonalTestReplay(t, store, user)
			putPersonalTestSegment(t, store, user, first, 0, 10)
			completePersonalTestReplay(t, store, user, first, 0)
			time.Sleep(5 * time.Millisecond)
			second := startPersonalTestReplay(t, store, user)
			completePersonalTestReplay(t, store, user, second, -1)
			requirePersonalReplayState(t, store, user.ID, first, TeamReplayDeleted)

			user = resetAndSetUpAgain(t, store, user)
			live := startPersonalTestReplay(t, store, user)
			// 한 자리를 진행 중인 녹화가 차지했다 — 되살릴 자리가 없다. 옛 녹화는 그대로 초기화 전 녹화다.
			if _, err := store.StartPersonalReplay(ctx, user.ID, user.VaultEpoch, second, "s"); !errors.Is(err, ErrPersonalReplayQuotaBusy) {
				t.Fatalf("resurrect while the only slot is live = %v, want ErrPersonalReplayQuotaBusy", err)
			}
			if listed, err := store.ListPersonalReplays(ctx, user.ID, TeamReplayQuery{RecordingIDs: []string{second}}); err != nil || len(listed) != 0 {
				t.Fatalf("old recording after a busy resurrect = %#v, %v", listed, err)
			}
			completePersonalTestReplay(t, store, user, live, -1)
			// 이제 끝난 녹화를 지워 자리를 만든다 — 새로 시작할 때와 같다.
			if _, err := store.StartPersonalReplay(ctx, user.ID, user.VaultEpoch, second, "s"); err != nil {
				t.Fatalf("resurrect after the slot frees: %v", err)
			}
			requirePersonalReplayState(t, store, user.ID, live, TeamReplayDeleted)
			requirePersonalReplayState(t, store, user.ID, second, TeamReplayLive)
			if count, _ := requirePersonalReplayTotals(t, store, user.ID); count != 1 {
				t.Fatalf("recordings = %d, want 1", count)
			}
			// 초기화 전에 한도로 지운 녹화(first)도 초기화 전 녹화라 되살릴 수 있다.
			completePersonalTestReplay(t, store, user, second, -1)
			time.Sleep(5 * time.Millisecond)
			if _, err := store.StartPersonalReplay(ctx, user.ID, user.VaultEpoch, first, "s"); err != nil {
				t.Fatalf("resurrect a recording rotated before the reset: %v", err)
			}
			requirePersonalReplayState(t, store, user.ID, first, TeamReplayLive)
			requirePersonalReplayTotals(t, store, user.ID)
		})
	}
}

// 지금 세대에서 한도로 지운 녹화는 그대로 "지워짐"이다 — 다시 시작·올리기·읽기 모두 지워졌다고 답하고, ids 로 물으면
// "지워짐"으로 나온다. 초기화를 거치면 그 녹화도 초기화 전 녹화가 되어 되살릴 수 있다.
func TestPersonalReplayRotationTombstonesOfTheCurrentEpochStayDeleted(t *testing.T) {
	for _, testCase := range storeTestCases() {
		t.Run(testCase.name, func(t *testing.T) {
			store := testCase.open(t)
			ctx := context.Background()
			store.SetPersonalHistoryLimits(PersonalHistoryLimits{ReplayMaxCount: 1})
			user := createTeamTestUser(t, store, "personal-tombstone@example.com", true)

			rotated := startPersonalTestReplay(t, store, user)
			putPersonalTestSegment(t, store, user, rotated, 0, 10)
			completePersonalTestReplay(t, store, user, rotated, 0)
			next := startPersonalTestReplay(t, store, user)
			requirePersonalReplayState(t, store, user.ID, rotated, TeamReplayDeleted)

			if _, err := store.StartPersonalReplay(ctx, user.ID, user.VaultEpoch, rotated, "s"); !errors.Is(err, ErrPersonalReplayDeleted) {
				t.Fatalf("restart a rotated recording = %v, want ErrPersonalReplayDeleted", err)
			}
			if err := store.PutPersonalReplaySegment(ctx, user.ID, user.VaultEpoch, rotated, 1, "i", []byte("x")); !errors.Is(err, ErrPersonalReplayDeleted) {
				t.Fatalf("segment of a rotated recording = %v, want ErrPersonalReplayDeleted", err)
			}
			if err := store.PutPersonalReplayExtra(ctx, user.ID, user.VaultEpoch, rotated, "commands", 0, []byte("c")); !errors.Is(err, ErrPersonalReplayDeleted) {
				t.Fatalf("extra of a rotated recording = %v, want ErrPersonalReplayDeleted", err)
			}
			if err := store.CompletePersonalReplay(ctx, user.ID, user.VaultEpoch, rotated, TeamReplayCompleteInput{EndMeta: "e", LastSegment: 0}); !errors.Is(err, ErrPersonalReplayDeleted) {
				t.Fatalf("complete a rotated recording = %v, want ErrPersonalReplayDeleted", err)
			}
			if _, err := store.GetPersonalReplay(ctx, user.ID, rotated); !errors.Is(err, ErrPersonalReplayDeleted) {
				t.Fatalf("read a rotated recording = %v, want ErrPersonalReplayDeleted", err)
			}
			if _, err := store.ReadPersonalReplaySegments(ctx, user.ID, rotated, 0, 10, 1<<20); !errors.Is(err, ErrPersonalReplayDeleted) {
				t.Fatalf("read segments of a rotated recording = %v, want ErrPersonalReplayDeleted", err)
			}
			listed, err := store.ListPersonalReplays(ctx, user.ID, TeamReplayQuery{RecordingIDs: []string{rotated}})
			if err != nil || len(listed) != 1 || listed[0].State != TeamReplayDeleted {
				t.Fatalf("rotated recording by id = %#v, %v", listed, err)
			}
			// 정리가 돈 뒤에도("지워짐" 행만 남아도) 그대로다.
			store.sweepPersonalReplaysNow()
			if _, err := store.StartPersonalReplay(ctx, user.ID, user.VaultEpoch, rotated, "s"); !errors.Is(err, ErrPersonalReplayDeleted) {
				t.Fatalf("restart a purged rotated recording = %v, want ErrPersonalReplayDeleted", err)
			}

			completePersonalTestReplay(t, store, user, next, -1)
			user = resetAndSetUpAgain(t, store, user)
			if listed, err := store.ListPersonalReplays(ctx, user.ID, TeamReplayQuery{RecordingIDs: []string{rotated}}); err != nil || len(listed) != 0 {
				t.Fatalf("rotated recording after reset = %#v, %v", listed, err)
			}
			if _, err := store.StartPersonalReplay(ctx, user.ID, user.VaultEpoch, rotated, "again"); err != nil {
				t.Fatalf("resurrect a recording rotated before the reset: %v", err)
			}
			requirePersonalReplayState(t, store, user.ID, rotated, TeamReplayLive)
		})
	}
}

// 정리 작업이 지울 녹화를 고른 뒤 그 녹화가 되살아나 새 구간이 올라와도, 정리는 새 구간을 지우지 않는다 — 사용자 행을
// 잠근 뒤 녹화가 아직 "지워짐"인지 다시 보고 지운다.
func TestPersonalReplayPurgeCannotEatAResurrectedRecording(t *testing.T) {
	for _, testCase := range storeTestCases() {
		t.Run(testCase.name, func(t *testing.T) {
			store := testCase.open(t)
			ctx := context.Background()
			user := createTeamTestUser(t, store, "personal-purge-race@example.com", true)
			recordingID := startPersonalTestReplay(t, store, user)
			for index := int64(0); index < 5; index++ {
				putPersonalTestSegment(t, store, user, recordingID, index, 30)
			}
			if err := store.PutPersonalReplayExtra(ctx, user.ID, user.VaultEpoch, recordingID, "snapshot", 0, []byte("old-snapshot")); err != nil {
				t.Fatalf("old extra: %v", err)
			}
			completePersonalTestReplay(t, store, user, recordingID, 4)
			user = resetAndSetUpAgain(t, store, user)

			// 정리가 고를 대상 — 아직 "지워짐"이고 다 지우지 않은 녹화다.
			var targets []userReplayRow
			if err := store.db.Select("user_id", "recording_id").Where("state = ? AND purged = ?", TeamReplayDeleted, false).Find(&targets).Error; err != nil {
				t.Fatalf("pick purge targets: %v", err)
			}
			if len(targets) != 1 || targets[0].RecordingID != recordingID {
				t.Fatalf("purge targets = %#v", targets)
			}

			// 고른 뒤에 되살아나 새 구간이 올라온다.
			if _, err := store.StartPersonalReplay(ctx, user.ID, user.VaultEpoch, recordingID, "new-start"); err != nil {
				t.Fatalf("resurrect: %v", err)
			}
			for index := int64(0); index < 2; index++ {
				if err := store.PutPersonalReplaySegment(ctx, user.ID, user.VaultEpoch, recordingID, index, "new-info", []byte(fmt.Sprintf("new-%d", index))); err != nil {
					t.Fatalf("new segment %d: %v", index, err)
				}
			}
			if err := store.PutPersonalReplayExtra(ctx, user.ID, user.VaultEpoch, recordingID, "commands", 0, []byte("new-commands")); err != nil {
				t.Fatalf("new extra: %v", err)
			}

			// 이제 정리가 고른 대상을 지우러 온다.
			deleted, done, err := store.purgePersonalReplayBatch(targets[0].UserID, targets[0].RecordingID, personalReplayPurgeBatch)
			if err != nil || deleted != 0 || !done {
				t.Fatalf("purge of a resurrected recording = %d deleted, done %v, %v", deleted, done, err)
			}
			store.sweepPersonalReplaysNow()

			if data := readPersonalSegmentData(t, store, user, recordingID); len(data) != 2 || data[0] != "new-0" || data[1] != "new-1" {
				t.Fatalf("segments after the purge = %#v", data)
			}
			if count := countTeamRows(t, store, &userReplayExtraRow{}, "user_id = ? AND recording_id = ?", user.ID, recordingID); count != 1 {
				t.Fatalf("extras after the purge = %d, want 1", count)
			}
			requirePersonalReplayState(t, store, user.ID, recordingID, TeamReplayLive)
			requirePersonalReplayTotals(t, store, user.ID)
		})
	}
}

// 정리와 되살리기·올리기를 동시에 돌려도 교착 없이 끝나고, 되살린 녹화의 새 구간은 하나도 지워지지 않으며 합계가 맞는다.
// SQLite 는 연결 하나로 트랜잭션을 통째로 직렬화해 "정리가 고른 뒤 되살아남" 순서를 거의 만들지 못한다 — 그 순서는
// TestPersonalReplayPurgeCannotEatAResurrectedRecording 이 그대로 재현한다. 실제 경쟁은 MySQL·Postgres 실행
// (SYNC_API_MYSQL_DSN 등)에서 드러난다.
func TestPersonalReplayPurgeAndResurrectionRunConcurrently(t *testing.T) {
	for _, testCase := range storeTestCases() {
		t.Run(testCase.name, func(t *testing.T) {
			store := testCase.open(t)
			ctx := context.Background()
			user := createTeamTestUser(t, store, "personal-purge-concurrent@example.com", true)
			recordings := make([]string, 0, 6)
			for count := 0; count < 6; count++ {
				recordingID := startPersonalTestReplay(t, store, user)
				for index := int64(0); index < 6; index++ {
					putPersonalTestSegment(t, store, user, recordingID, index, 40)
				}
				completePersonalTestReplay(t, store, user, recordingID, 5)
				recordings = append(recordings, recordingID)
			}
			user = resetAndSetUpAgain(t, store, user)

			errs := make(chan error, 16)
			var workers sync.WaitGroup
			start := make(chan struct{})
			workers.Add(2)
			go func() {
				defer workers.Done()
				<-start
				for round := 0; round < 30; round++ {
					store.sweepPersonalReplaysNow()
				}
			}()
			go func() {
				defer workers.Done()
				<-start
				for _, recordingID := range recordings {
					if _, err := store.StartPersonalReplay(ctx, user.ID, user.VaultEpoch, recordingID, "new"); err != nil {
						errs <- fmt.Errorf("resurrect %s: %w", recordingID, err)
						return
					}
					for index := int64(0); index < 3; index++ {
						if err := store.PutPersonalReplaySegment(ctx, user.ID, user.VaultEpoch, recordingID, index, "i", []byte(fmt.Sprintf("%s-%d", recordingID, index))); err != nil {
							errs <- fmt.Errorf("upload %s #%d: %w", recordingID, index, err)
							return
						}
					}
					if err := store.CompletePersonalReplay(ctx, user.ID, user.VaultEpoch, recordingID, TeamReplayCompleteInput{EndMeta: "e", LastSegment: 2}); err != nil {
						errs <- fmt.Errorf("complete %s: %w", recordingID, err)
						return
					}
				}
			}()
			close(start)
			workers.Wait()
			close(errs)
			for err := range errs {
				t.Fatal(err)
			}
			store.sweepPersonalReplaysNow()
			for _, recordingID := range recordings {
				data := readPersonalSegmentData(t, store, user, recordingID)
				if len(data) != 3 {
					t.Fatalf("recording %s has %d segments after the race, want 3: %#v", recordingID, len(data), data)
				}
				for index := int64(0); index < 3; index++ {
					if want := fmt.Sprintf("%s-%d", recordingID, index); data[index] != want {
						t.Fatalf("recording %s segment %d = %q, want %q", recordingID, index, data[index], want)
					}
				}
				requirePersonalReplayState(t, store, user.ID, recordingID, TeamReplayEnded)
			}
			requirePersonalReplayTotals(t, store, user.ID)
		})
	}
}

// 펜스는 개인 push 처럼 E2EE(v2) 볼트 행을 요구한다 — 볼트가 없는 계정, v1 볼트 계정, 초기화 뒤 새 동기화 암호를 설정하기
// 전의 계정은 세대가 맞아도 쓰지 못한다.
func TestPersonalHistoryFenceRequiresAnE2EEVaultRow(t *testing.T) {
	for _, testCase := range storeTestCases() {
		t.Run(testCase.name, func(t *testing.T) {
			store := testCase.open(t)
			ctx := context.Background()
			noVault := createTeamTestUser(t, store, "personal-no-vault@example.com", false)
			legacy := createTeamTestUser(t, store, "personal-v1-vault@example.com", false)
			legacyVault, err := store.GetOrCreateUserVaultKey(ctx, legacy.ID)
			if err != nil || legacyVault.Version != 1 {
				t.Fatalf("GetOrCreateUserVaultKey() = %#v, %v", legacyVault, err)
			}
			legacy.VaultEpoch = legacyVault.Epoch
			reset := createTeamTestUser(t, store, "personal-reset-no-vault@example.com", true)
			recordingID := startPersonalTestReplay(t, store, reset)
			resetEpoch, err := store.ResetUserVault(ctx, reset.ID, reset.VaultEpoch)
			if err != nil {
				t.Fatalf("ResetUserVault() error = %v", err)
			}
			reset.VaultEpoch = resetEpoch

			for _, user := range []teamTestUser{noVault, legacy, reset} {
				epoch := user.VaultEpoch
				writes := map[string]error{
					"append": func() error {
						_, err := store.AppendPersonalEvents(ctx, user.ID, epoch, []TeamEventInput{appTeamEvent("e1", time.Now())})
						return err
					}(),
					"start": func() error {
						_, err := store.StartPersonalReplay(ctx, user.ID, epoch, uuid.NewString(), "s")
						return err
					}(),
					"segment":  store.PutPersonalReplaySegment(ctx, user.ID, epoch, recordingID, 0, "i", []byte("x")),
					"extra":    store.PutPersonalReplayExtra(ctx, user.ID, epoch, recordingID, "commands", 0, []byte("c")),
					"complete": store.CompletePersonalReplay(ctx, user.ID, epoch, recordingID, TeamReplayCompleteInput{EndMeta: "e", LastSegment: -1}),
				}
				for name, err := range writes {
					if !errors.Is(err, ErrVaultEpochMismatch) {
						t.Fatalf("%s %s with epoch %d = %v, want ErrVaultEpochMismatch", user.Email, name, epoch, err)
					}
				}
				if count := countTeamRows(t, store, &userEventRow{}, "user_id = ?", user.ID); count != 0 {
					t.Fatalf("%s events = %d", user.Email, count)
				}
				if count := countTeamRows(t, store, &userReplayRow{}, "user_id = ? AND state <> ?", user.ID, TeamReplayDeleted); count != 0 {
					t.Fatalf("%s live recordings = %d", user.Email, count)
				}
			}
		})
	}
}

// 이 칸이 없던 user_replays(이 기능의 첫 개발 빌드가 만든 표)에서 올라와도 서버가 뜨고, 그때의 녹화는 초기화 전 녹화처럼
// 보여 앱이 다시 올리면 되살아난다.
func TestPersonalReplayVaultEpochColumnIsAddedOnUpgrade(t *testing.T) {
	store := openSQLiteTestStore(t)
	ctx := context.Background()
	user := createTeamTestUser(t, store, "personal-epoch-upgrade@example.com", true)
	recordingID := startPersonalTestReplay(t, store, user)
	putPersonalTestSegment(t, store, user, recordingID, 0, 10)
	if err := store.db.Exec(`ALTER TABLE user_replays DROP COLUMN vault_epoch`).Error; err != nil {
		t.Fatalf("drop vault_epoch: %v", err)
	}
	if store.db.Migrator().HasColumn(&userReplayRow{}, "vault_epoch") {
		t.Fatalf("legacy table still has vault_epoch")
	}

	if err := store.migrate(); err != nil {
		t.Fatalf("migrate: %v", err)
	}
	var row userReplayRow
	if err := store.db.Where("user_id = ? AND recording_id = ?", user.ID, recordingID).Take(&row).Error; err != nil || row.VaultEpoch != 0 {
		t.Fatalf("upgraded row = %#v, %v", row, err)
	}
	if listed, err := store.ListPersonalReplays(ctx, user.ID, TeamReplayQuery{RecordingIDs: []string{recordingID}}); err != nil || len(listed) != 0 {
		t.Fatalf("pre-upgrade recording by id = %#v, %v", listed, err)
	}
	holdPersonalReplaySweep(store)
	if _, err := store.StartPersonalReplay(ctx, user.ID, user.VaultEpoch, recordingID, "again"); err != nil {
		t.Fatalf("re-upload a pre-upgrade recording: %v", err)
	}
	if count := countTeamRows(t, store, &userReplaySegmentRow{}, "user_id = ? AND recording_id = ?", user.ID, recordingID); count != 0 {
		t.Fatalf("leftover segments after re-upload = %d", count)
	}
	putPersonalTestSegment(t, store, user, recordingID, 0, 12)
	if count, total := requirePersonalReplayTotals(t, store, user.ID); count != 1 || total != 12 {
		t.Fatalf("totals after re-upload = %d / %d", count, total)
	}
}

// 탈퇴하면 기록은 그 트랜잭션에서 지워지고, 녹화는 "지워짐"이 된 뒤 정리가 구간과 행까지 지운다.
func TestPersonalHistoryAccountDeletionCleansUp(t *testing.T) {
	for _, testCase := range storeTestCases() {
		t.Run(testCase.name, func(t *testing.T) {
			store := testCase.open(t)
			ctx := context.Background()
			user := createTeamTestUser(t, store, "personal-delete@example.com", true)
			keeper := createTeamTestUser(t, store, "personal-keeper@example.com", true)

			if _, err := store.AppendPersonalEvents(ctx, user.ID, user.VaultEpoch, []TeamEventInput{appTeamEvent("e1", time.Now()), appTeamEvent("e2", time.Now())}); err != nil {
				t.Fatalf("append: %v", err)
			}
			ended := startPersonalTestReplay(t, store, user)
			putPersonalTestSegment(t, store, user, ended, 0, 30)
			putPersonalTestSegment(t, store, user, ended, 1, 30)
			if err := store.PutPersonalReplayExtra(ctx, user.ID, user.VaultEpoch, ended, "snapshot", 0, []byte("screen")); err != nil {
				t.Fatalf("put extra: %v", err)
			}
			completePersonalTestReplay(t, store, user, ended, 1)
			live := startPersonalTestReplay(t, store, user)
			putPersonalTestSegment(t, store, user, live, 0, 10)
			if _, err := store.AppendPersonalEvents(ctx, keeper.ID, keeper.VaultEpoch, []TeamEventInput{appTeamEvent("keep", time.Now())}); err != nil {
				t.Fatalf("keeper append: %v", err)
			}
			keeperRecording := startPersonalTestReplay(t, store, keeper)
			putPersonalTestSegment(t, store, keeper, keeperRecording, 0, 12)

			if err := store.DeleteUserData(ctx, user.ID); err != nil {
				t.Fatalf("DeleteUserData() error = %v", err)
			}
			if count := countTeamRows(t, store, &userEventRow{}, "user_id = ?", user.ID); count != 0 {
				t.Fatalf("events after deletion = %d rows", count)
			}
			// 큰 구간은 탈퇴 트랜잭션이 아니라 정리가 지운다 — 그 사이 녹화는 "지워짐"이고 메타는 비었다.
			if count := countTeamRows(t, store, &userReplayRow{}, "user_id = ? AND (state <> ? OR start_meta <> ? OR end_meta IS NOT NULL)", user.ID, TeamReplayDeleted, ""); count != 0 {
				t.Fatalf("replays not marked deleted after deletion = %d rows", count)
			}
			// 끝까지 지운다 — 구간·덧붙임 다음 녹화 행(계정이 없으니 남길 까닭이 없다).
			store.sweepPersonalReplaysNow()
			store.sweepPersonalReplaysNow()
			for _, model := range []any{&userReplayRow{}, &userReplaySegmentRow{}, &userReplayExtraRow{}, &userEventRow{}} {
				if count := countTeamRows(t, store, model, "user_id = ?", user.ID); count != 0 {
					t.Fatalf("%T rows of a deleted account = %d", model, count)
				}
			}
			// 남은 계정은 그대로다.
			if count := countTeamRows(t, store, &userEventRow{}, "user_id = ?", keeper.ID); count != 1 {
				t.Fatalf("keeper events = %d", count)
			}
			requirePersonalReplayState(t, store, keeper.ID, keeperRecording, TeamReplayLive)
			if count := countTeamRows(t, store, &userReplaySegmentRow{}, "user_id = ?", keeper.ID); count != 1 {
				t.Fatalf("keeper segments = %d", count)
			}
			requirePersonalReplayTotals(t, store, keeper.ID)
			// 지워진 계정으로는 더 쓸 수 없다(요청이 탈퇴와 겹친 경우).
			if _, err := store.AppendPersonalEvents(ctx, user.ID, user.VaultEpoch, []TeamEventInput{appTeamEvent("ghost", time.Now())}); !errors.Is(err, ErrPersonalHistoryUserNotFound) {
				t.Fatalf("append after deletion = %v, want ErrPersonalHistoryUserNotFound", err)
			}
			if _, err := store.StartPersonalReplay(ctx, user.ID, user.VaultEpoch, uuid.NewString(), "s"); !errors.Is(err, ErrPersonalHistoryUserNotFound) {
				t.Fatalf("start after deletion = %v, want ErrPersonalHistoryUserNotFound", err)
			}
		})
	}
}

func TestPersonalReplaySweepCutsStaleRecordingsAndPurgesDeletedOnes(t *testing.T) {
	for _, testCase := range storeTestCases() {
		t.Run(testCase.name, func(t *testing.T) {
			store := testCase.open(t)
			ctx := context.Background()
			store.SetPersonalHistoryLimits(PersonalHistoryLimits{ReplayMaxCount: 1})
			user := createTeamTestUser(t, store, "personal-sweep@example.com", true)

			// 앱이 죽어 끝을 알리지 못한 녹화: 하루 동안 새 구간이 없으면 "끊김" — 지우지 않는다.
			stale := startPersonalTestReplay(t, store, user)
			putPersonalTestSegment(t, store, user, stale, 0, 10)
			if err := store.PutPersonalReplayExtra(ctx, user.ID, user.VaultEpoch, stale, "commands", 0, []byte("c")); err != nil {
				t.Fatalf("put extra: %v", err)
			}
			if err := store.db.Model(&userReplayRow{}).Where("recording_id = ?", stale).
				UpdateColumn("last_activity_at", time.Now().UTC().Add(-25*time.Hour)).Error; err != nil {
				t.Fatalf("age the recording: %v", err)
			}
			store.sweepPersonalReplaysNow()
			requirePersonalReplayState(t, store, user.ID, stale, TeamReplayCut)
			if _, err := store.GetPersonalReplay(ctx, user.ID, stale); err != nil {
				t.Fatalf("cut recording is still readable: %v", err)
			}
			// 그 앱이 돌아와 이어 보내면 다시 진행 중이다.
			putPersonalTestSegment(t, store, user, stale, 1, 10)
			requirePersonalReplayState(t, store, user.ID, stale, TeamReplayLive)
			if err := store.CompletePersonalReplay(ctx, user.ID, user.VaultEpoch, stale, TeamReplayCompleteInput{EndMeta: "e", LastSegment: 1, Cut: true}); err != nil {
				t.Fatalf("complete as cut: %v", err)
			}
			requirePersonalReplayState(t, store, user.ID, stale, TeamReplayCut)

			// 다음 녹화가 자리를 차지하면 끊긴 녹화가 지워지고, 그 구간 행은 정리가 지운다.
			startPersonalTestReplay(t, store, user)
			requirePersonalReplayState(t, store, user.ID, stale, TeamReplayDeleted)
			if count := countTeamRows(t, store, &userReplaySegmentRow{}, "recording_id = ?", stale); count != 0 {
				t.Fatalf("segments of a rotated recording = %d rows", count)
			}
			if count := countTeamRows(t, store, &userReplayExtraRow{}, "recording_id = ?", stale); count != 0 {
				t.Fatalf("extras of a rotated recording = %d rows", count)
			}
			var tombstone userReplayRow
			if err := store.db.Where("recording_id = ?", stale).Take(&tombstone).Error; err != nil || !tombstone.Purged || tombstone.StartMeta != "" || tombstone.EndMeta != nil {
				t.Fatalf("tombstone = %#v, %v", tombstone, err)
			}
			// 계정이 남아 있으니 정리가 "지워짐" 행을 지우지 않는다(지워졌다는 까닭을 말하려고 남긴다).
			store.sweepPersonalReplaysNow()
			if count := countTeamRows(t, store, &userReplayRow{}, "recording_id = ?", stale); count != 1 {
				t.Fatalf("tombstone of a live account dropped: %d rows", count)
			}
			requirePersonalReplayTotals(t, store, user.ID)
		})
	}
}

func TestPersonalReplayTombstonesStayBounded(t *testing.T) {
	store := openSQLiteTestStore(t)
	ctx := context.Background()
	store.SetPersonalHistoryLimits(PersonalHistoryLimits{ReplayMaxCount: 1})
	user := createTeamTestUser(t, store, "personal-tomb@example.com", true)
	for index := 0; index < personalReplayTombstonesPerSlot+5; index++ {
		recordingID := startPersonalTestReplay(t, store, user)
		if err := store.CompletePersonalReplay(ctx, user.ID, user.VaultEpoch, recordingID, TeamReplayCompleteInput{EndMeta: "e", LastSegment: -1}); err != nil {
			t.Fatalf("complete: %v", err)
		}
	}
	store.sweepPersonalReplaysNow()
	startPersonalTestReplay(t, store, user)
	if count := countTeamRows(t, store, &userReplayRow{}, "user_id = ? AND state = ?", user.ID, TeamReplayDeleted); count > personalReplayTombstonesPerSlot+1 {
		t.Fatalf("tombstones = %d, want at most %d", count, personalReplayTombstonesPerSlot+1)
	}
}

// 같은 계정에 동시에 기록·녹화를 써도 순번이 겹치지 않고 계정 합계가 실제 행과 맞는다. 팀 기록·녹화는 건드리지
// 않는다. SQLite 는 연결 하나로 직렬화하므로 실제 경쟁은 MySQL·Postgres 실행(SYNC_API_MYSQL_DSN 등)에서 드러난다.
func TestPersonalHistoryConcurrentWritesKeepSequencesAndTotals(t *testing.T) {
	for _, testCase := range storeTestCases() {
		t.Run(testCase.name, func(t *testing.T) {
			store := testCase.open(t)
			ctx := context.Background()
			store.SetPersonalHistoryLimits(PersonalHistoryLimits{ReplayMaxCount: 6, ReplayMaxBytes: 4000, ReplayMaxBytesPerRecording: 1500})
			user := createTeamTestUser(t, store, "personal-race@example.com", true)
			teamID := createTestTeam(t, store, user, "Acme")

			errs := make(chan error, 256)
			var workers sync.WaitGroup
			start := make(chan struct{})
			run := func(work func() error) {
				workers.Add(1)
				go func() {
					defer workers.Done()
					<-start
					if err := work(); err != nil {
						errs <- err
					}
				}()
			}
			for writer := 0; writer < 8; writer++ {
				writer := writer
				run(func() error {
					for batch := 0; batch < 5; batch++ {
						events := []TeamEventInput{
							appTeamEvent(fmt.Sprintf("w%d-b%d-a", writer, batch), time.Now()),
							appTeamEvent(fmt.Sprintf("w%d-b%d-b", writer, batch), time.Now()),
						}
						if _, err := store.AppendPersonalEvents(ctx, user.ID, user.VaultEpoch, events); err != nil {
							return err
						}
					}
					return nil
				})
				run(func() error {
					recordingID := uuid.NewString()
					if _, err := store.StartPersonalReplay(ctx, user.ID, user.VaultEpoch, recordingID, "s"); err != nil {
						if errors.Is(err, ErrPersonalReplayQuotaBusy) {
							return nil
						}
						return err
					}
					last := int64(-1)
					for index := int64(0); index < 4; index++ {
						err := store.PutPersonalReplaySegment(ctx, user.ID, user.VaultEpoch, recordingID, index, "i", bytes.Repeat([]byte{'x'}, 199))
						if errors.Is(err, ErrPersonalReplayQuotaBusy) || errors.Is(err, ErrPersonalReplayDeleted) {
							return nil
						}
						if err != nil {
							return err
						}
						last = index
					}
					err := store.CompletePersonalReplay(ctx, user.ID, user.VaultEpoch, recordingID, TeamReplayCompleteInput{EndMeta: "e", LastSegment: last})
					if errors.Is(err, ErrPersonalReplayDeleted) {
						return nil
					}
					return err
				})
			}
			// 같은 사람의 팀 기록도 함께 — 서로의 순번·합계를 건드리지 않는다.
			run(func() error {
				_, err := store.AppendTeamEvents(ctx, teamID, user.ID, []TeamEventInput{appTeamEvent("team-side", time.Now())})
				return err
			})
			close(start)
			workers.Wait()
			close(errs)
			for err := range errs {
				t.Fatalf("concurrent personal history write failed: %v", err)
			}

			events, err := store.ListPersonalEvents(ctx, user.ID, TeamEventQuery{Limit: 200})
			if err != nil {
				t.Fatalf("ListPersonalEvents() error = %v", err)
			}
			// 앱 기록 80. 최신부터 오므로 80 부터 1 까지 빈틈없이 내려가야 한다.
			if len(events) != 80 {
				t.Fatalf("events = %d, want 80", len(events))
			}
			for index, event := range events {
				if event.Seq != int64(len(events)-index) {
					t.Fatalf("event %d has seq %d — sequence has a gap or a duplicate", index, event.Seq)
				}
			}
			if counters := readHistoryCounters(t, store, user.ID); counters.HistoryEventSeq != 80 {
				t.Fatalf("history_event_seq = %d, want 80", counters.HistoryEventSeq)
			}
			requirePersonalReplayTotals(t, store, user.ID)
			// 팀 쪽에는 팀 기록 한 줄만 있고, 팀 순번은 개인 순번과 따로 1 이다.
			teamEvents, err := store.ListTeamEvents(ctx, teamID, user.ID, TeamEventQuery{Limit: 10})
			if err != nil || len(teamEvents) != 1 || teamEvents[0].EventID != "team-side" || teamEvents[0].Seq != 1 {
				t.Fatalf("team events = %#v, %v", teamEvents, err)
			}
		})
	}
}
