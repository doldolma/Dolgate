package http

import (
	"crypto/sha256"
	"encoding/hex"
	"net/http"
	"strconv"
	"time"

	"github.com/gin-gonic/gin"

	storepkg "dolssh/services/sync-api/internal/store"
)

// syncWatchAnswer 는 팀까지 함께 기다리는 감시(?teams=)의 "바뀌었다" 답이다. 리비전만 싣는다 — 앱은 자기 것과 견줘
// 다른 볼트만 받는다(개인 GET /sync?since=, 팀 칸 GET /teams/:id/sync?since=, 내 칸 GET /teams/:id/me, 팀 목록
// GET /teams). 지금 그 사람이 든 팀만 teams 에 있다 — 빠진 팀은 없고, 팀 목록 리비전도 함께 오른다.
type syncWatchAnswer struct {
	Revision      int64                    `json:"revision"`
	TeamsRevision int64                    `json:"teamsRevision"`
	Teams         map[string]syncWatchTeam `json:"teams"`
	// TeamsState 는 팀 쪽 값(팀 목록 리비전과 팀마다 두 리비전)을 줄인 표다. 앱은 다음 감시에 ?teams= 로 그대로
	// 돌려준다 — 팀이 몇 개든 요청 길이가 같다.
	TeamsState string `json:"teamsState"`
}

type syncWatchTeam struct {
	Revision        int64 `json:"revision"`
	PrivateRevision int64 `json:"privateRevision"`
}

// serveSyncWatch 는 변경 대기(GET /sync/watch, 롱폴링) 하나다.
//
// 출시된 앱은 개인 리비전만 If-None-Match 로 보낸다. 그것이 바뀌는 순간 {revision} 을, 대기 시간(20~30초)이 지나면
// 304 를 받는다 — 이 모양은 그대로다.
//
// 새 앱은 ?teams= 로 지난 답의 teamsState 를 함께 보낸다(처음엔 빈 값). 그러면 개인 리비전이나 팀 쪽 값(팀 목록,
// 팀마다 팀 칸·내 칸) 가운데 하나라도 앱이 아는 것과 다르면 지금 값을 모두 싣고 답한다. 옛 서버는 ?teams= 를 모르고
// 개인만 기다린다 — 옛 서버엔 팀이 없으니 그것으로 맞다.
//
// 데이터는 주지 않는다. 기다리는 동안 DB 연결도 잡지 않는다 — 깨어난 뒤에만 다시 읽는다. 읽은 뒤 대기를 걸기 전에
// 커밋된 쓰기는 그 순간의 알림을 놓치지만, 묶음 확인(SyncWatchHub)이 몇 초 안에 잡는다.
func serveSyncWatch(ctx *gin.Context, dataStore storepkg.Store, syncWatch *SyncWatchHub, syncWatchHold time.Duration) {
	userID := ctx.GetString("userId")
	knownPersonal := ctx.GetHeader("If-None-Match")
	knownTeams, withTeams := ctx.GetQuery("teams")

	gate := ctx.MustGet(syncGateContextKey).(storepkg.SyncGate)
	answer, subscriptions, err := readSyncWatch(ctx, dataStore, userID, gate, withTeams)
	if err != nil {
		logAndJSONError(ctx, http.StatusInternalServerError, "서버 오류가 발생했습니다.", err)
		return
	}
	differs := func(answer syncWatchAnswer) bool {
		if !matchesSyncETag(knownPersonal, syncRevisionETag(answer.Revision)) {
			return true
		}
		return withTeams && answer.TeamsState != knownTeams
	}
	respond := func(answer syncWatchAnswer) {
		if !withTeams {
			respondSyncWatchChanged(ctx, answer.Revision)
			return
		}
		ctx.Header("ETag", syncRevisionETag(answer.Revision))
		ctx.JSON(http.StatusOK, answer)
	}
	if differs(answer) {
		respond(answer)
		return
	}

	deadline := time.NewTimer(jitterSyncWatchHold(syncWatchHold))
	defer deadline.Stop()
	for {
		changed, release := syncWatch.subscribeAll(subscriptions)
		woke := false
		select {
		case <-changed:
			woke = true
		case <-deadline.C:
		case <-syncWatch.done():
		case <-ctx.Request.Context().Done():
		}
		release()
		if !woke {
			ctx.Header("ETag", syncRevisionETag(answer.Revision))
			ctx.Status(http.StatusNotModified)
			return
		}

		gate, err = dataStore.GetSyncGate(ctx.Request.Context(), userID)
		if err != nil {
			logAndJSONError(ctx, http.StatusInternalServerError, "서버 오류가 발생했습니다.", err)
			return
		}
		if !gate.Exists {
			ctx.JSON(http.StatusUnauthorized, gin.H{"error": "로그인이 필요합니다."})
			return
		}
		answer, subscriptions, err = readSyncWatch(ctx, dataStore, userID, gate, withTeams)
		if err != nil {
			logAndJSONError(ctx, http.StatusInternalServerError, "서버 오류가 발생했습니다.", err)
			return
		}
		if differs(answer) {
			respond(answer)
			return
		}
		// 이 기기는 이미 그 값들이다(다른 기기 몫의 신호). 남은 시간 동안 지금 값으로 다시 기다린다.
	}
}

// readSyncWatch 는 지금 값과, 기다릴 묶음을 준다. 팀까지 보지 않는 감시도 사용자 묶음은 팀 목록 리비전을 포함한
// 값(SyncGate.WatchValue)으로 기다린다 — 묶음 확인이 그 값을 견주므로, 기준이 다르면 쉬지 않고 깨어난다.
func readSyncWatch(
	ctx *gin.Context,
	dataStore storepkg.Store,
	userID string,
	gate storepkg.SyncGate,
	withTeams bool,
) (syncWatchAnswer, []syncWatchSubscription, error) {
	answer := syncWatchAnswer{Revision: gate.Revision, TeamsRevision: gate.TeamsRevision}
	subscriptions := []syncWatchSubscription{{key: syncWatchKey{userID: userID}, since: gate.WatchValue()}}
	if !withTeams {
		return answer, subscriptions, nil
	}
	states, err := dataStore.ListTeamWatchStates(ctx.Request.Context(), userID)
	if err != nil {
		return answer, nil, err
	}
	answer.Teams = make(map[string]syncWatchTeam, len(states))
	for _, state := range states {
		answer.Teams[state.TeamID] = syncWatchTeam{Revision: state.Revision, PrivateRevision: state.PrivateRevision}
		subscriptions = append(subscriptions, syncWatchSubscription{
			key:   syncWatchKey{teamID: state.TeamID, userID: userID},
			since: storepkg.TeamGate{Revision: state.Revision, PrivateRevision: state.PrivateRevision}.WatchValue(),
		})
	}
	answer.TeamsState = syncWatchTeamsState(gate.TeamsRevision, states)
	return answer, subscriptions, nil
}

// syncWatchTeamsState 는 팀 쪽 값을 짧은 표로 줄인다. states 는 팀 ID 순이어야 한다(ListTeamWatchStates). 값 하나만
// 달라도 표가 달라진다.
func syncWatchTeamsState(teamsRevision int64, states []storepkg.TeamWatchState) string {
	digest := sha256.New()
	digest.Write([]byte(strconv.FormatInt(teamsRevision, 10)))
	for _, state := range states {
		digest.Write([]byte("|" + state.TeamID + ":" + strconv.FormatInt(state.Revision, 10) + ":" + strconv.FormatInt(state.PrivateRevision, 10)))
	}
	return hex.EncodeToString(digest.Sum(nil)[:16])
}
