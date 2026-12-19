package store

import (
	"context"
	"database/sql"
	"errors"
	"log"
	"time"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

// 개인 기록·녹화. 팀 기록·녹화(team_history_store.go)와 같은 규칙인데 주인이 팀이 아니라 로그인한 계정이다.
// 앱이 올리는 기록과 녹화는 개인 DEK 로 잠근 암호문이라 서버는 크기와 순서만 본다. 쓴 사람은 언제나 그 계정이라
// 행에 적지 않는다 — 읽을 때 그 계정과 지금 이메일을 붙인다(팀 것과 같은 모양으로 돌려준다).
//
// 쓰기는 모두 사용자 행 잠금(lockUserRowTx)을 트랜잭션의 첫 문장으로 잡고, 이어 개인 push 와 같은 펜스
// (validateVaultPushFenceTx)를 건다 — 앱이 실은 볼트 세대가 지금 세대와 같고 E2EE(v2) 볼트 행이 있어야 받는다. 초기화 전
// DEK 를 쥔 기기는 옛 키로 잠근 기록·녹화를 올리지 못하고, 초기화 뒤 새 동기화 암호를 설정하기 전에는 아무도 쓰지 못한다.
// 잠금 앞에 평범한 읽기가 없으니, 잠금 뒤의 평범한 읽기는 잠금을 기다리는 동안 커밋된 것까지 본다(team_history_store.go
// 머리 주석과 같은 까닭). 잠금 순서는 전역 규칙(users → teams → ...)의 맨 앞(users)만 잡는다.
//
// 녹화 행에는 만들 때의 볼트 세대(vault_epoch)를 적는다. 볼트를 초기화하면 세대가 올라 그 전 녹화는 없는 것처럼 보인다 —
// 목록에서 빠지고 읽기·올리기는 ErrPersonalReplayNotFound 다. 앱은 초기화 뒤 로컬 녹화를 새 키로 다시 올리는데 녹화 ID 는
// 그대로라(기록 줄이 그 ID 를 가리킨다), 같은 ID 로 다시 시작하면 남은 구간을 지우고 새 녹화로 되살린다. 지금 세대에서
// 한도로 지운 녹화는 그대로 "지워짐"이다.
//
// 순번과 합계는 사용자 행의 칸이다(history_event_seq·history_replay_count·history_replay_bytes) — 팀 행의
// event_seq·replay_count·replay_bytes 와 같은 역할이다. 기록·녹화 쓰기는 계정이 바뀐 것이 아니므로 updated_at 을
// 움직이지 않는 UpdateColumn 으로 고친다(teams_revision 과 같다).
//
// 한도를 넘으면 끝났거나 끊긴 녹화를 오래된 것부터 "지워짐"으로 돌려 자리를 만들고, 그 구간 행은 정리 작업이 나눠
// 지운다. 상태 이름(live·ended·cut·truncated·deleted)은 팀 녹화와 같은 값이다 — 앱이 팀과 개인을 한 코드로 다룬다.

var (
	// ErrPersonalReplayNotFound 는 그 계정에 그 녹화가 없는 경우다. 다른 계정의 녹화도 이것이다.
	ErrPersonalReplayNotFound = errors.New("personal replay not found")
	// ErrPersonalReplayDeleted 는 한도·볼트 초기화·탈퇴로 녹화가 지워진 경우다.
	ErrPersonalReplayDeleted = errors.New("personal replay deleted")
	// ErrPersonalReplayClosed 는 끝난 녹화에 구간을 더 올리려는 경우다.
	ErrPersonalReplayClosed = errors.New("personal replay closed")
	// ErrPersonalReplayTooLarge 는 녹화 하나가 한 개 최대를 넘게 되는 경우다. 구간이 넘기면 그 녹화는 잘린다 —
	// 앞부분은 남고 뒤는 받지 않는다.
	ErrPersonalReplayTooLarge = errors.New("personal replay too large")
	// ErrPersonalReplayQuotaBusy 는 진행 중인 녹화만으로 계정 한도가 차서 자리를 만들 수 없는 경우다. 앱은 그
	// 구간을 들고 있다가 나중에 다시 보낸다.
	ErrPersonalReplayQuotaBusy = errors.New("personal replay quota busy")
	// ErrPersonalReplayIncomplete 는 빠진 구간이 있는데 끝을 알리는 경우다.
	ErrPersonalReplayIncomplete = errors.New("personal replay incomplete")
	// ErrPersonalHistoryUserNotFound 는 쓰는 사이 계정이 없어진 경우다(탈퇴와 겹친 요청).
	ErrPersonalHistoryUserNotFound = errors.New("personal history user not found")
)

const (
	// personalReplaySweepKey 는 개인 녹화 정리의 간격을 세는 이름이다(shouldSweepExpired). 팀 녹화 정리와 따로 센다.
	personalReplaySweepKey = "user_replays"
	// 아래는 팀 녹화·기록과 같은 규칙이다(그쪽 주석).
	personalReplayStaleAfter        = teamReplayStaleAfter
	personalReplayPurgeRowsPerSweep = teamReplayPurgeRowsPerSweep
	personalReplayTombstonesPerSlot = teamReplayTombstonesPerSlot
	personalEventPruneBatch         = teamEventPruneBatch
	// personalReplayPurgeTargetsPerSweep 는 정리 한 번에 살펴보는 지워진 녹화 수다(팀 정리와 같은 100).
	personalReplayPurgeTargetsPerSweep = 100
	// personalReplayPurgeBatch 는 정리가 사용자 행을 잠근 트랜잭션 하나에서 지우는 구간·덧붙임 행 수다. 잠근 동안 그
	// 계정의 쓰기(동기화 push 포함)가 기다리므로 팀 정리(잠그지 않고 500 줄씩)보다 작게 끊는다.
	personalReplayPurgeBatch = 100
	// personalReplayDeleteChunk 는 구간·덧붙임을 기본 키로 지울 때 IN 목록 하나에 담는 행 수다.
	personalReplayDeleteChunk = 500
)

// PersonalHistoryLimits 는 계정마다의 개인 기록·녹화 한도다(설정 history 구획). 0 이하인 값은 기본값을 쓴다.
type PersonalHistoryLimits struct {
	ReplayMaxCount             int64
	ReplayMaxBytes             int64
	ReplayMaxBytesPerRecording int64
	EventMaxCount              int64
}

var defaultPersonalHistoryLimits = PersonalHistoryLimits{
	ReplayMaxCount:             10000,
	ReplayMaxBytes:             10240 << 20,
	ReplayMaxBytesPerRecording: 200 << 20,
	EventMaxCount:              100000,
}

// userEventRow 는 개인 기록 한 줄이다. seq 는 서버가 계정마다 매기는 순번이다(users.history_event_seq).
type userEventRow struct {
	UserID string `gorm:"column:user_id;primaryKey;type:varchar(191);uniqueIndex:idx_user_events_event_id,priority:1"`
	Seq    int64  `gorm:"column:seq;primaryKey;autoIncrement:false"`
	// event_id 는 앱이 매긴 ID 다. 응답을 못 받아 다시 올려도 한 줄만 남는다.
	EventID string `gorm:"column:event_id;not null;type:varchar(64);uniqueIndex:idx_user_events_event_id,priority:2"`
	// created_at 은 앱이 잰 시각, received_at 은 서버가 받은 시각이다.
	CreatedAt  time.Time `gorm:"column:created_at;not null;autoCreateTime:false"`
	ReceivedAt time.Time `gorm:"column:received_at;not null"`
	Payload    string    `gorm:"column:payload;not null;type:text"`
}

func (userEventRow) TableName() string {
	return "user_events"
}

// userReplayRow 는 개인 녹화 하나다. 메타는 개인 DEK 로 잠근 것이고, 나머지는 서버가 원래 아는 값이다.
type userReplayRow struct {
	UserID      string `gorm:"column:user_id;primaryKey;type:varchar(191);index:idx_user_replays_created,priority:1"`
	RecordingID string `gorm:"column:recording_id;primaryKey;type:varchar(64)"`
	State       string `gorm:"column:state;not null;type:varchar(16);index:idx_user_replays_sweep,priority:1"`
	// start_meta 는 시작 때 아는 녹화 정보, end_meta 는 끝날 때 아는 것이다(둘 다 개인 DEK 로 잠금). 지워지면 비운다.
	StartMeta string  `gorm:"column:start_meta;not null;type:text"`
	EndMeta   *string `gorm:"column:end_meta;type:text"`
	// segment_count 는 받은 구간 수, last_segment 는 받은 가장 큰 번호다(없으면 -1). 끝을 받을 때 빠진 구간이
	// 없는지 이 둘로 본다.
	SegmentCount int64 `gorm:"column:segment_count;not null;default:0"`
	LastSegment  int64 `gorm:"column:last_segment;not null;default:-1"`
	// total_bytes 는 구간과 덧붙임이 차지하는 양이다. 계정 합계와 한 개 최대에 센다.
	TotalBytes     int64      `gorm:"column:total_bytes;not null;default:0"`
	CreatedAt      time.Time  `gorm:"column:created_at;not null;autoCreateTime:false;index:idx_user_replays_created,priority:2"`
	LastActivityAt time.Time  `gorm:"column:last_activity_at;not null;index:idx_user_replays_sweep,priority:2"`
	EndedAt        *time.Time `gorm:"column:ended_at"`
	// purged 는 지워진 녹화의 구간·덧붙임 행을 정리 작업이 다 지웠는지다.
	Purged bool `gorm:"column:purged;not null;default:false"`
	// vault_epoch 는 녹화를 만들거나 되살릴 때의 계정 볼트 세대(users.vault_epoch)다. 지금 세대보다 작으면 볼트 초기화
	// 전의 녹화라 없는 것으로 친다. default 0 은 이 칸이 없던 표(이 기능을 처음 만든 개발 빌드가 만든 것)에 칸을 더할 때만
	// 쓰인다 — SQLite·Postgres 는 기본값 없는 NOT NULL 칸을 행이 있는 표에 더하지 못한다. 그런 행은 0 이라 초기화 전
	// 녹화처럼 보이고, 앱이 다시 올리면 되살아난다.
	VaultEpoch int64 `gorm:"column:vault_epoch;not null;default:0"`
}

func (userReplayRow) TableName() string {
	return "user_replays"
}

// userReplaySegmentRow 는 개인 녹화의 구간 하나다 — 로컬 녹화 파일의 gzip 덩어리를 개인 DEK 로 잠근 바이트다.
type userReplaySegmentRow struct {
	UserID       string `gorm:"column:user_id;primaryKey;type:varchar(191)"`
	RecordingID  string `gorm:"column:recording_id;primaryKey;type:varchar(64)"`
	SegmentIndex int64  `gorm:"column:segment_index;primaryKey;autoIncrement:false"`
	// info 는 구간 정보(시각·항목 수·출력 양)를 잠근 것이다. 재생 창이 구간을 받기 전에 시간축을 그린다.
	Info      string    `gorm:"column:info;not null;type:text"`
	Data      []byte    `gorm:"column:data;not null"`
	Size      int64     `gorm:"column:size;not null"`
	CreatedAt time.Time `gorm:"column:created_at;not null;autoCreateTime:false"`
}

func (userReplaySegmentRow) TableName() string {
	return "user_replay_segments"
}

// userReplayExtraRow 는 개인 녹화 덧붙임 하나다 — 구간별 명령 목록이나 스냅샷. 번호는 그 구간 번호다.
type userReplayExtraRow struct {
	UserID       string    `gorm:"column:user_id;primaryKey;type:varchar(191)"`
	RecordingID  string    `gorm:"column:recording_id;primaryKey;type:varchar(64)"`
	Kind         string    `gorm:"column:kind;primaryKey;type:varchar(16)"`
	SegmentIndex int64     `gorm:"column:segment_index;primaryKey;autoIncrement:false"`
	Data         []byte    `gorm:"column:data;not null"`
	Size         int64     `gorm:"column:size;not null"`
	CreatedAt    time.Time `gorm:"column:created_at;not null;autoCreateTime:false"`
}

func (userReplayExtraRow) TableName() string {
	return "user_replay_extras"
}

// PersonalHistoryStore 는 개인 기록·녹화 저장 기능이다. Store 가 품는다. 값의 모양(TeamEvent·TeamReplay 등)은 팀
// 기록·녹화와 같다 — 응답도 같은 키로 나간다. 쓰기는 모두 vaultEpoch(앱이 실은 볼트 세대)를 받아 펜스를 건다.
type PersonalHistoryStore interface {
	PersonalHistoryLimits() PersonalHistoryLimits
	AppendPersonalEvents(ctx context.Context, userID string, vaultEpoch int64, events []TeamEventInput) (int, error)
	ListPersonalEvents(ctx context.Context, userID string, query TeamEventQuery) ([]TeamEvent, error)
	StartPersonalReplay(ctx context.Context, userID string, vaultEpoch int64, recordingID string, startMeta string) (TeamReplay, error)
	PutPersonalReplaySegment(ctx context.Context, userID string, vaultEpoch int64, recordingID string, index int64, info string, data []byte) error
	PutPersonalReplayExtra(ctx context.Context, userID string, vaultEpoch int64, recordingID string, kind string, index int64, data []byte) error
	CompletePersonalReplay(ctx context.Context, userID string, vaultEpoch int64, recordingID string, input TeamReplayCompleteInput) error
	ListPersonalReplays(ctx context.Context, userID string, query TeamReplayQuery) ([]TeamReplay, error)
	GetPersonalReplay(ctx context.Context, userID string, recordingID string) (TeamReplayDetail, error)
	ReadPersonalReplaySegments(ctx context.Context, userID string, recordingID string, from int64, limit int, maxBytes int64) ([]TeamReplayBlob, error)
	ReadPersonalReplayExtras(ctx context.Context, userID string, recordingID string, kind string, from int64, limit int, maxBytes int64) ([]TeamReplayBlob, error)
}

// SetPersonalHistoryLimits 는 개인 기록·녹화 한도다. 0 이하인 값은 기본값을 쓴다.
func (s *GormStore) SetPersonalHistoryLimits(limits PersonalHistoryLimits) {
	s.sweepMu.Lock()
	defer s.sweepMu.Unlock()
	s.personalHistoryLimits = limits
}

func (s *GormStore) PersonalHistoryLimits() PersonalHistoryLimits {
	s.sweepMu.Lock()
	limits := s.personalHistoryLimits
	s.sweepMu.Unlock()
	if limits.ReplayMaxCount <= 0 {
		limits.ReplayMaxCount = defaultPersonalHistoryLimits.ReplayMaxCount
	}
	if limits.ReplayMaxBytes <= 0 {
		limits.ReplayMaxBytes = defaultPersonalHistoryLimits.ReplayMaxBytes
	}
	if limits.ReplayMaxBytesPerRecording <= 0 {
		limits.ReplayMaxBytesPerRecording = defaultPersonalHistoryLimits.ReplayMaxBytesPerRecording
	}
	if limits.EventMaxCount <= 0 {
		limits.EventMaxCount = defaultPersonalHistoryLimits.EventMaxCount
	}
	return limits
}

// lockPersonalHistoryTx 는 개인 기록·녹화 쓰기의 첫 문장이다 — 사용자 행을 잠그고 개인 push 와 같은 펜스
// (validateVaultPushFenceTx)를 건다: 앱이 실은 볼트 세대가 지금 세대(users.vault_epoch)와 같아야 하고, 볼트 행이 있고
// E2EE(v2)여야 한다. 세대 헤더를 싣는 push 가 /sync 에서 받는 조건과 같다(v1 볼트에 세대 헤더로 올리면 /sync 도 409 다).
// 어긋나면 ErrVaultEpochMismatch 다. 통과하면 vaultEpoch 가 곧 지금 세대다.
func (s *GormStore) lockPersonalHistoryTx(tx *gorm.DB, userID string, vaultEpoch int64) error {
	if err := s.lockUserRowTx(tx, userID); err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return ErrPersonalHistoryUserNotFound
		}
		return err
	}
	if err := validateVaultPushFenceTx(tx, userID, VaultPushFence{Epoch: vaultEpoch, Version: 2}); err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return ErrPersonalHistoryUserNotFound
		}
		return err
	}
	return nil
}

