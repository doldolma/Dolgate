package http

import (
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/gin-gonic/gin"

	"dolssh/services/sync-api/internal/auth"
	storepkg "dolssh/services/sync-api/internal/store"
)

// 개인 기록·녹화 API(/me/history). 팀 기록·녹화(team_history.go)와 같은 길·본문·한도·묶음 형식·상태 코드를 쓰고,
// 주인이 팀이 아니라 로그인한 계정이다. 앱은 팀과 개인을 한 코드로 다루므로 오류의 code 문자열도 팀 것
// (team_replay_* · team_request_too_large)을 그대로 쓴다. 멤버·역할·녹화한 사람 검사는 없다 — 자기 것만 보인다.
//
// 앱이 올리는 것은 개인 DEK 로 잠근 암호문이라 쓰기마다 볼트 세대 헤더를 받아 펜스를 건다(개인 push 와 같은 규칙):
// 헤더가 없거나 잘못됐거나 지금 세대와 다르거나, E2EE(v2) 볼트 행이 없으면(초기화 뒤 새 동기화 암호를 설정하기 전)
// 409 vault_dek_mismatch 다. 읽기는 헤더가 필요 없다.
//
// 볼트 초기화 전의 녹화는 없는 것이다 — 목록(ids 로 물어도)에서 빠지고 읽기·올리기·끝내기는 404 team_replay_not_found 다.
// 앱은 초기화 뒤 로컬 녹화를 같은 녹화 ID 로 새 키로 다시 올리는데, 시작(POST /replays)이 그 녹화를 새로 되살린다.
// 지금 세대에서 한도로 지운 녹화는 그대로 410 team_replay_deleted 다.
// 기록과 녹화는 감시를 깨우지 않는다 — 앱은 화면을 열 때 읽는다.

