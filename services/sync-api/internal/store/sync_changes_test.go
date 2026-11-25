package store

import (
	"context"
	"errors"
	"sort"
	"testing"
	"time"

	"gorm.io/gorm"

	syncmodel "dolssh/services/sync-api/internal/sync"
)

// 바뀐 것만 받기(GetSyncChanges·GetTeamSyncChanges) — since 뒤에 쓴 줄만 오고, 그렇게 줄 수 없으면 통째로 온다.

func changesInt64(value int64) *int64 {
	return &value
}

// changeIDs 는 답에 실린 레코드를 "종류:id"(지운 표시면 "(지움)")로 정렬해 준다.
func changeIDs(payload syncmodel.Payload) []string {
	ids := []string{}
	for kind, records := range payload {
		for _, record := range records {
			label := string(kind) + ":" + record.ID
			if record.DeletedAt != nil {
				label += "(지움)"
			}
			ids = append(ids, label)
		}
	}
	sort.Strings(ids)
	return ids
}

func requireChanges(t *testing.T, what string, got SyncChanges, wantRevision int64, wantFull bool, wantIDs ...string) {
	t.Helper()
	if wantIDs == nil {
		wantIDs = []string{}
	}
	ids := changeIDs(got.Payload)
	if got.Revision != wantRevision || got.Full != wantFull || len(ids) != len(wantIDs) {
		t.Fatalf("%s = {revision %d, full %v, %v}, want {revision %d, full %v, %v}", what, got.Revision, got.Full, ids, wantRevision, wantFull, wantIDs)
	}
	for index := range ids {
		if ids[index] != wantIDs[index] {
			t.Fatalf("%s records = %v, want %v", what, ids, wantIDs)
		}
	}
}

func TestSyncChangesGiveOnlyWhatChangedSince(t *testing.T) {
	for _, tc := range storeTestCases() {
		t.Run(tc.name, func(t *testing.T) {
			store := tc.open(t)
			ctx := context.Background()
			user := createTeamTestUser(t, store, "changes@example.com", true)
			fence := VaultPushFence{Epoch: user.VaultEpoch, Version: 2}
			epoch := changesInt64(user.VaultEpoch)
			base := time.Now().UTC().Add(-time.Hour)

			first, err := store.ApplyPushRecords(ctx, user.ID, syncmodel.Payload{
				"hosts": {
					teamTestRecord("h1", "one", base, false),
					teamTestRecord("h2", "two", base, false),
					teamTestRecord("h3", "three", base.Add(time.Minute), false),
				},
				"groups": {teamTestRecord("g1", "group", base, false)},
			}, fence)
			if err != nil {
				t.Fatalf("first push error = %v", err)
			}

			full, err := store.GetSyncChanges(ctx, user.ID, nil, epoch)
			if err != nil {
				t.Fatalf("GetSyncChanges(no since) error = %v", err)
			}
			requireChanges(t, "no since", full, first, true, "groups:g1", "hosts:h1", "hosts:h2", "hosts:h3")

			same, err := store.GetSyncChanges(ctx, user.ID, changesInt64(first), epoch)
			if err != nil {
				t.Fatalf("GetSyncChanges(same) error = %v", err)
			}
			requireChanges(t, "since == revision", same, first, false)

			// 고침 하나, 지움 하나, 시각에 지는 쓰기 하나(서버 것이 더 새것 — 안 쓰인다).
			second, err := store.ApplyPushRecords(ctx, user.ID, syncmodel.Payload{
				"hosts": {
					teamTestRecord("h1", "one-edited", base.Add(2*time.Minute), false),
					teamTestRecord("h2", "", base.Add(2*time.Minute), true),
					teamTestRecord("h3", "three-older", base, false),
				},
			}, fence)
			if err != nil {
				t.Fatalf("second push error = %v", err)
			}
			if second != first+1 {
				t.Fatalf("second revision = %d, want %d", second, first+1)
			}

			delta, err := store.GetSyncChanges(ctx, user.ID, changesInt64(first), epoch)
			if err != nil {
				t.Fatalf("GetSyncChanges(delta) error = %v", err)
			}
			requireChanges(t, "since first", delta, second, false, "hosts:h1", "hosts:h2(지움)")
			if got := delta.Payload["hosts"]; got[0].ID == "h1" && got[0].EncryptedPayload != "one-edited" ||
				got[1].ID == "h1" && got[1].EncryptedPayload != "one-edited" {
				t.Fatalf("delta h1 payload = %+v, want the edited one", got)
			}

			// 같은 내용을 다시 올리면 바뀐 것이 아니다 — 리비전도, 받기도 그대로.
			again, err := store.ApplyPushRecords(ctx, user.ID, syncmodel.Payload{
				"hosts": {teamTestRecord("h1", "one-edited", base.Add(2*time.Minute), false)},
			}, fence)
			if err != nil {
				t.Fatalf("re-push error = %v", err)
			}
			if again != second {
				t.Fatalf("re-push revision = %d, want %d", again, second)
			}
			unchanged, err := store.GetSyncChanges(ctx, user.ID, changesInt64(second), epoch)
			if err != nil {
				t.Fatalf("GetSyncChanges(after re-push) error = %v", err)
			}
			requireChanges(t, "after same-content re-push", unchanged, second, false)

			// 바뀐 것만 줄 수 없는 since·epoch 은 통째로.
			all := []string{"groups:g1", "hosts:h1", "hosts:h2(지움)", "hosts:h3"}
			for _, bad := range []struct {
				name  string
				since *int64
				epoch *int64
			}{
				{"since ahead of the server", changesInt64(second + 5), epoch},
				{"negative since", changesInt64(-1), epoch},
				{"no epoch", changesInt64(first), nil},
				{"other epoch", changesInt64(first), changesInt64(user.VaultEpoch + 1)},
			} {
				got, err := store.GetSyncChanges(ctx, user.ID, bad.since, bad.epoch)
				if err != nil {
					t.Fatalf("GetSyncChanges(%s) error = %v", bad.name, err)
				}
				requireChanges(t, bad.name, got, second, true, all...)
			}
		})
	}
}