// personalHistoryOwnerTx 는 계정의 지금 이메일과 녹화 합계를 읽는다. 쓰기에서는 lockPersonalHistoryTx 뒤에 부른다.
func personalHistoryOwnerTx(tx *gorm.DB, userID string) (userRow, error) {
	var row userRow
	err := tx.Select("id", "email", "history_replay_count", "history_replay_bytes").Where("id = ?", userID).Take(&row).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return userRow{}, ErrPersonalHistoryUserNotFound
	}
	return row, err
}

// personalHistoryViewerTx 는 녹화 읽기가 쓰는 계정 값이다 — 응답에 붙일 지금 이메일과, 볼트 초기화 전 녹화를 가를 지금
// 볼트 세대. 계정이 없으면 ErrPersonalHistoryUserNotFound 다(탈퇴와 겹친 요청).
func personalHistoryViewerTx(tx *gorm.DB, userID string) (string, int64, error) {
	var row userRow
	err := tx.Select("email", "vault_epoch").Where("id = ?", userID).Take(&row).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return "", 0, ErrPersonalHistoryUserNotFound
	}
	if err != nil {
		return "", 0, err
	}
	return row.Email, row.VaultEpoch, nil
}

// personalHistoryEmailTx 는 기록 읽기 응답에 붙일 지금 이메일이다. 계정이 없으면 빈 값이다.
func personalHistoryEmailTx(tx *gorm.DB, userID string) (string, error) {
	emails, err := teamUserEmailsTx(tx, userID)
	if err != nil {
		return "", err
	}
	return emails[userID], nil
}