func registerPersonalHistoryRoutes(router *gin.Engine, dataStore storepkg.Store, authService *auth.Service, requireExistingUser gin.HandlerFunc) {
	noStore := func(ctx *gin.Context) {
		ctx.Header("Cache-Control", "no-store")
		ctx.Next()
	}

	history := router.Group("/me/history")
	history.Use(authMiddleware(authService), requireExistingUser, noStore)

	// 앱 활동 기록 올리기. 덧붙이기만 한다 — 고치거나 지우는 길은 없다.
	history.POST("/events", func(ctx *gin.Context) {
		epoch, ok := requireVaultEpochHeader(ctx)
		if !ok {
			return
		}
		ctx.Request.Body = http.MaxBytesReader(ctx.Writer, ctx.Request.Body, teamEventBodyMaxBytes)
		var request struct {
			Events []struct {
				ID        string `json:"id"`
				CreatedAt string `json:"createdAt"`
				Payload   string `json:"payload"`
			} `json:"events"`
		}
		if err := ctx.ShouldBindJSON(&request); err != nil {
			respondTeamBodyError(ctx, err)
			return
		}
		if len(request.Events) == 0 || len(request.Events) > teamEventBatchMax {
			ctx.JSON(http.StatusBadRequest, gin.H{"error": "잘못된 요청입니다."})
			return
		}
		inputs := make([]storepkg.TeamEventInput, 0, len(request.Events))
		for _, event := range request.Events {
			createdAt, err := time.Parse(time.RFC3339Nano, event.CreatedAt)
			if err != nil || !validTeamID(event.ID) || !validOpaque(event.Payload, teamEventPayloadMaxBytes) {
				ctx.JSON(http.StatusBadRequest, gin.H{"error": "잘못된 요청입니다."})
				return
			}
			inputs = append(inputs, storepkg.TeamEventInput{EventID: event.ID, CreatedAt: createdAt, Payload: event.Payload})
		}
		accepted, err := dataStore.AppendPersonalEvents(ctx.Request.Context(), ctx.GetString("userId"), epoch, inputs)
		if err != nil {
			respondPersonalHistoryError(ctx, err)
			return
		}
		ctx.JSON(http.StatusOK, gin.H{"accepted": accepted})
	})

	// 기록 읽기. after 를 주면 그 뒤를 오래된 것부터(열려 있는 화면이 새 줄만 받는다), 아니면 before 앞을 최신부터 준다.
	history.GET("/events", func(ctx *gin.Context) {
		before, okBefore := parseTeamHistoryNumber(ctx.Query("before"))
		after, okAfter := parseTeamHistoryNumber(ctx.Query("after"))
		limit, okLimit := parseTeamHistoryLimit(ctx.Query("limit"), teamEventListDefault, teamEventListMax)
		if !okBefore || !okAfter || !okLimit {
			ctx.JSON(http.StatusBadRequest, gin.H{"error": "잘못된 요청입니다."})
			return
		}
		events, err := dataStore.ListPersonalEvents(ctx.Request.Context(), ctx.GetString("userId"), storepkg.TeamEventQuery{
			Before: before,
			After:  after,
			Limit:  limit,
		})
		if err != nil {
			respondPersonalHistoryError(ctx, err)
			return
		}
		items := make([]gin.H, 0, len(events))
		for _, event := range events {
			items = append(items, teamEventJSON(event))
		}
		ctx.JSON(http.StatusOK, gin.H{"events": items})
	})

	// 녹화 시작. 같은 녹화를 다시 시작하면(응답을 못 받았거나 앱을 다시 켰다) 지금 상태를 그대로 준다.
	history.POST("/replays", func(ctx *gin.Context) {
		epoch, ok := requireVaultEpochHeader(ctx)
		if !ok {
			return
		}
		ctx.Request.Body = http.MaxBytesReader(ctx.Writer, ctx.Request.Body, teamReplayJSONBodyMaxBytes)
		var request struct {
			RecordingID string `json:"recordingId"`
			StartMeta   string `json:"startMeta"`
		}
		if err := ctx.ShouldBindJSON(&request); err != nil {
			respondTeamBodyError(ctx, err)
			return
		}
		if !validTeamID(request.RecordingID) || !validOpaque(request.StartMeta, teamReplayMetaMaxBytes) {
			ctx.JSON(http.StatusBadRequest, gin.H{"error": "잘못된 요청입니다."})
			return
		}
		replay, err := dataStore.StartPersonalReplay(ctx.Request.Context(), ctx.GetString("userId"), epoch, request.RecordingID, request.StartMeta)
		if err != nil {
			respondPersonalHistoryError(ctx, err)
			return
		}
		ctx.JSON(http.StatusOK, teamReplayJSON(replay))
	})

	// 녹화 목록. ids 를 주면 그 녹화들의 상태만(지워진 것까지) 준다 — 기록 화면이 보이는 줄의 녹화가 서버에
	// 있는지, 없으면 왜 없는지를 묻는다.
	history.GET("/replays", func(ctx *gin.Context) {
		query := storepkg.TeamReplayQuery{}
		if raw := strings.TrimSpace(ctx.Query("ids")); raw != "" {
			for _, id := range strings.Split(raw, ",") {
				id = strings.TrimSpace(id)
				if !validTeamID(id) {
					ctx.JSON(http.StatusBadRequest, gin.H{"error": "잘못된 요청입니다."})
					return
				}
				query.RecordingIDs = append(query.RecordingIDs, id)
			}
			if len(query.RecordingIDs) > teamReplayIDsMax {
				ctx.JSON(http.StatusBadRequest, gin.H{"error": "잘못된 요청입니다."})
				return
			}
		} else {
			before := strings.TrimSpace(ctx.Query("before"))
			limit, ok := parseTeamHistoryLimit(ctx.Query("limit"), teamReplayListDefault, teamReplayListMax)
			if !ok || (before != "" && !validTeamID(before)) {
				ctx.JSON(http.StatusBadRequest, gin.H{"error": "잘못된 요청입니다."})
				return
			}
			query.Before = before
			query.Limit = limit
		}
		replays, err := dataStore.ListPersonalReplays(ctx.Request.Context(), ctx.GetString("userId"), query)
		if err != nil {
			respondPersonalHistoryError(ctx, err)
			return
		}
		items := make([]gin.H, 0, len(replays))
		for _, replay := range replays {
			items = append(items, teamReplayJSON(replay))
		}
		ctx.JSON(http.StatusOK, gin.H{"replays": items})
	})

	replay := history.Group("/replays/:recordingId")
	replay.Use(func(ctx *gin.Context) {
		if !validTeamID(ctx.Param("recordingId")) {
			ctx.JSON(http.StatusBadRequest, gin.H{"error": "잘못된 요청입니다."})
			ctx.Abort()
			return
		}
		ctx.Next()
	})

	// 재생 창이 녹화를 열 때 받는 것 — 메타와 구간·덧붙임의 목록(내용 없이).
	replay.GET("", func(ctx *gin.Context) {
		detail, err := dataStore.GetPersonalReplay(ctx.Request.Context(), ctx.GetString("userId"), ctx.Param("recordingId"))
		if err != nil {
			respondPersonalHistoryError(ctx, err)
			return
		}
		body := teamReplayJSON(detail.TeamReplay)
		body["startMeta"] = detail.StartMeta
		if detail.EndMeta != "" {
			body["endMeta"] = detail.EndMeta
		}
		segments := make([]gin.H, 0, len(detail.Segments))
		for _, segment := range detail.Segments {
			segments = append(segments, gin.H{"index": segment.Index, "info": segment.Info, "size": segment.Size})
		}
		extras := make([]gin.H, 0, len(detail.Extras))
		for _, extra := range detail.Extras {
			extras = append(extras, gin.H{"kind": extra.Kind, "index": extra.Index, "size": extra.Size})
		}
		body["segments"] = segments
		body["extras"] = extras
		ctx.JSON(http.StatusOK, body)
	})

	// 구간 올리기 — 본문은 잠근 구간 바이트, 구간 정보는 헤더에. 같은 번호를 다시 올리면 덮어쓴다(이어 보내기).
	replay.PUT("/segments/:index", func(ctx *gin.Context) {
		epoch, ok := requireVaultEpochHeader(ctx)
		if !ok {
			return
		}
		index, ok := parseTeamReplayIndex(ctx.Param("index"))
		info := strings.TrimSpace(ctx.GetHeader(teamReplaySegmentInfoHeader))
		if !ok || !validOpaque(info, teamReplaySegmentInfoMaxBytes) {
			ctx.JSON(http.StatusBadRequest, gin.H{"error": "잘못된 요청입니다."})
			return
		}
		body, ok := readTeamReplayBody(ctx, teamReplaySegmentMaxBytes)
		if !ok {
			return
		}
		if err := dataStore.PutPersonalReplaySegment(ctx.Request.Context(), ctx.GetString("userId"), epoch, ctx.Param("recordingId"), index, info, body); err != nil {
			respondPersonalHistoryError(ctx, err)
			return
		}
		ctx.Status(http.StatusNoContent)
	})

	replay.GET("/segments", func(ctx *gin.Context) {
		from, okFrom := parseTeamHistoryNumber(ctx.Query("from"))
		limit, okLimit := parseTeamHistoryLimit(ctx.Query("limit"), teamReplayReadMaxItems, teamReplayReadMaxItems)
		if !okFrom || !okLimit {
			ctx.JSON(http.StatusBadRequest, gin.H{"error": "잘못된 요청입니다."})
			return
		}
		blobs, err := dataStore.ReadPersonalReplaySegments(ctx.Request.Context(), ctx.GetString("userId"), ctx.Param("recordingId"), from, limit, teamReplayReadMaxBytes)
		if err != nil {
			respondPersonalHistoryError(ctx, err)
			return
		}
		writeTeamReplayFrames(ctx, blobs)
	})

	// 덧붙임 올리기 — 구간별 명령 목록이나 스냅샷. 번호는 그 구간 번호다. 끝난 녹화에도 받는다(훑기가 구간을
	// 뒤따라오므로).
	replay.PUT("/extras/:kind/:index", func(ctx *gin.Context) {
		epoch, ok := requireVaultEpochHeader(ctx)
		if !ok {
			return
		}
		kind := ctx.Param("kind")
		index, ok := parseTeamReplayIndex(ctx.Param("index"))
		if !ok || !teamReplayExtraKinds[kind] {
			ctx.JSON(http.StatusBadRequest, gin.H{"error": "잘못된 요청입니다."})
			return
		}
		body, ok := readTeamReplayBody(ctx, teamReplayExtraMaxBytes)
		if !ok {
			return
		}
		if err := dataStore.PutPersonalReplayExtra(ctx.Request.Context(), ctx.GetString("userId"), epoch, ctx.Param("recordingId"), kind, index, body); err != nil {
			respondPersonalHistoryError(ctx, err)
			return
		}
		ctx.Status(http.StatusNoContent)
	})

	replay.GET("/extras/:kind", func(ctx *gin.Context) {
		kind := ctx.Param("kind")
		from, okFrom := parseTeamHistoryNumber(ctx.Query("from"))
		limit, okLimit := parseTeamHistoryLimit(ctx.Query("limit"), teamReplayReadMaxItems, teamReplayReadMaxItems)
		if !teamReplayExtraKinds[kind] || !okFrom || !okLimit {
			ctx.JSON(http.StatusBadRequest, gin.H{"error": "잘못된 요청입니다."})
			return
		}
		blobs, err := dataStore.ReadPersonalReplayExtras(ctx.Request.Context(), ctx.GetString("userId"), ctx.Param("recordingId"), kind, from, limit, teamReplayReadMaxBytes)
		if err != nil {
			respondPersonalHistoryError(ctx, err)
			return
		}
		writeTeamReplayFrames(ctx, blobs)
	})

	// 녹화 끝. lastSegment 까지 빠짐없이 와 있어야 받는다. cut 은 앱이 비정상 종료를 알리는 것이다.
	replay.POST("/complete", func(ctx *gin.Context) {
		epoch, ok := requireVaultEpochHeader(ctx)
		if !ok {
			return
		}
		ctx.Request.Body = http.MaxBytesReader(ctx.Writer, ctx.Request.Body, teamReplayJSONBodyMaxBytes)
		var request struct {
			EndMeta     string `json:"endMeta"`
			LastSegment *int64 `json:"lastSegment"`
			Cut         bool   `json:"cut"`
		}
		if err := ctx.ShouldBindJSON(&request); err != nil {
			respondTeamBodyError(ctx, err)
			return
		}
		if !validOpaque(request.EndMeta, teamReplayMetaMaxBytes) || request.LastSegment == nil ||
			*request.LastSegment < -1 || *request.LastSegment >= teamReplaySegmentIndexMax {
			ctx.JSON(http.StatusBadRequest, gin.H{"error": "잘못된 요청입니다."})
			return
		}
		if err := dataStore.CompletePersonalReplay(ctx.Request.Context(), ctx.GetString("userId"), epoch, ctx.Param("recordingId"), storepkg.TeamReplayCompleteInput{
			EndMeta:     request.EndMeta,
			LastSegment: *request.LastSegment,
			Cut:         request.Cut,
		}); err != nil {
			respondPersonalHistoryError(ctx, err)
			return
		}
		ctx.Status(http.StatusNoContent)
	})
}

