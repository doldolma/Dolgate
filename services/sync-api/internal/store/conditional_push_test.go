package store

import (
	"context"
	"sync"
	"testing"
	"time"

	syncmodel "dolssh/services/sync-api/internal/sync"
)

// "이 판을 보고 고쳤다"(Record.BaseUpdatedAt) — 그 사이 다른 기기가 고쳤으면 쓰지 않는다. 보내지 않는 옛 앱은 예전처럼
// 나중에 쓴 것이 이긴다. 개인 볼트·팀 볼트·팀의 내 칸이 같다.

type conditionalPush struct {
	name string
	push func(records ...syncmodel.Record) int64
	read func() map[string]syncmodel.Record
}

func conditionalPushes(t *testing.T, store *GormStore) []conditionalPush {
	t.Helper()
	ctx := context.Background()
	user := createTeamTestUser(t, store, "conditional@example.com", true)
	teamID := createTestTeam(t, store, user, "팀")
	must := func(revision int64, err error) int64 {
		t.Helper()
		if err != nil {
			t.Fatalf("push error = %v", err)
		}
		return revision
	}
	byID := func(payload syncmodel.Payload, err error) map[string]syncmodel.Record {
		t.Helper()
		if err != nil {
			t.Fatalf("read error = %v", err)
		}
		records := map[string]syncmodel.Record{}
		for _, record := range payload["hosts"] {
			records[record.ID] = record
		}
		return records
	}
	return []conditionalPush{
		{
			name: "개인 볼트",
			push: func(records ...syncmodel.Record) int64 {
				return must(store.ApplyPushRecords(ctx, user.ID, syncmodel.Payload{"hosts": records}, VaultPushFence{Epoch: user.VaultEpoch, Version: 2}))
			},
			read: func() map[string]syncmodel.Record {
				_, payload, err := store.GetSyncSnapshot(ctx, user.ID)
				return byID(payload, err)
			},
		},
		{
			name: "팀 볼트",
			push: func(records ...syncmodel.Record) int64 {
				return must(store.ApplyTeamPushRecords(ctx, teamID, user.ID, syncmodel.Payload{"hosts": records}))
			},
			read: func() map[string]syncmodel.Record {
				_, payload, err := store.GetTeamSyncSnapshot(ctx, teamID, user.ID)
				return byID(payload, err)
			},
		},
		{
			name: "팀의 내 칸",
			push: func(records ...syncmodel.Record) int64 {
				return must(store.ApplyTeamPrivateRecords(ctx, teamID, user.ID, syncmodel.Payload{"hosts": records}, user.VaultEpoch))
			},
			read: func() map[string]syncmodel.Record {
				_, payload, err := store.GetTeamPrivateSnapshot(ctx, teamID, user.ID)
				return byID(payload, err)
			},
		},
	}
}

// onto 는 base 판을 보고 고친 레코드다. nil 이면 옛 앱처럼 아무 말도 하지 않는다.
func onto(record syncmodel.Record, base *string) syncmodel.Record {
	record.BaseUpdatedAt = base
	return record
}

func TestPushOntoAnOlderVersionIsNotWritten(t *testing.T) {
	for _, tc := range storeTestCases() {
		t.Run(tc.name, func(t *testing.T) {
			for _, vault := range conditionalPushes(t, tc.open(t)) {
				t.Run(vault.name, func(t *testing.T) {
					start := time.Now().UTC().Add(-time.Hour)
					none := ""
					want := func(what string, revision int64, wantRevision int64, id string, wantPayload string) {
						t.Helper()
						if got := vault.read()[id].EncryptedPayload; revision != wantRevision || got != wantPayload {
							t.Fatalf("%s: revision = %d, %s = %q, want %d, %q", what, revision, id, got, wantRevision, wantPayload)
						}
					}

					first := vault.push(onto(teamTestRecord("h1", "하나", start, false), &none))
					want("서버에 없던 것", first, first, "h1", "하나")
					seen := vault.read()["h1"].UpdatedAt

					second := vault.push(onto(teamTestRecord("h1", "둘", start.Add(time.Minute), false), &seen))
					want("본 판이 지금 판이다", second, first+1, "h1", "둘")

					late := vault.push(onto(teamTestRecord("h1", "늦은 것", start.Add(2*time.Minute), false), &seen))
					want("그 사이 바뀌었다 — 시각이 나중이어도 쓰지 않는다", late, second, "h1", "둘")

					created := vault.push(onto(teamTestRecord("h1", "새것", start.Add(3*time.Minute), false), &none))
					want("없던 것으로 알았는데 있다", created, second, "h1", "둘")

					gone := vault.push(onto(teamTestRecord("h1", "", start.Add(4*time.Minute), true), &seen))
					want("지움도 같다", gone, second, "h1", "둘")

					// 여러 개를 올리면 어긋난 것만 빠진다.
					now := vault.read()["h1"].UpdatedAt
					mixed := vault.push(
						onto(teamTestRecord("h1", "셋", start.Add(5*time.Minute), false), &now),
						onto(teamTestRecord("h2", "새것", start, false), &none),
					)
					want("맞는 것", mixed, second+1, "h1", "셋")
					again := vault.push(
						onto(teamTestRecord("h1", "넷", start.Add(6*time.Minute), false), &now),
						onto(teamTestRecord("h3", "새것", start, false), &none),
					)
					want("어긋난 것은 빠지고", again, mixed+1, "h1", "셋")
					want("맞는 것은 들어간다", again, mixed+1, "h3", "새것")

					// 답을 못 받아 같은 것을 다시 올렸다. 이미 들어가 있어 바뀌는 것이 없다.
					retry := vault.push(onto(teamTestRecord("h3", "새것", start, false), &none))
					want("다시 올린 것", retry, again, "h3", "새것")

					// 말하지 않는 옛 앱은 나중에 쓴 것이 이긴다.
					old := vault.push(teamTestRecord("h1", "옛 앱", start.Add(7*time.Minute), false))
					want("옛 앱", old, again+1, "h1", "옛 앱")
					older := vault.push(teamTestRecord("h1", "더 옛것", start, false))
					want("옛 앱의 늦게 온 옛것", older, old, "h1", "옛 앱")
				})
			}
		})
	}
}

// 두 기기가 같은 판을 보고 한꺼번에 올리면 하나만 들어간다. 다른 하나는 받아서 합친 뒤 다시 올린다.
func TestConcurrentPushesOntoTheSameVersionKeepOnlyOne(t *testing.T) {
	for _, tc := range storeTestCases() {
		t.Run(tc.name, func(t *testing.T) {
			for _, vault := range conditionalPushes(t, tc.open(t)) {
				t.Run(vault.name, func(t *testing.T) {
					start := time.Now().UTC().Add(-time.Hour)
					first := vault.push(teamTestRecord("h1", "처음", start, false))
					for round := int64(1); round <= 10; round += 1 {
						seen := vault.read()["h1"].UpdatedAt
						at := start.Add(time.Duration(round) * time.Minute)
						revisions := make([]int64, 2)
						var wait sync.WaitGroup
						for device, payload := range []string{"맥", "폰"} {
							wait.Add(1)
							go func() {
								defer wait.Done()
								revisions[device] = vault.push(onto(teamTestRecord("h1", payload, at, false), &seen))
							}()
						}
						wait.Wait()
						if last := max(revisions[0], revisions[1]); last != first+round {
							t.Fatalf("round %d: revisions = %v, want the last %d", round, revisions, first+round)
						}
					}
				})
			}
		})
	}
}
