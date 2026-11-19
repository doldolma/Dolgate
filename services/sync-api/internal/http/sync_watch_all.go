package http

import (
	"net/http"
	"time"

	"github.com/gin-gonic/gin"

	storepkg "dolssh/services/sync-api/internal/store"
)

// syncWatchAllMaxTeams 는 합친 감시 한 요청이 함께 기다릴 수 있는 팀 수다. 한 사람이 그보다 많은 팀에 있을 일은
// 드물고, 넘으면 400 이라 앱은 팀마다 감시로 물러선다.
const syncWatchAllMaxTeams = 200

// syncWatchAllRequest 는 앱이 아는 값이다 — 개인 동기화의 마지막 리비전(ETag)과, 팀마다 마지막 감시 값(팀 감시의
// ETag). 모르면 빈 문자열이다(그러면 바로 답한다).
type syncWatchAllRequest struct {
	Personal string            `json:"personal"`
	Teams    map[string]string `json:"teams"`
}

type syncWatchAllPersonal struct {
	ETag     string `json:"etag"`
	Revision int64  `json:"revision"`
}

// syncWatchAllTeam 은 팀 하나의 지금 값이다. 멤버가 아니게 됐거나 팀이 지워졌으면 gone(앱은 그 팀을 지운다 — 팀
// 감시의 404 와 같다), 이 앱 버전이 그 팀 데이터 수준을 못 다루면 outdated(팀 감시의 426 과 같다)다.
type syncWatchAllTeam struct {
	ETag            string `json:"etag,omitempty"`
	Revision        int64  `json:"revision"`
	InfoRevision    int64  `json:"infoRevision"`
	PrivateRevision int64  `json:"privateRevision"`
	Gone            bool   `json:"gone,omitempty"`
	Outdated        bool   `json:"outdated,omitempty"`
}

type syncWatchAllResponse struct {
	Personal syncWatchAllPersonal        `json:"personal"`
	Teams    map[string]syncWatchAllTeam `json:"teams"`
}

// registerSyncWatchAllRoute 는 합친 감시를 단다(POST /sync/watch/all, 롱폴링).
//
// 폰은 개인 감시 하나와 팀마다 감시 하나를 롱폴링으로 붙잡았다. 서버당 연결 한도(iOS 기기 4·시뮬레이터 6,
// 안드로이드 OkHttp 5)를 그것들이 다 차지해, 팀이 4~6개만 돼도 다른 요청(올리기·받기·토큰 갱신)이 수십 초씩 줄을
// 섰다. 그래서 한 요청으로 개인과 내 팀들을 함께 기다린다.
//
// 앱이 아는 값 중 하나라도 지금과 다르면 바로 답한다(그 팀이 빠졌으면 gone). 같으면 그 묶음들을 함께 기다렸다가
// 무언가 바뀌는 순간 지금 값을 모두 싣고 답하고, 대기 시간(20~30초)이 지나면 304 다. 데이터는 주지 않는다 — 앱은
// 바뀐 쪽만 GET /sync·GET /teams/:id/sync·/me 로 받는다. 팀 목록이 바뀌면 개인 리비전이 오르므로(touchPersonal)
// 새로 들어간 팀도 개인 쪽 변화로 알게 된다.
func registerSyncWatchAllRoute(
	syncGroup *gin.RouterGroup,
	dataStore storepkg.Store,
	syncWatch *SyncWatchHub,
	syncWatchHold time.Duration,
) {
	syncGroup.POST("/watch/all", func(ctx *gin.Context) {
		userID := ctx.GetString("userId")
		var request syncWatchAllRequest
		if err := ctx.ShouldBindJSON(&request); err != nil {
			logAndJSONError(ctx, http.StatusBadRequest, "잘못된 요청입니다.", err)
			return
		}
		if len(request.Teams) > syncWatchAllMaxTeams {
			ctx.JSON(http.StatusBadRequest, gin.H{"error": "잘못된 요청입니다."})
			return
		}
		for teamID := range request.Teams {
			if !validTeamID(teamID) {
				ctx.JSON(http.StatusBadRequest, gin.H{"error": "잘못된 요청입니다."})
				return
			}
		}

		snapshot, gates, err := readSyncWatchAll(ctx, dataStore, userID, ctx.GetInt64(syncGateRevisionContextKey), request)
		if err != nil {
			logAndJSONError(ctx, http.StatusInternalServerError, "서버 오류가 발생했습니다.", err)
			return
		}
		if syncWatchAllDiffers(request, snapshot) {
			ctx.JSON(http.StatusOK, snapshot)
			return
		}

		deadline := time.NewTimer(jitterSyncWatchHold(syncWatchHold))
		defer deadline.Stop()
		for {
			subscriptions := []syncWatchSubscription{{key: syncWatchKey{userID: userID}, since: snapshot.Personal.Revision}}
			for teamID, gate := range gates {
				subscriptions = append(subscriptions, syncWatchSubscription{
					key:   syncWatchKey{teamID: teamID, userID: userID},
					since: gate.WatchValue(),
				})
			}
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
				ctx.Status(http.StatusNotModified)
				return
			}

			personal, err := dataStore.GetSyncGate(ctx.Request.Context(), userID)
			if err != nil {
				logAndJSONError(ctx, http.StatusInternalServerError, "서버 오류가 발생했습니다.", err)
				return
			}
			if !personal.Exists {
				ctx.JSON(http.StatusUnauthorized, gin.H{"error": "로그인이 필요합니다."})
				return
			}
			snapshot, gates, err = readSyncWatchAll(ctx, dataStore, userID, personal.Revision, request)
			if err != nil {
				logAndJSONError(ctx, http.StatusInternalServerError, "서버 오류가 발생했습니다.", err)
				return
			}
			if syncWatchAllDiffers(request, snapshot) {
				ctx.JSON(http.StatusOK, snapshot)
				return
			}
			// 이 기기는 이미 그 값들이다(다른 기기 몫의 신호). 남은 시간 동안 다시 기다린다.
		}
	})
}