// reservePersonalEventSeqsTx 는 개인 기록 순번을 count 개 잡고 첫 번호를 돌려준다. 호출자가 사용자 행을 잠근 뒤
// 부른다. 같은 트랜잭션의 읽기는 방금 올린 값을 본다(격리 수준과 상관없이).
func reservePersonalEventSeqsTx(tx *gorm.DB, userID string, count int) (int64, error) {
	if err := tx.Model(&userRow{}).Where("id = ?", userID).
		UpdateColumn("history_event_seq", gorm.Expr("history_event_seq + ?", count)).Error; err != nil {
		return 0, err
	}
	var last int64
	if err := tx.Model(&userRow{}).Where("id = ?", userID).Select("history_event_seq").Row().Scan(&last); err != nil {
		return 0, err
	}
	return last - int64(count) + 1, nil
}

// prunePersonalEventsTx 는 개인 기록이 한도를 넘으면 순번이 오래된 것부터 지운다. 순번은 빈틈 없이 오르므로
// lastSeq - maxCount 이하가 한도 밖이다. 한 번에 personalEventPruneBatch 줄까지만 지운다.
func prunePersonalEventsTx(tx *gorm.DB, userID string, lastSeq int64, maxCount int64) error {
	cutoff := lastSeq - maxCount
	if cutoff <= 0 {
		return nil
	}
	var oldest sql.NullInt64
	if err := tx.Model(&userEventRow{}).Where("user_id = ?", userID).Select("MIN(seq)").Row().Scan(&oldest); err != nil {
		return err
	}
	if !oldest.Valid || oldest.Int64 > cutoff {
		return nil
	}
	upper := min(cutoff, oldest.Int64+personalEventPruneBatch-1)
	return tx.Where("user_id = ? AND seq >= ? AND seq <= ?", userID, oldest.Int64, upper).Delete(&userEventRow{}).Error
}

func (s *GormStore) AppendPersonalEvents(ctx context.Context, userID string, vaultEpoch int64, events []TeamEventInput) (int, error) {
	if len(events) == 0 {
		return 0, nil
	}
	now := time.Now().UTC()
	appended := 0
	err := s.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		if err := s.lockPersonalHistoryTx(tx, userID, vaultEpoch); err != nil {
			return err
		}
		ids := make([]string, 0, len(events))
		for _, event := range events {
			ids = append(ids, event.EventID)
		}
		var existing []string
		if err := tx.Model(&userEventRow{}).
			Where("user_id = ? AND event_id IN ?", userID, ids).
			Pluck("event_id", &existing).Error; err != nil {
			return err
		}
		seen := make(map[string]bool, len(existing)+len(events))
		for _, id := range existing {
			seen[id] = true
		}
		fresh := make([]TeamEventInput, 0, len(events))
		for _, event := range events {
			if seen[event.EventID] {
				continue
			}
			seen[event.EventID] = true
			fresh = append(fresh, event)
		}
		if len(fresh) == 0 {
			return nil
		}
		first, err := reservePersonalEventSeqsTx(tx, userID, len(fresh))
		if err != nil {
			return err
		}
		rows := make([]userEventRow, 0, len(fresh))
		for index, event := range fresh {
			rows = append(rows, userEventRow{
				UserID:     userID,
				Seq:        first + int64(index),
				EventID:    event.EventID,
				CreatedAt:  event.CreatedAt.UTC(),
				ReceivedAt: now,
				Payload:    event.Payload,
			})
		}
		if err := tx.Create(&rows).Error; err != nil {
			return err
		}
		appended = len(rows)
		return prunePersonalEventsTx(tx, userID, first+int64(len(rows))-1, s.PersonalHistoryLimits().EventMaxCount)
	})
	if err != nil {
		return 0, err
	}
	return appended, nil
}

func (s *GormStore) ListPersonalEvents(ctx context.Context, userID string, query TeamEventQuery) ([]TeamEvent, error) {
	db := s.db.WithContext(ctx)
	limit := query.Limit
	if limit <= 0 {
		limit = 100
	}
	scope := db.Where("user_id = ?", userID)
	if query.After > 0 {
		scope = scope.Where("seq > ?", query.After).Order("seq ASC")
	} else {
		if query.Before > 0 {
			scope = scope.Where("seq < ?", query.Before)
		}
		scope = scope.Order("seq DESC")
	}
	var rows []userEventRow
	if err := scope.Limit(limit).Find(&rows).Error; err != nil {
		return nil, err
	}
	email, err := personalHistoryEmailTx(db, userID)
	if err != nil {
		return nil, err
	}
	events := make([]TeamEvent, 0, len(rows))
	for _, row := range rows {
		events = append(events, TeamEvent{
			Seq:          row.Seq,
			EventID:      row.EventID,
			AuthorUserID: row.UserID,
			AuthorEmail:  email,
			Source:       TeamEventSourceApp,
			CreatedAt:    row.CreatedAt.UTC(),
			ReceivedAt:   row.ReceivedAt.UTC(),
			Payload:      row.Payload,
		})
	}
	return events, nil
}