// oldServerWrite 는 바뀐 것만 받기를 모르는 옛 서버의 쓰기를 흉내 낸다: 줄을 고치거나 넣되 change_revision 은
// 손대지 않고(새 줄은 0), 리비전만 올린다.
func oldServerWrite(t *testing.T, store *GormStore, userID string, record syncmodel.Record) {
	t.Helper()
	row, err := toSyncRecordRow(userID, syncmodel.KindHosts, record)
	if err != nil {
		t.Fatalf("toSyncRecordRow: %v", err)
	}
	var existing []syncRecordRow
	if err := store.db.Where("user_id = ? AND kind = ? AND id = ?", userID, row.Kind, row.ID).Find(&existing).Error; err != nil {
		t.Fatalf("read row: %v", err)
	}
	if len(existing) == 0 {
		if err := store.db.Create(&row).Error; err != nil {
			t.Fatalf("old-server insert: %v", err)
		}
	} else if err := store.db.Model(&syncRecordRow{}).
		Where("user_id = ? AND kind = ? AND id = ?", userID, row.Kind, row.ID).
		UpdateColumns(map[string]any{"encrypted_payload": row.EncryptedPayload, "updated_at": row.UpdatedAt, "deleted_at": row.DeletedAt}).Error; err != nil {
		t.Fatalf("old-server update: %v", err)
	}
	if err := store.db.Model(&userRow{}).Where("id = ?", userID).UpdateColumn("sync_revision", gorm.Expr("sync_revision + 1")).Error; err != nil {
		t.Fatalf("old-server bump: %v", err)
	}
}