// readSyncWatchAll 은 지금 값을 읽는다 — 개인 리비전과, 앱이 물은 팀마다의 감시 값. 기다릴 팀(멤버이고 수준이
// 맞는 팀)의 게이트도 돌려준다.
func readSyncWatchAll(
	ctx *gin.Context,
	dataStore storepkg.Store,
	userID string,
	personalRevision int64,
	request syncWatchAllRequest,
) (syncWatchAllResponse, map[string]storepkg.TeamGate, error) {
	snapshot := syncWatchAllResponse{
		Personal: syncWatchAllPersonal{ETag: syncRevisionETag(personalRevision), Revision: personalRevision},
		Teams:    make(map[string]syncWatchAllTeam, len(request.Teams)),
	}
	gates := make(map[string]storepkg.TeamGate, len(request.Teams))
	for teamID := range request.Teams {
		gate, err := dataStore.GetTeamGate(ctx.Request.Context(), teamID, userID)
		if err != nil {
			return snapshot, nil, err
		}
		switch {
		case !gate.Member:
			snapshot.Teams[teamID] = syncWatchAllTeam{Gone: true}
		case clientOutdatedForTeamFloor(ctx, gate.DataFloor):
			snapshot.Teams[teamID] = syncWatchAllTeam{Outdated: true}
		default:
			snapshot.Teams[teamID] = syncWatchAllTeam{
				ETag:            teamWatchETag(gate),
				Revision:        gate.Revision,
				InfoRevision:    gate.InfoRevision,
				PrivateRevision: gate.PrivateRevision,
			}
			gates[teamID] = gate
		}
	}
	return snapshot, gates, nil
}

// syncWatchAllDiffers 는 앱이 아는 값과 지금 값이 하나라도 다른가다. 빠진 팀·수준이 안 맞는 팀은 늘 다르다(앱이
// 알아야 한다).
func syncWatchAllDiffers(request syncWatchAllRequest, snapshot syncWatchAllResponse) bool {
	if !matchesSyncETag(request.Personal, snapshot.Personal.ETag) {
		return true
	}
	for teamID, known := range request.Teams {
		current := snapshot.Teams[teamID]
		if current.Gone || current.Outdated || !matchesSyncETag(known, current.ETag) {
			return true
		}
	}
	return false
}