// personalReplayFromRow 는 녹화 행을 팀 녹화와 같은 모양으로 바꾼다. 녹화한 사람은 그 계정이고, 자기 녹화라
// 언제나 볼 수 있다.
func personalReplayFromRow(row userReplayRow, email string) TeamReplay {
	return TeamReplay{
		RecordingID:    row.RecordingID,
		AuthorUserID:   row.UserID,
		AuthorEmail:    email,
		State:          row.State,
		SegmentCount:   row.SegmentCount,
		LastSegment:    row.LastSegment,
		TotalBytes:     row.TotalBytes,
		CreatedAt:      row.CreatedAt.UTC(),
		LastActivityAt: row.LastActivityAt.UTC(),
		EndedAt:        utcTimePointer(row.EndedAt),
		Viewable:       true,
	}
}

func getPersonalReplayTx(tx *gorm.DB, userID string, recordingID string) (userReplayRow, error) {
	var row userReplayRow
	err := tx.Where("user_id = ? AND recording_id = ?", userID, recordingID).Take(&row).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return userReplayRow{}, ErrPersonalReplayNotFound
	}
	return row, err
}

// personalReplayFromBeforeReset 는 볼트 초기화 전에 만든 녹화인가다 — 지금 세대에서는 없는 녹화로 친다.
func personalReplayFromBeforeReset(row userReplayRow, currentEpoch int64) bool {
	return row.VaultEpoch < currentEpoch
}

// lockPersonalReplayForWriteTx 는 녹화에 쓰기 전에 사용자 행을 잠그고 세대·합계·녹화를 본다. 볼트 초기화 전의 녹화는
// ErrPersonalReplayNotFound 다 — 올리던 앱은 처음부터 다시 올리고, 시작이 그 녹화를 새로 되살린다.
func (s *GormStore) lockPersonalReplayForWriteTx(tx *gorm.DB, userID string, vaultEpoch int64, recordingID string) (userRow, userReplayRow, error) {
	if err := s.lockPersonalHistoryTx(tx, userID, vaultEpoch); err != nil {
		return userRow{}, userReplayRow{}, err
	}
	owner, err := personalHistoryOwnerTx(tx, userID)
	if err != nil {
		return userRow{}, userReplayRow{}, err
	}
	replay, err := getPersonalReplayTx(tx, userID, recordingID)
	if err != nil {
		return userRow{}, userReplayRow{}, err
	}
	// 펜스를 통과했으니 vaultEpoch 가 지금 세대다.
	if personalReplayFromBeforeReset(replay, vaultEpoch) {
		return userRow{}, userReplayRow{}, ErrPersonalReplayNotFound
	}
	if replay.State == TeamReplayDeleted {
		return userRow{}, userReplayRow{}, ErrPersonalReplayDeleted
	}
	return owner, replay, nil
}

// deletePersonalReplayBlobsTx 는 녹화 하나의 구간·덧붙임 행을 limit 줄까지(0 이하면 모두) 지우고 지운 줄 수를 돌려준다.
// 돌려준 수가 limit 보다 작으면 남은 것이 없다. 키를 먼저 읽고 기본 키 그대로 지운다 — 범위로 지우면 MySQL 의 틈 잠금이
// 이웃 녹화·계정의 쓰기와 엉킨다. 호출자가 사용자 행을 잠근 트랜잭션에서 부른다.
func deletePersonalReplayBlobsTx(tx *gorm.DB, userID string, recordingID string, limit int) (int, error) {
	deleted := 0
	for {
		batch := personalReplayDeleteChunk
		if limit > 0 {
			batch = min(batch, limit-deleted)
		}
		if batch <= 0 {
			return deleted, nil
		}
		var indexes []int64
		if err := tx.Model(&userReplaySegmentRow{}).
			Where("user_id = ? AND recording_id = ?", userID, recordingID).
			Order("segment_index ASC").
			Limit(batch).
			Pluck("segment_index", &indexes).Error; err != nil {
			return deleted, err
		}
		if len(indexes) > 0 {
			if err := tx.Where("user_id = ? AND recording_id = ? AND segment_index IN ?", userID, recordingID, indexes).
				Delete(&userReplaySegmentRow{}).Error; err != nil {
				return deleted, err
			}
			deleted += len(indexes)
			continue
		}
		var extras []userReplayExtraRow
		if err := tx.Select("kind", "segment_index").
			Where("user_id = ? AND recording_id = ?", userID, recordingID).
			Order("kind ASC, segment_index ASC").
			Limit(batch).
			Find(&extras).Error; err != nil {
			return deleted, err
		}
		if len(extras) == 0 {
			return deleted, nil
		}
		byKind := make(map[string][]int64)
		for _, extra := range extras {
			byKind[extra.Kind] = append(byKind[extra.Kind], extra.SegmentIndex)
		}
		for kind, kindIndexes := range byKind {
			if err := tx.Where("user_id = ? AND recording_id = ? AND kind = ? AND segment_index IN ?", userID, recordingID, kind, kindIndexes).
				Delete(&userReplayExtraRow{}).Error; err != nil {
				return deleted, err
			}
		}
		deleted += len(extras)
	}
}

// rotatePersonalReplaysTx 는 자리를 만들려고 끝났거나 끊긴 녹화를 오래된 것부터 "지워짐"으로 돌린다. keep 은 지금
// 쓰는 녹화라 고르지 않는다. 필요한 만큼 만들 수 없으면 아무것도 바꾸지 않고 ok=false 다. 지운 녹화의 구간 행은
// 정리 작업(sweepPersonalReplays)이 지운다. 호출자가 사용자 행을 잠근 뒤 부르고, 돌려받은 만큼 계정 합계를 줄인다.
func (s *GormStore) rotatePersonalReplaysTx(tx *gorm.DB, userID string, keep string, needCount int64, needBytes int64, now time.Time) (int64, int64, bool, error) {
	if needCount <= 0 && needBytes <= 0 {
		return 0, 0, true, nil
	}
	var candidates []userReplayRow
	if err := tx.Select("recording_id", "total_bytes").
		Where("user_id = ? AND state IN ? AND recording_id <> ?", userID, rotatableTeamReplayStates, keep).
		Order("created_at ASC, recording_id ASC").
		Find(&candidates).Error; err != nil {
		return 0, 0, false, err
	}
	var freedCount, freedBytes int64
	chosen := make([]string, 0, len(candidates))
	for _, candidate := range candidates {
		if freedCount >= needCount && freedBytes >= needBytes {
			break
		}
		chosen = append(chosen, candidate.RecordingID)
		freedCount++
		freedBytes += candidate.TotalBytes
	}
	if freedCount < needCount || freedBytes < needBytes {
		return 0, 0, false, nil
	}
	if err := tx.Model(&userReplayRow{}).
		Where("user_id = ? AND recording_id IN ?", userID, chosen).
		UpdateColumns(map[string]any{
			"state":            TeamReplayDeleted,
			"start_meta":       "",
			"end_meta":         nil,
			"purged":           false,
			"last_activity_at": now,
		}).Error; err != nil {
		return 0, 0, false, err
	}
	if err := s.trimPersonalReplayTombstonesTx(tx, userID); err != nil {
		return 0, 0, false, err
	}
	return freedCount, freedBytes, true, nil
}