func TestSyncChangesGoFullWhenTheRevisionMovedBehindTheServersBack(t *testing.T) {
	for _, tc := range storeTestCases() {
		t.Run(tc.name, func(t *testing.T) {
			store := tc.open(t)
			ctx := context.Background()
			user := createTeamTestUser(t, store, "downgrade@example.com", true)
			fence := VaultPushFence{Epoch: user.VaultEpoch, Version: 2}
			epoch := changesInt64(user.VaultEpoch)
			base := time.Now().UTC().Add(-time.Hour)
			get := func(what string, since int64) SyncChanges {
				t.Helper()
				got, err := store.GetSyncChanges(ctx, user.ID, changesInt64(since), epoch)
				if err != nil {
					t.Fatalf("GetSyncChanges(%s) error = %v", what, err)
				}
				return got
			}

			r1, err := store.ApplyPushRecords(ctx, user.ID, syncmodel.Payload{
				"hosts": {teamTestRecord("h1", "one", base, false), teamTestRecord("h2", "two", base, false)},
			}, fence)
			if err != nil {
				t.Fatalf("first push error = %v", err)
			}

			// 옛 서버가 있던 줄을 지웠다(change_revision 은 옛 값 그대로 남는다).
			oldServerWrite(t, store, user.ID, teamTestRecord("h1", "", base.Add(time.Minute), true))
			requireChanges(t, "after an old-server delete", get("since r1", r1), r1+1, true, "hosts:h1(지움)", "hosts:h2")

			// 바뀐 것이 없는 올리기도 출발점을 다시 잡는다 — 그 전의 since 는 통째, 그 뒤는 바뀐 것만.
			if _, err := store.ApplyPushRecords(ctx, user.ID, syncmodel.Payload{
				"hosts": {teamTestRecord("h2", "two", base, false)},
			}, fence); err != nil {
				t.Fatalf("no-op push error = %v", err)
			}
			requireChanges(t, "since before the restart", get("since r1", r1), r1+1, true, "hosts:h1(지움)", "hosts:h2")
			requireChanges(t, "since the restart", get("since r1+1", r1+1), r1+1, false)

			r3, err := store.ApplyPushRecords(ctx, user.ID, syncmodel.Payload{
				"hosts": {teamTestRecord("h3", "three", base, false)},
			}, fence)
			if err != nil {
				t.Fatalf("third push error = %v", err)
			}
			requireChanges(t, "since the restart after a push", get("since r1+1", r1+1), r3, false, "hosts:h3")

			// 옛 서버가 새 줄을 넣었다(change_revision 0). 다음 올리기가 출발점을 다시 잡는다.
			oldServerWrite(t, store, user.ID, teamTestRecord("h4", "four", base, false))
			requireChanges(t, "after an old-server insert", get("since r3", r3), r3+1, true, "hosts:h1(지움)", "hosts:h2", "hosts:h3", "hosts:h4")
			r5, err := store.ApplyPushRecords(ctx, user.ID, syncmodel.Payload{
				"hosts": {teamTestRecord("h5", "five", base, false)},
			}, fence)
			if err != nil {
				t.Fatalf("fifth push error = %v", err)
			}
			if got := get("since r3", r3); !got.Full {
				t.Fatalf("since before the second restart = %+v, want full", got)
			}
			requireChanges(t, "since the second restart", get("since r3+1", r3+1), r5, false, "hosts:h5")

			// 리비전을 올리지 않고 쓰는 길(UpsertSyncRecords)은 다시 통째로 돌린다.
			if err := store.UpsertSyncRecords(ctx, user.ID, syncmodel.KindHosts, []syncmodel.Record{
				teamTestRecord("h6", "six", base, false),
			}); err != nil {
				t.Fatalf("UpsertSyncRecords error = %v", err)
			}
			if got := get("since r5", r5); !got.Full {
				t.Fatalf("after a write that does not move the revision = %+v, want full", got)
			}
		})
	}
}

// 팀 목록이 바뀌어도 개인 볼트는 그대로다 — 리비전도, 바뀐 것만 받기도.
func TestTouchTeamsRevisionsLeavesPersonalSyncAlone(t *testing.T) {
	for _, tc := range storeTestCases() {
		t.Run(tc.name, func(t *testing.T) {
			store := tc.open(t)
			ctx := context.Background()
			user := createTeamTestUser(t, store, "touch@example.com", true)
			epoch := changesInt64(user.VaultEpoch)
			base := time.Now().UTC().Add(-time.Hour)
			r1, err := store.ApplyPushRecords(ctx, user.ID, syncmodel.Payload{
				"hosts": {teamTestRecord("h1", "one", base, false)},
			}, VaultPushFence{Epoch: user.VaultEpoch, Version: 2})
			if err != nil {
				t.Fatalf("push error = %v", err)
			}
			if err := store.TouchTeamsRevisions(ctx, []string{user.ID}); err != nil {
				t.Fatalf("TouchTeamsRevisions error = %v", err)
			}
			got, err := store.GetSyncChanges(ctx, user.ID, changesInt64(r1), epoch)
			if err != nil {
				t.Fatalf("GetSyncChanges error = %v", err)
			}
			requireChanges(t, "after a teams touch", got, r1, false)
			gate, err := store.GetSyncGate(ctx, user.ID)
			if err != nil || gate.Revision != r1 || gate.TeamsRevision != 1 {
				t.Fatalf("gate = %#v, %v, want personal %d and teams 1", gate, err, r1)
			}
		})
	}
}