// respondPersonalHistoryError 는 개인 기록·녹화 저장소 오류를 상태 코드로 바꾼다. 같은 상황이면 상태와 code 가
// respondTeamError 와 같아야 한다 — 앱이 팀과 개인의 오류를 한 곳에서 다룬다. 문장만 팀 이야기를 뺐다.
func respondPersonalHistoryError(ctx *gin.Context, err error) {
	switch {
	case errors.Is(err, storepkg.ErrPersonalHistoryUserNotFound):
		// 요청 사이에 탈퇴했다 — requireExistingUser 와 같은 답이다.
		ctx.JSON(http.StatusUnauthorized, gin.H{"error": "로그인이 필요합니다."})
	case errors.Is(err, storepkg.ErrVaultEpochMismatch):
		ctx.JSON(http.StatusConflict, gin.H{"error": "동기화 암호가 초기화되었습니다. 새 동기화 암호로 잠금을 해제해 주세요.", "code": vaultDekMismatchCode})
	case errors.Is(err, storepkg.ErrPersonalReplayNotFound):
		ctx.JSON(http.StatusNotFound, gin.H{"error": "녹화를 찾을 수 없습니다.", "code": "team_replay_not_found"})
	case errors.Is(err, storepkg.ErrPersonalReplayDeleted):
		ctx.JSON(http.StatusGone, gin.H{"error": "녹화 한도로 지워진 녹화입니다.", "code": "team_replay_deleted"})
	case errors.Is(err, storepkg.ErrPersonalReplayClosed):
		ctx.JSON(http.StatusConflict, gin.H{"error": "이미 끝난 녹화입니다.", "code": "team_replay_closed"})
	case errors.Is(err, storepkg.ErrPersonalReplayTooLarge):
		ctx.JSON(http.StatusRequestEntityTooLarge, gin.H{"error": "녹화가 한 개 최대를 넘었습니다. 앞부분까지만 서버에 남습니다.", "code": "team_replay_too_large"})
	case errors.Is(err, storepkg.ErrPersonalReplayQuotaBusy):
		// 진행 중인 녹화가 끝나면 지울 녹화가 생긴다 — 앱은 그 구간을 들고 있다가 다시 보낸다.
		ctx.Header("Retry-After", "60")
		ctx.JSON(http.StatusConflict, gin.H{"error": "녹화 공간이 진행 중인 녹화로 차 있습니다.", "code": "team_replay_quota_busy"})
	case errors.Is(err, storepkg.ErrPersonalReplayIncomplete):
		ctx.JSON(http.StatusConflict, gin.H{"error": "빠진 구간이 있습니다.", "code": "team_replay_incomplete"})
	default:
		logAndJSONError(ctx, http.StatusInternalServerError, "서버 오류가 발생했습니다.", err)
	}
}