// trimPersonalReplayTombstonesTx 는 그 계정의 "지워짐" 행이 녹화 한도의 몇 배를 넘으면 오래된 것부터 버린다.
// 구간을 다 지운(purged) 행만 버린다 — 아직 지울 구간이 남은 행은 정리 작업이 찾아야 한다.
func (s *GormStore) trimPersonalReplayTombstonesTx(tx *gorm.DB, userID string) error {
	keep := s.PersonalHistoryLimits().ReplayMaxCount * personalReplayTombstonesPerSlot
	var total int64
	if err := tx.Model(&userReplayRow{}).
		Where("user_id = ? AND state = ? AND purged = ?", userID, TeamReplayDeleted, true).
		Count(&total).Error; err != nil {
		return err
	}
	excess := total - keep
	if excess <= 0 {
		return nil
	}
	var stale []string
	if err := tx.Model(&userReplayRow{}).
		Where("user_id = ? AND state = ? AND purged = ?", userID, TeamReplayDeleted, true).
		Order("created_at ASC, recording_id ASC").
		Limit(int(min(excess, expiredRowSweepBatch))).
		Pluck("recording_id", &stale).Error; err != nil {
		return err
	}
	if len(stale) == 0 {
		return nil
	}
	return tx.Where("user_id = ? AND recording_id IN ?", userID, stale).Delete(&userReplayRow{}).Error
}

// adjustPersonalReplayTotalsTx 는 계정 합계를 바꾼다(녹화 수 deltaCount, 용량 deltaBytes).
func adjustPersonalReplayTotalsTx(tx *gorm.DB, userID string, deltaCount int64, deltaBytes int64) error {
	if deltaCount == 0 && deltaBytes == 0 {
		return nil
	}
	return tx.Model(&userRow{}).Where("id = ?", userID).UpdateColumns(map[string]any{
		"history_replay_count": gorm.Expr("history_replay_count + ?", deltaCount),
		"history_replay_bytes": gorm.Expr("history_replay_bytes + ?", deltaBytes),
	}).Error
}

func (s *GormStore) StartPersonalReplay(ctx context.Context, userID string, vaultEpoch int64, recordingID string, startMeta string) (TeamReplay, error) {
	// 오래 끊긴 진행 중 녹화를 먼저 "끊김"으로 돌려야 자리를 셀 때 지울 수 있는 녹화로 잡힌다.
	s.sweepPersonalReplays()
	now := time.Now().UTC()
	var replay TeamReplay
	rotated := false
	err := s.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		if err := s.lockPersonalHistoryTx(tx, userID, vaultEpoch); err != nil {
			return err
		}
		owner, err := personalHistoryOwnerTx(tx, userID)
		if err != nil {
			return err
		}
		var beforeReset *userReplayRow
		existing, err := getPersonalReplayTx(tx, userID, recordingID)
		switch {
		case err == nil && !personalReplayFromBeforeReset(existing, vaultEpoch):
			// 같은 녹화를 다시 시작하면(응답을 못 받았거나, 앱을 다시 켰거나) 지금 상태를 그대로 준다. 지금 세대에서
			// 한도로 지운 녹화는 그대로 "지워짐"이다.
			if existing.State == TeamReplayDeleted {
				return ErrPersonalReplayDeleted
			}
			replay = personalReplayFromRow(existing, owner.Email)
			return nil
		case err == nil:
			// 볼트 초기화 전의 녹화다 — 앱이 새 키로 다시 올리는 것이다. 아래에서 새 녹화로 되살린다.
			beforeReset = &existing
		case !errors.Is(err, ErrPersonalReplayNotFound):
			return err
		}
		// 되살릴 녹화가 아직 합계에 들어 있으면(지워지지 않은 채 세대만 바뀐 행 — 초기화가 모두 "지워짐"으로 돌리므로
		// 보통은 없다) 그 몫을 빼고 센다.
		var oldCount, oldBytes int64
		if beforeReset != nil && beforeReset.State != TeamReplayDeleted {
			oldCount, oldBytes = 1, beforeReset.TotalBytes
		}
		// 되살리기도 새로 시작하는 것과 같은 한도·자리 만들기를 거친다.
		limits := s.PersonalHistoryLimits()
		freedCount, freedBytes, ok, err := s.rotatePersonalReplaysTx(tx, userID, recordingID, owner.HistoryReplayCount-oldCount+1-limits.ReplayMaxCount, 0, now)
		if err != nil {
			return err
		}
		if !ok {
			return ErrPersonalReplayQuotaBusy
		}
		rotated = freedCount > 0
		if beforeReset != nil {
			// 옛 녹화의 남은 구간·덧붙임(정리 작업이 아직 못 지운 것)과 행을 지우고 새로 만든다. 사용자 행을 잠근 채라
			// 정리 작업과 겹치지 않는다 — 정리는 같은 잠금 아래에서 그 녹화가 아직 "지워짐"인지 다시 보고 지우므로, 되살린
			// 녹화("진행 중")의 새 구간에는 손대지 않는다(purgePersonalReplayBatch).
			if _, err := deletePersonalReplayBlobsTx(tx, userID, recordingID, 0); err != nil {
				return err
			}
			if err := tx.Where("user_id = ? AND recording_id = ?", userID, recordingID).Delete(&userReplayRow{}).Error; err != nil {
				return err
			}
		}
		row := userReplayRow{
			UserID:         userID,
			RecordingID:    recordingID,
			State:          TeamReplayLive,
			StartMeta:      startMeta,
			LastSegment:    -1,
			CreatedAt:      now,
			LastActivityAt: now,
			VaultEpoch:     vaultEpoch,
		}
		if err := tx.Create(&row).Error; err != nil {
			return err
		}
		if err := adjustPersonalReplayTotalsTx(tx, userID, 1-freedCount-oldCount, -freedBytes-oldBytes); err != nil {
			return err
		}
		replay = personalReplayFromRow(row, owner.Email)
		return nil
	})
	if err != nil {
		return TeamReplay{}, err
	}
	if rotated {
		s.sweepPersonalReplaysNow()
	}
	return replay, nil
}

func (s *GormStore) PutPersonalReplaySegment(ctx context.Context, userID string, vaultEpoch int64, recordingID string, index int64, info string, data []byte) error {
	now := time.Now().UTC()
	size := int64(len(data) + len(info))
	truncated := false
	rotated := false
	err := s.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		owner, replay, err := s.lockPersonalReplayForWriteTx(tx, userID, vaultEpoch, recordingID)
		if err != nil {
			return err
		}
		switch replay.State {
		case TeamReplayEnded:
			return ErrPersonalReplayClosed
		case TeamReplayTruncated:
			return ErrPersonalReplayTooLarge
		}
		var current userReplaySegmentRow
		readErr := tx.Select("size").
			Where("user_id = ? AND recording_id = ? AND segment_index = ?", userID, recordingID, index).
			Take(&current).Error
		exists := readErr == nil
		if readErr != nil && !errors.Is(readErr, gorm.ErrRecordNotFound) {
			return readErr
		}
		delta := size
		if exists {
			delta -= current.Size
		}
		limits := s.PersonalHistoryLimits()
		if replay.TotalBytes+delta > limits.ReplayMaxBytesPerRecording {
			// 이 녹화는 여기서 잘린다 — 앞부분은 남고, 뒤는 그 기기에만 있다.
			truncated = true
			return tx.Model(&userReplayRow{}).
				Where("user_id = ? AND recording_id = ?", userID, recordingID).
				UpdateColumns(map[string]any{"state": TeamReplayTruncated, "last_activity_at": now}).Error
		}
		freedCount, freedBytes, ok, err := s.rotatePersonalReplaysTx(tx, userID, recordingID, 0, owner.HistoryReplayBytes+delta-limits.ReplayMaxBytes, now)
		if err != nil {
			return err
		}
		if !ok {
			return ErrPersonalReplayQuotaBusy
		}
		rotated = freedCount > 0
		segment := userReplaySegmentRow{
			UserID:       userID,
			RecordingID:  recordingID,
			SegmentIndex: index,
			Info:         info,
			Data:         data,
			Size:         size,
			CreatedAt:    now,
		}
		if err := tx.Clauses(clause.OnConflict{
			Columns:   []clause.Column{{Name: "user_id"}, {Name: "recording_id"}, {Name: "segment_index"}},
			DoUpdates: clause.AssignmentColumns([]string{"info", "data", "size", "created_at"}),
		}).Create(&segment).Error; err != nil {
			return err
		}
		added := int64(1)
		if exists {
			added = 0
		}
		if err := tx.Model(&userReplayRow{}).
			Where("user_id = ? AND recording_id = ?", userID, recordingID).
			UpdateColumns(map[string]any{
				"total_bytes":      gorm.Expr("total_bytes + ?", delta),
				"segment_count":    gorm.Expr("segment_count + ?", added),
				"last_segment":     gorm.Expr("CASE WHEN last_segment < ? THEN ? ELSE last_segment END", index, index),
				"last_activity_at": now,
				// 끊긴 것으로 돌렸던 녹화에 다시 구간이 오면(앱이 오래 오프라인이었다) 이어 받는다.
				"state":    TeamReplayLive,
				"ended_at": nil,
			}).Error; err != nil {
			return err
		}
		return adjustPersonalReplayTotalsTx(tx, userID, -freedCount, delta-freedBytes)
	})
	if err != nil {
		return err
	}
	if rotated {
		s.sweepPersonalReplaysNow()
	}
	if truncated {
		return ErrPersonalReplayTooLarge
	}
	return nil
}