func TestSyncChangesAfterVaultResetAreFull(t *testing.T) {
	for _, tc := range storeTestCases() {
		t.Run(tc.name, func(t *testing.T) {
			store := tc.open(t)
			ctx := context.Background()
			user := createTeamTestUser(t, store, "reset@example.com", true)
			base := time.Now().UTC().Add(-time.Hour)
			before, err := store.ApplyPushRecords(ctx, user.ID, syncmodel.Payload{
				"hosts": {teamTestRecord("h1", "old-key", base, false)},
			}, VaultPushFence{Epoch: user.VaultEpoch, Version: 2})
			if err != nil {
				t.Fatalf("push error = %v", err)
			}
			resetEpoch, err := store.ResetUserVault(ctx, user.ID, user.VaultEpoch)
			if err != nil {
				t.Fatalf("ResetUserVault() error = %v", err)
			}
			// 초기화한 기기는 새 세대를 받는다. 새 볼트를 만들기 전에 그 세대와 옛 since 로 물어도 통째여야 한다 —
			// 지운 줄은 표시 없이 사라졌다.
			got, err := store.GetSyncChanges(ctx, user.ID, changesInt64(before), changesInt64(resetEpoch))
			if err != nil {
				t.Fatalf("GetSyncChanges(reset epoch) error = %v", err)
			}
			if !got.Full || len(changeIDs(got.Payload)) != 0 {
				t.Fatalf("right after reset with its epoch = %+v, want a full answer with no records", got)
			}
			// 옛 세대로 물으면 통째(레코드가 지운 표시 없이 사라졌다).
			got, err = store.GetSyncChanges(ctx, user.ID, changesInt64(before), changesInt64(user.VaultEpoch))
			if err != nil {
				t.Fatalf("GetSyncChanges(old epoch) error = %v", err)
			}
			if !got.Full || len(changeIDs(got.Payload)) != 0 {
				t.Fatalf("after reset with the old epoch = %+v, want a full answer with no records", got)
			}

			newEpoch := createTeamTestVault(t, store, user.ID)
			// 새 세대에 옛 since 를 붙여 물어도 통째 — 세대가 시작된 리비전보다 앞이다.
			got, err = store.GetSyncChanges(ctx, user.ID, changesInt64(before), changesInt64(newEpoch))
			if err != nil {
				t.Fatalf("GetSyncChanges(new epoch, old since) error = %v", err)
			}
			if !got.Full {
				t.Fatalf("new epoch with a since from before the reset = %+v, want full", got)
			}
			// 새 세대에서 받은 리비전부터는 바뀐 것만.
			afterVault := got.Revision
			pushed, err := store.ApplyPushRecords(ctx, user.ID, syncmodel.Payload{
				"hosts": {teamTestRecord("h9", "new-key", base, false)},
			}, VaultPushFence{Epoch: newEpoch, Version: 2})
			if err != nil {
				t.Fatalf("push after reset error = %v", err)
			}
			got, err = store.GetSyncChanges(ctx, user.ID, changesInt64(afterVault), changesInt64(newEpoch))
			if err != nil {
				t.Fatalf("GetSyncChanges(new epoch) error = %v", err)
			}
			requireChanges(t, "new epoch since its start", got, pushed, false, "hosts:h9")
		})
	}
}