func (s *GormStore) PutPersonalReplayExtra(ctx context.Context, userID string, vaultEpoch int64, recordingID string, kind string, index int64, data []byte) error {
	now := time.Now().UTC()
	size := int64(len(data))
	rotated := false
	err := s.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		owner, replay, err := s.lockPersonalReplayForWriteTx(tx, userID, vaultEpoch, recordingID)
		if err != nil {
			return err
		}
		var current userReplayExtraRow
		readErr := tx.Select("size").
			Where("user_id = ? AND recording_id = ? AND kind = ? AND segment_index = ?", userID, recordingID, kind, index).
			Take(&current).Error
		exists := readErr == nil
		if readErr != nil && !errors.Is(readErr, gorm.ErrRecordNotFound) {
			return readErr
		}
		delta := size
		if exists {
			delta -= current.Size
		}
		limits := s.PersonalHistoryLimits()
		// 덧붙임은 녹화를 자르지 않는다 — 구간은 다 들어왔는데 덧붙임만 넘치면 그 덧붙임만 받지 않는다.
		if replay.TotalBytes+delta > limits.ReplayMaxBytesPerRecording {
			return ErrPersonalReplayTooLarge
		}
		freedCount, freedBytes, ok, err := s.rotatePersonalReplaysTx(tx, userID, recordingID, 0, owner.HistoryReplayBytes+delta-limits.ReplayMaxBytes, now)
		if err != nil {
			return err
		}
		if !ok {
			return ErrPersonalReplayQuotaBusy
		}
		rotated = freedCount > 0
		extra := userReplayExtraRow{
			UserID:       userID,
			RecordingID:  recordingID,
			Kind:         kind,
			SegmentIndex: index,
			Data:         data,
			Size:         size,
			CreatedAt:    now,
		}
		if err := tx.Clauses(clause.OnConflict{
			Columns:   []clause.Column{{Name: "user_id"}, {Name: "recording_id"}, {Name: "kind"}, {Name: "segment_index"}},
			DoUpdates: clause.AssignmentColumns([]string{"data", "size", "created_at"}),
		}).Create(&extra).Error; err != nil {
			return err
		}
		updates := map[string]any{"total_bytes": gorm.Expr("total_bytes + ?", delta)}
		if replay.State == TeamReplayLive {
			updates["last_activity_at"] = now
		}
		if err := tx.Model(&userReplayRow{}).
			Where("user_id = ? AND recording_id = ?", userID, recordingID).
			UpdateColumns(updates).Error; err != nil {
			return err
		}
		return adjustPersonalReplayTotalsTx(tx, userID, -freedCount, delta-freedBytes)
	})
	if err != nil {
		return err
	}
	if rotated {
		s.sweepPersonalReplaysNow()
	}
	return nil
}

func (s *GormStore) CompletePersonalReplay(ctx context.Context, userID string, vaultEpoch int64, recordingID string, input TeamReplayCompleteInput) error {
	now := time.Now().UTC()
	return s.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		_, replay, err := s.lockPersonalReplayForWriteTx(tx, userID, vaultEpoch, recordingID)
		if err != nil {
			return err
		}
		endMeta := input.EndMeta
		switch replay.State {
		case TeamReplayEnded:
			// 같은 끝을 다시 알리는 것이다(응답을 못 받은 경우). 처음 받은 것을 둔다.
			return nil
		case TeamReplayTruncated:
			// 잘린 녹화는 뒤 구간이 오지 않는다 — 빠진 구간을 따지지 않고 끝 메타만 받는다.
			updates := map[string]any{"last_activity_at": now}
			if replay.EndMeta == nil {
				updates["end_meta"] = endMeta
			}
			if replay.EndedAt == nil {
				updates["ended_at"] = now
			}
			return tx.Model(&userReplayRow{}).
				Where("user_id = ? AND recording_id = ?", userID, recordingID).
				UpdateColumns(updates).Error
		}
		if replay.SegmentCount != input.LastSegment+1 || replay.LastSegment != input.LastSegment {
			return ErrPersonalReplayIncomplete
		}
		state := TeamReplayEnded
		if input.Cut {
			state = TeamReplayCut
		}
		return tx.Model(&userReplayRow{}).
			Where("user_id = ? AND recording_id = ?", userID, recordingID).
			UpdateColumns(map[string]any{
				"state":            state,
				"end_meta":         endMeta,
				"ended_at":         now,
				"last_activity_at": now,
			}).Error
	})
}

func (s *GormStore) ListPersonalReplays(ctx context.Context, userID string, query TeamReplayQuery) ([]TeamReplay, error) {
	db := s.db.WithContext(ctx)
	email, epoch, err := personalHistoryViewerTx(db, userID)
	if err != nil {
		return nil, err
	}
	// 볼트 초기화 전의 녹화는 없는 것이다 — ids 로 물어도 빠진다(앱은 그 녹화를 새 키로 다시 올린다). 지금 세대에서
	// 한도로 지운 녹화는 ids 로 물으면 "지워짐"으로 나온다.
	scope := db.Where("user_id = ? AND vault_epoch >= ?", userID, epoch)
	if len(query.RecordingIDs) > 0 {
		scope = scope.Where("recording_id IN ?", query.RecordingIDs)
	} else {
		scope = scope.Where("state <> ?", TeamReplayDeleted)
		if query.Before != "" {
			cursor, err := getPersonalReplayTx(db, userID, query.Before)
			if err != nil && !errors.Is(err, ErrPersonalReplayNotFound) {
				return nil, err
			}
			// 없는 녹화(초기화 전 것도)를 기준으로 주면 맨 앞부터 준다 — 팀 목록과 같다.
			if err == nil && !personalReplayFromBeforeReset(cursor, epoch) {
				scope = scope.Where("(created_at < ? OR (created_at = ? AND recording_id < ?))", cursor.CreatedAt, cursor.CreatedAt, cursor.RecordingID)
			}
		}
		limit := query.Limit
		if limit <= 0 {
			limit = 50
		}
		scope = scope.Limit(limit)
	}
	var rows []userReplayRow
	if err := scope.Order("created_at DESC, recording_id DESC").Find(&rows).Error; err != nil {
		return nil, err
	}
	replays := make([]TeamReplay, 0, len(rows))
	for _, row := range rows {
		replays = append(replays, personalReplayFromRow(row, email))
	}
	return replays, nil
}