func TestTeamSyncChangesGiveOnlyWhatChangedSince(t *testing.T) {
	for _, tc := range storeTestCases() {
		t.Run(tc.name, func(t *testing.T) {
			store := tc.open(t)
			ctx := context.Background()
			owner := createTeamTestUser(t, store, "owner@example.com", true)
			viewer := createTeamTestUser(t, store, "viewer@example.com", true)
			outsider := createTeamTestUser(t, store, "outsider@example.com", true)
			teamID := createTestTeam(t, store, owner, "Platform")
			inviteTestMember(t, store, teamID, owner, viewer)
			if err := store.SetTeamMemberRole(ctx, teamID, owner.ID, viewer.ID, TeamRoleViewer); err != nil {
				t.Fatalf("SetTeamMemberRole(viewer) error = %v", err)
			}
			base := time.Now().UTC().Add(-time.Hour)

			first, err := store.ApplyTeamPushRecords(ctx, teamID, owner.ID, syncmodel.Payload{
				"hosts": {teamTestRecord("h1", "one", base, false), teamTestRecord("h2", "two", base, false)},
			})
			if err != nil {
				t.Fatalf("first team push error = %v", err)
			}
			second, err := store.ApplyTeamPushRecords(ctx, teamID, owner.ID, syncmodel.Payload{
				"hosts": {
					teamTestRecord("h1", "one-edited", base.Add(time.Minute), false),
					teamTestRecord("h2", "two-older", base.Add(-time.Minute), false),
				},
				"groups": {teamTestRecord("g1", "", base.Add(time.Minute), true)},
			})
			if err != nil {
				t.Fatalf("second team push error = %v", err)
			}

			// 읽기 전용 멤버도 받는다.
			delta, err := store.GetTeamSyncChanges(ctx, teamID, viewer.ID, changesInt64(first))
			if err != nil {
				t.Fatalf("GetTeamSyncChanges(viewer) error = %v", err)
			}
			requireChanges(t, "team since first", delta, second, false, "groups:g1(지움)", "hosts:h1")
			same, err := store.GetTeamSyncChanges(ctx, teamID, owner.ID, changesInt64(second))
			if err != nil {
				t.Fatalf("GetTeamSyncChanges(same) error = %v", err)
			}
			requireChanges(t, "team since == revision", same, second, false)
			for _, bad := range []*int64{nil, changesInt64(-1), changesInt64(second + 1)} {
				got, err := store.GetTeamSyncChanges(ctx, teamID, owner.ID, bad)
				if err != nil {
					t.Fatalf("GetTeamSyncChanges(bad since) error = %v", err)
				}
				requireChanges(t, "team bad since", got, second, true, "groups:g1(지움)", "hosts:h1", "hosts:h2")
			}

			// 옛 서버가 팀 줄을 고치고 리비전만 올렸다 — 통째로, 다음 올리기가 출발점을 다시 잡으면 그 뒤는 바뀐 것만.
			if err := store.db.Model(&teamSyncRecordRow{}).Where("team_id = ? AND id = ?", teamID, "h2").
				UpdateColumns(map[string]any{"encrypted_payload": "two-by-old-server", "updated_at": base.Add(time.Hour)}).Error; err != nil {
				t.Fatalf("old-server team update: %v", err)
			}
			if err := store.db.Model(&teamRow{}).Where("id = ?", teamID).UpdateColumn("revision", gorm.Expr("revision + 1")).Error; err != nil {
				t.Fatalf("old-server team bump: %v", err)
			}
			got, err := store.GetTeamSyncChanges(ctx, teamID, owner.ID, changesInt64(second))
			if err != nil {
				t.Fatalf("GetTeamSyncChanges(after old server) error = %v", err)
			}
			if !got.Full || got.Revision != second+1 {
				t.Fatalf("team after an old-server write = %+v, want full at %d", got, second+1)
			}
			fourth, err := store.ApplyTeamPushRecords(ctx, teamID, owner.ID, syncmodel.Payload{
				"hosts": {teamTestRecord("h3", "three", base, false)},
			})
			if err != nil {
				t.Fatalf("team push after old server error = %v", err)
			}
			got, err = store.GetTeamSyncChanges(ctx, teamID, owner.ID, changesInt64(second))
			if err != nil {
				t.Fatalf("GetTeamSyncChanges(before restart) error = %v", err)
			}
			if !got.Full {
				t.Fatalf("team since before the restart = %+v, want full", got)
			}
			got, err = store.GetTeamSyncChanges(ctx, teamID, owner.ID, changesInt64(second+1))
			if err != nil {
				t.Fatalf("GetTeamSyncChanges(since restart) error = %v", err)
			}
			requireChanges(t, "team since the restart", got, fourth, false, "hosts:h3")

			// 멤버가 아니면 받지 못한다(팀이 없는 것과 같은 답).
			if _, err := store.GetTeamSyncChanges(ctx, teamID, outsider.ID, changesInt64(first)); !errors.Is(err, ErrTeamNotFound) {
				t.Fatalf("GetTeamSyncChanges(outsider) error = %v, want ErrTeamNotFound", err)
			}
		})
	}
}