// readablePersonalReplay 는 읽기 전에 녹화를 본다. 없거나 볼트 초기화 전 것이면 ErrPersonalReplayNotFound, 지금 세대에서
// 지워졌으면 ErrPersonalReplayDeleted 다. currentEpoch 는 계정의 지금 볼트 세대다.
func readablePersonalReplay(db *gorm.DB, userID string, recordingID string, currentEpoch int64) (userReplayRow, error) {
	replay, err := getPersonalReplayTx(db, userID, recordingID)
	if err != nil {
		return userReplayRow{}, err
	}
	if personalReplayFromBeforeReset(replay, currentEpoch) {
		return userReplayRow{}, ErrPersonalReplayNotFound
	}
	if replay.State == TeamReplayDeleted {
		return userReplayRow{}, ErrPersonalReplayDeleted
	}
	return replay, nil
}

func (s *GormStore) GetPersonalReplay(ctx context.Context, userID string, recordingID string) (TeamReplayDetail, error) {
	var detail TeamReplayDetail
	// 팀 녹화와 같은 한 시점 읽기(readTeamTx — 팀에 묶인 것이 없는 읽기 트랜잭션이다).
	err := s.readTeamTx(ctx, func(tx *gorm.DB) error {
		email, epoch, err := personalHistoryViewerTx(tx, userID)
		if err != nil {
			return err
		}
		replay, err := readablePersonalReplay(tx, userID, recordingID, epoch)
		if err != nil {
			return err
		}
		detail.TeamReplay = personalReplayFromRow(replay, email)
		detail.StartMeta = replay.StartMeta
		if replay.EndMeta != nil {
			detail.EndMeta = *replay.EndMeta
		}
		var segments []userReplaySegmentRow
		if err := tx.Select("segment_index", "info", "size").
			Where("user_id = ? AND recording_id = ?", userID, recordingID).
			Order("segment_index ASC").
			Find(&segments).Error; err != nil {
			return err
		}
		detail.Segments = make([]TeamReplaySegmentInfo, 0, len(segments))
		for _, segment := range segments {
			detail.Segments = append(detail.Segments, TeamReplaySegmentInfo{Index: segment.SegmentIndex, Info: segment.Info, Size: segment.Size})
		}
		var extras []userReplayExtraRow
		if err := tx.Select("kind", "segment_index", "size").
			Where("user_id = ? AND recording_id = ?", userID, recordingID).
			Order("kind ASC, segment_index ASC").
			Find(&extras).Error; err != nil {
			return err
		}
		detail.Extras = make([]TeamReplayExtraInfo, 0, len(extras))
		for _, extra := range extras {
			detail.Extras = append(detail.Extras, TeamReplayExtraInfo{Kind: extra.Kind, Index: extra.SegmentIndex, Size: extra.Size})
		}
		return nil
	})
	if err != nil {
		return TeamReplayDetail{}, err
	}
	return detail, nil
}

// ReadPersonalReplaySegments 는 구간을 from 부터 묶어 읽는다. 녹화 확인과 구간 읽기를 한 시점에서 한다 — 녹화 ID 는
// 볼트 초기화 뒤 새 녹화로 되살아날 수 있어서, 사이에 바뀌면 옛 녹화를 확인하고 새 녹화의 구간을 줄 수 있다.
func (s *GormStore) ReadPersonalReplaySegments(ctx context.Context, userID string, recordingID string, from int64, limit int, maxBytes int64) ([]TeamReplayBlob, error) {
	var blobs []TeamReplayBlob
	err := s.readTeamTx(ctx, func(tx *gorm.DB) error {
		_, epoch, err := personalHistoryViewerTx(tx, userID)
		if err != nil {
			return err
		}
		if _, err := readablePersonalReplay(tx, userID, recordingID, epoch); err != nil {
			return err
		}
		var heads []struct {
			SegmentIndex int64
			Size         int64
		}
		if err := tx.Model(&userReplaySegmentRow{}).
			Select("segment_index", "size").
			Where("user_id = ? AND recording_id = ? AND segment_index >= ?", userID, recordingID, from).
			Order("segment_index ASC").
			Limit(limit).
			Scan(&heads).Error; err != nil {
			return err
		}
		picked := pickTeamReplayBlobs(heads, maxBytes)
		blobs = make([]TeamReplayBlob, 0, len(picked))
		if len(picked) == 0 {
			return nil
		}
		var rows []userReplaySegmentRow
		if err := tx.Select("segment_index", "data").
			Where("user_id = ? AND recording_id = ? AND segment_index IN ?", userID, recordingID, picked).
			Order("segment_index ASC").
			Find(&rows).Error; err != nil {
			return err
		}
		for _, row := range rows {
			blobs = append(blobs, TeamReplayBlob{Index: row.SegmentIndex, Data: row.Data})
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return blobs, nil
}

// ReadPersonalReplayExtras 는 덧붙임을 from 부터 묶어 읽는다(ReadPersonalReplaySegments 와 같은 한 시점 읽기).
func (s *GormStore) ReadPersonalReplayExtras(ctx context.Context, userID string, recordingID string, kind string, from int64, limit int, maxBytes int64) ([]TeamReplayBlob, error) {
	var blobs []TeamReplayBlob
	err := s.readTeamTx(ctx, func(tx *gorm.DB) error {
		_, epoch, err := personalHistoryViewerTx(tx, userID)
		if err != nil {
			return err
		}
		if _, err := readablePersonalReplay(tx, userID, recordingID, epoch); err != nil {
			return err
		}
		var heads []struct {
			SegmentIndex int64
			Size         int64
		}
		if err := tx.Model(&userReplayExtraRow{}).
			Select("segment_index", "size").
			Where("user_id = ? AND recording_id = ? AND kind = ? AND segment_index >= ?", userID, recordingID, kind, from).
			Order("segment_index ASC").
			Limit(limit).
			Scan(&heads).Error; err != nil {
			return err
		}
		picked := pickTeamReplayBlobs(heads, maxBytes)
		blobs = make([]TeamReplayBlob, 0, len(picked))
		if len(picked) == 0 {
			return nil
		}
		var rows []userReplayExtraRow
		if err := tx.Select("segment_index", "data").
			Where("user_id = ? AND recording_id = ? AND kind = ? AND segment_index IN ?", userID, recordingID, kind, picked).
			Order("segment_index ASC").
			Find(&rows).Error; err != nil {
			return err
		}
		for _, row := range rows {
			blobs = append(blobs, TeamReplayBlob{Index: row.SegmentIndex, Data: row.Data})
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return blobs, nil
}

// clearPersonalHistoryTx 는 볼트 초기화·탈퇴 트랜잭션 안에서 그 계정의 개인 기록을 지우고 녹화를 모두 "지워짐"으로
// 돌린다. 호출자가 사용자 행을 먼저 잠근다. 큰 구간 행은 이 트랜잭션에서 지우지 않는다(계정마다 기본 10GB) — 정리
// 작업이 나눠 지우고, 계정이 없어졌으면 다 지운 뒤 녹화 행도 지운다. 이미 지워진 녹화는 그대로 둔다 — 정리 작업이
// 이미 구간을 지운 행을 다시 살피지 않게. 합계(history_replay_*)는 호출자가 0 으로 돌린다. 초기화는 같은 트랜잭션에서
// 볼트 세대를 올리므로, 여기서 지운 녹화(와 그 전에 한도로 지운 녹화)는 모두 "초기화 전 녹화"가 된다 — 목록에서 빠지고,
// 같은 ID 로 다시 시작하면 되살아난다.
func clearPersonalHistoryTx(tx *gorm.DB, userID string) error {
	if err := tx.Where("user_id = ?", userID).Delete(&userEventRow{}).Error; err != nil {
		return err
	}
	return tx.Model(&userReplayRow{}).
		Where("user_id = ? AND state <> ?", userID, TeamReplayDeleted).
		UpdateColumns(map[string]any{
			"state":      TeamReplayDeleted,
			"start_meta": "",
			"end_meta":   nil,
			"purged":     false,
		}).Error
}

// sweepPersonalReplaysNow 는 간격을 기다리지 않고 개인 녹화 정리를 한 번 돈다 — 녹화를 지운 직후에 쓴다.
func (s *GormStore) sweepPersonalReplaysNow() {
	s.allowImmediateSweep(personalReplaySweepKey)
	s.sweepPersonalReplays()
}

// sweepPersonalReplays 는 개인 녹화 쪽 정리다. 쓰기 경로에 얹어 간격을 두고 돈다(팀 녹화 정리와 같은 방식, 간격은 따로 센다).
//  1. 오래 새 구간이 없는 진행 중 녹화를 "끊김"으로 돌린다 — 지우지 않는다.
//  2. 지워진 녹화의 구간·덧붙임 행을 나눠 지운다.
//  3. 계정이 없어진(탈퇴) "지워짐" 행을 지운다.
func (s *GormStore) sweepPersonalReplays() {
	now := time.Now().UTC()
	if !s.shouldSweepExpired(personalReplaySweepKey, now) {
		return
	}
	more := false
	if s.cutStalePersonalReplays(now) {
		more = true
	}
	if s.purgeDeletedPersonalReplays() {
		more = true
	}
	if s.dropOrphanedPersonalReplays() {
		more = true
	}
	if more {
		s.allowImmediateSweep(personalReplaySweepKey)
	}
}

func (s *GormStore) cutStalePersonalReplays(now time.Time) bool {
	cutoff := now.Add(-personalReplayStaleAfter)
	var stale []userReplayRow
	if err := s.db.Select("user_id", "recording_id").
		Where("state = ? AND last_activity_at < ?", TeamReplayLive, cutoff).
		Limit(expiredRowSweepBatch).
		Find(&stale).Error; err != nil {
		log.Printf("store: 끊긴 개인 녹화 조회 실패: %v", err)
		return false
	}
	for _, row := range stale {
		// 조건을 다시 건다 — 고르는 사이에 구간이 왔으면 그 녹화는 그대로 둔다.
		if err := s.db.Model(&userReplayRow{}).
			Where("user_id = ? AND recording_id = ? AND state = ? AND last_activity_at < ?", row.UserID, row.RecordingID, TeamReplayLive, cutoff).
			UpdateColumns(map[string]any{"state": TeamReplayCut, "ended_at": now}).Error; err != nil {
			log.Printf("store: 끊긴 개인 녹화 표시 실패: %v", err)
			return false
		}
	}
	return len(stale) >= expiredRowSweepBatch
}

// purgeDeletedPersonalReplays 는 지워진 녹화의 구간·덧붙임 행을 정리 한 번에 personalReplayPurgeRowsPerSweep 줄까지
// 지운다. 남았으면 true 다. 녹화마다 작은 트랜잭션으로 나눠 지운다(purgePersonalReplayBatch).
func (s *GormStore) purgeDeletedPersonalReplays() bool {
	var targets []userReplayRow
	if err := s.db.Select("user_id", "recording_id").
		Where("state = ? AND purged = ?", TeamReplayDeleted, false).
		Order("last_activity_at ASC").
		Limit(personalReplayPurgeTargetsPerSweep).
		Find(&targets).Error; err != nil {
		log.Printf("store: 지운 개인 녹화 조회 실패: %v", err)
		return false
	}
	budget := personalReplayPurgeRowsPerSweep
	for _, target := range targets {
		for {
			if budget <= 0 {
				return true
			}
			deleted, done, err := s.purgePersonalReplayBatch(target.UserID, target.RecordingID, min(personalReplayPurgeBatch, budget))
			if err != nil {
				log.Printf("store: 지운 개인 녹화의 구간 정리 실패: %v", err)
				return false
			}
			budget -= deleted
			if done {
				break
			}
		}
	}
	return len(targets) >= personalReplayPurgeTargetsPerSweep
}

// purgePersonalReplayBatch 는 지워진 녹화 하나의 구간·덧붙임 행을 limit 줄까지 지운다. 다 지웠으면 purged 로 표시하고
// done 이다. 녹화가 이미 "지워짐"이 아니거나 다 지운 것이어도 done 이다(아무것도 지우지 않는다).
//
// 사용자 행을 잠근 트랜잭션에서 하고, 잠근 뒤 녹화가 아직 "지워짐"이고 다 지우지 않은 것인지 다시 본다. 볼트 초기화 전의
// 녹화는 같은 녹화 ID 로 다시 시작하면 새 녹화로 되살아나는데(StartPersonalReplay), 정리가 대상을 고른 뒤 되살아나 새
// 구간이 올라왔으면 그 구간은 새 녹화의 것이다 — 되살리기와 구간 올리기도 같은 사용자 행 잠금 아래에서 하므로, 잠근 뒤의
// 확인이 맞으면 지우는 동안 바뀌지 않는다. 탈퇴한 계정(사용자 행이 없다)의 녹화는 되살아날 수 없어 잠그지 않고 지운다.
func (s *GormStore) purgePersonalReplayBatch(userID string, recordingID string, limit int) (int, bool, error) {
	if limit <= 0 {
		limit = personalReplayPurgeBatch
	}
	deleted := 0
	done := false
	err := s.db.Transaction(func(tx *gorm.DB) error {
		if err := s.lockUserRowTx(tx, userID); err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
			return err
		}
		var current userReplayRow
		err := tx.Select("state", "purged").Where("user_id = ? AND recording_id = ?", userID, recordingID).Take(&current).Error
		if errors.Is(err, gorm.ErrRecordNotFound) {
			done = true
			return nil
		}
		if err != nil {
			return err
		}
		if current.State != TeamReplayDeleted || current.Purged {
			done = true
			return nil
		}
		deleted, err = deletePersonalReplayBlobsTx(tx, userID, recordingID, limit)
		if err != nil {
			return err
		}
		if deleted >= limit {
			// 더 남았을 수 있다 — 다음 묶음이 잇는다.
			return nil
		}
		done = true
		return tx.Model(&userReplayRow{}).
			Where("user_id = ? AND recording_id = ? AND state = ? AND purged = ?", userID, recordingID, TeamReplayDeleted, false).
			UpdateColumn("purged", true).Error
	})
	if err != nil {
		return 0, false, err
	}
	return deleted, done, nil
}

// dropOrphanedPersonalReplays 는 탈퇴한 계정의 녹화 행을 지운다(구간을 다 지운 것만). 남았으면 true 다.
func (s *GormStore) dropOrphanedPersonalReplays() bool {
	var orphans []userReplayRow
	if err := s.db.Select("user_id", "recording_id").
		Where("state = ? AND purged = ? AND NOT EXISTS (SELECT 1 FROM users WHERE users.id = user_replays.user_id)", TeamReplayDeleted, true).
		Limit(expiredRowSweepBatch).
		Find(&orphans).Error; err != nil {
		log.Printf("store: 계정이 없어진 개인 녹화 조회 실패: %v", err)
		return false
	}
	byUser := make(map[string][]string)
	for _, row := range orphans {
		byUser[row.UserID] = append(byUser[row.UserID], row.RecordingID)
	}
	for userID, recordingIDs := range byUser {
		if err := s.db.Where("user_id = ? AND recording_id IN ? AND state = ?", userID, recordingIDs, TeamReplayDeleted).
			Delete(&userReplayRow{}).Error; err != nil {
			log.Printf("store: 계정이 없어진 개인 녹화 정리 실패: %v", err)
			return false
		}
	}
	return len(orphans) >= expiredRowSweepBatch
}
