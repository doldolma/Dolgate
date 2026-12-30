import { describe, expect, it, vi } from "vitest";
import type { ActivityLogRecord } from "../models";
import { LogFiles } from "./device.test-support";
import type { TeamActivityItem } from "./log-lines";
import type { OwnLog } from "./vault-log";
import { VaultLogs, type VaultLogsOptions } from "./vault-logs";
import { VaultSet } from "./vault-set";

const AT = "2026-12-30T01:00:00.000Z";
const HERE = { id: "here-id", name: "여기", platform: "darwin" };
const [TEAM, OTHER] = ["00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002"];
const turn = () => new Promise((resolve) => setTimeout(resolve, 0));

function setup(options: Partial<VaultLogsOptions> = {}) {
  let teams = true;
  const vaults = new VaultSet({
    store: { save: () => undefined, remove: () => undefined },
    deviceId: () => HERE.id,
    currentSave: () => ({}),
    teamsEnabled: () => teams,
  });
  for (const [index, id] of [TEAM, OTHER].entries()) {
    vaults.putTeam({ id, name: `팀 ${index}`, role: "member", wrappedTeamDek: null });
    vaults.getTeam(id)!.vault.put("hosts", `팀 호스트 ${index}`, { id: `팀 호스트 ${index}`, kind: "ssh", label: "h" });
  }
  vaults.personal.vault.put("hosts", "내 호스트", { id: "내 호스트", kind: "ssh", label: "h" });
  vaults.personal.vault.put("snippets", "내 스니펫", { id: "내 스니펫" });
  const files = new LogFiles();
  const logs = new VaultLogs({ vaults, device: HERE, queueBytes: 1024 * 1024, ...options });
  logs.open(files);
  const queued = (vaultId: string) => ((files.files.get(vaultId)?.own as OwnLog | undefined)?.queue ?? []).map(({ body }) => body.record.id);
  return { vaults, logs, files, queued, setTeams: (on: boolean) => (teams = on) };
}

const record = (id: string, metadata: Record<string, unknown> | null = null, over: Partial<ActivityLogRecord> = {}): ActivityLogRecord => ({
  id,
  level: "info",
  category: "audit",
  message: id,
  metadata,
  createdAt: AT,
  ...over,
});
const session = (id: string, hostId: string, status: string) => record(id, { hostId, status }, { kind: "session-lifecycle" });
const enable = (vaults: VaultSet, excludedDeviceIds: string[] = [], enabled = true) => vaults.personal.settings.setHistory({ enabled, excludedDeviceIds });

describe("계정의 로그 — 어느 볼트의 일인가", () => {
  it("적어 둔 볼트가 먼저고, 없으면 가리키는 것이 든 볼트다", async () => {
    const { vaults, logs, queued } = setup();
    enable(vaults);
    vaults.getTeam(OTHER)!.vault.put("snippets", "팀 스니펫", { id: "팀 스니펫" });
    logs.note(record("팀 호스트", { hostId: "팀 호스트 0" }));
    logs.note(record("지운 호스트", { hostId: "없음", vaultId: TEAM }));
    logs.note(record("팀으로 복사", { hostId: "내 호스트", sourceVaultId: "personal", targetVaultId: TEAM }));
    logs.note(record("팀에서 복사", { sourceVaultId: OTHER, targetVaultId: "personal" }));
    logs.note(record("스니펫", { snippetId: "팀 스니펫" }));
    logs.note(record("내 호스트", { hostId: "내 호스트" }));
    logs.note(record("모르는 볼트", { vaultId: "모름", hostId: "없음" }));
    logs.note(record("계정", null));
    await turn();
    expect(queued(TEAM)).toEqual(["팀 호스트", "지운 호스트", "팀으로 복사"]);
    expect(queued(OTHER)).toEqual(["팀에서 복사", "스니펫"]);
    expect(queued("personal")).toEqual(["내 호스트", "모르는 볼트", "계정"]);
  });

  it("팀에 관한 일은 개인 로그에 올리지 않고, 내 자격 증명 일은 어디에도 올리지 않는다", async () => {
    const { vaults, logs, queued } = setup();
    enable(vaults);
    logs.note(record("팀 만듦", { vaultId: TEAM }, { messageKey: "teams.created" }));
    logs.note(record("팀 나감", { vaultId: "없는 팀" }, { messageKey: "teams.left" }));
    logs.note(record("녹화 잘림", { hostId: "없음" }, { messageKey: "teamReplay.truncated" }));
    for (const messageKey of ["teams.myCredentialsSaved", "teams.myCredentialsCleared"]) logs.note(record(messageKey, { hostId: "팀 호스트 0" }, { messageKey }));
    await turn();
    expect([queued(TEAM), queued("personal")]).toEqual([["팀 만듦"], []]);
  });

  it("붙는 중인 접속은 남기지 않고, 시작한 볼트에 끝도 남긴다 — 그 사이 팀을 감춰도", async () => {
    const { vaults, logs, queued, setTeams } = setup();
    enable(vaults);
    logs.note(session("팀 접속", "팀 호스트 0", "connecting"));
    logs.note(session("팀 접속", "팀 호스트 0", "connected"));
    logs.note(session("내 접속", "내 호스트", "connected"));
    setTeams(false);
    vaults.getTeam(TEAM)!.vault.put("hosts", "내 호스트", { id: "내 호스트", kind: "ssh", label: "옮김" });
    logs.note(session("팀 접속", "팀 호스트 0", "closed"));
    logs.note(session("내 접속", "내 호스트", "closed"));
    await turn();
    expect(queued(TEAM)).toEqual(["팀 접속", "팀 접속"]);
    expect(queued("personal")).toEqual(["내 접속", "내 접속"]);
  });

  it("에이전트의 작업은 시작과 끝이 다른 기록이어도 같은 볼트에 남는다", async () => {
    const { logs, queued, setTeams } = setup();
    logs.note(record("받음", { hostId: "팀 호스트 0", operationId: "작업", operationPhase: "start" }));
    setTeams(false);
    logs.note(record("끝남", { hostId: "팀 호스트 0", operationId: "작업", operationPhase: "end" }));
    logs.note(record("다른 작업", { hostId: "팀 호스트 0", operationId: "작업", operationPhase: "end" }));
    await turn();
    expect(queued(TEAM)).toEqual(["받음", "끝남"]);
  });

  it("볼트를 알고 남기면 그 볼트다", async () => {
    const { logs, queued } = setup();
    logs.note(session("폰 접속", "지워진 호스트", "closed"), TEAM);
    await turn();
    expect(queued(TEAM)).toEqual(["폰 접속"]);
  });

  it("개인 줄에는 이 기기와 로컬 터미널의 컴퓨터 이름을 싣고, 팀 줄에는 싣지 않는다", async () => {
    const { vaults, logs, files } = setup();
    enable(vaults);
    logs.note(session("로컬", "local-terminal", "connected"));
    logs.note(record("이름 있음", { hostId: "local-terminal", localHostname: "그때 이름" }));
    logs.note(session("팀", "팀 호스트 0", "connected"));
    await turn();
    const bodies = (vaultId: string) => files.files.get(vaultId)!.own!.queue.map(({ body }) => body);
    expect(bodies("personal")).toMatchObject([
      { v: 1, phase: "start", device: HERE, record: { metadata: { localHostname: "여기" } } },
      { device: HERE, record: { metadata: { localHostname: "그때 이름" } } },
    ]);
    expect(bodies(TEAM)[0]).not.toHaveProperty("device");
    expect(bodies(TEAM)[0]).not.toHaveProperty("client");
  });

  it("폰은 개인 로그를 다루지 않고, 팀 줄에 폰이라고 적는다", async () => {
    const { vaults, logs, files } = setup({ device: undefined, client: "mobile" });
    enable(vaults);
    logs.note(session("내 접속", "내 호스트", "connected"));
    logs.note(session("팀 접속", "팀 호스트 0", "connected"));
    await turn();
    expect(logs.link("personal")).toBeNull();
    expect([...files.files.keys()]).toEqual([TEAM]);
    expect(files.files.get(TEAM)!.own!.queue[0].body).toMatchObject({ client: "mobile", phase: "start" });
  });
});

describe("계정의 로그 — 개인 로그 켜고 끄기", () => {
  it("켜기 전에는 이 기기에만 남고, 켜면 그 뒤의 일을 올린다", async () => {
    const { vaults, logs, queued } = setup();
    logs.note(record("끈 때", null));
    expect(logs.link("personal")).toBeNull();
    enable(vaults);
    logs.note(record("켠 때", null));
    await turn();
    expect(queued("personal")).toEqual(["켠 때"]);
    expect(logs.link("personal")).toMatchObject({ send: true, follow: true });
    expect(logs.link(TEAM)).toMatchObject({ send: true, follow: false });
  });

  it("이 기기만 빼면 올리던 것을 버리되 다른 기기의 것은 받는다", async () => {
    const { vaults, logs, queued } = setup();
    enable(vaults);
    logs.note(record("올리려던 일", null));
    enable(vaults, [HERE.id]);
    logs.note(record("뺀 뒤의 일", null));
    await turn();
    expect(queued("personal")).toEqual([]);
    expect(logs.sendsPersonal).toBe(false);
    expect(logs.link("personal")).toMatchObject({ send: false, follow: true });
  });

  it("계정에서 끄면 받은 것도 지운다", async () => {
    const { vaults, logs, files } = setup();
    enable(vaults);
    logs.link("personal")!.log.receive([other(1, "저기 일")], true);
    enable(vaults, [], false);
    expect(logs.withOthers([record("내 일")])).toEqual([record("내 일")]);
    logs.close();
    expect(files.files.get("personal")!.received).toMatchObject({ to: 0, lines: [], devices: {} });
  });

  it("로그아웃하면 받은 것만 지우고, 다시 로그인해도 안 올린 줄이 있다", async () => {
    const { vaults, logs, files, queued } = setup();
    enable(vaults);
    logs.note(record("못 올린 일", null));
    logs.link("personal")!.log.receive([other(1, "저기 일")], true);
    logs.close({ forgetReceived: true });
    vaults.clear();
    expect(queued("personal")).toEqual(["못 올린 일"]);
    expect(files.files.get("personal")).not.toHaveProperty("received");
    logs.open(files);
    // 설정을 아직 못 받았다 — 껐다고 여겨 버리면 안 된다.
    await turn();
    expect(queued("personal")).toEqual(["못 올린 일"]);
    enable(vaults);
    expect(logs.link("personal")!.log.hasQueued).toBe(true);
  });

  it("다른 계정의 로그를 열면 앞 계정의 것은 저장해 두고, 섞이지 않는다", async () => {
    const { vaults, logs, files, queued } = setup();
    enable(vaults);
    logs.note(session("앞 계정의 접속", "팀 호스트 0", "connected"));
    logs.note(record("앞 계정의 일", null));
    logs.link("personal")!.log.receive([other(1, "앞 계정의 저기 일")], true);
    const mine = new LogFiles();
    logs.open(mine);
    expect([queued(TEAM), queued("personal"), files.files.get("personal")!.received!.to]).toEqual([["앞 계정의 접속"], ["앞 계정의 일"], 1]);
    expect(logs.withOthers([])).toEqual([]);
    expect(logs.hasQueued).toBe(false);
    // 앞 계정에서 시작한 접속의 끝은 이 계정에서 다시 찾는다.
    logs.note(session("앞 계정의 접속", "내 호스트", "closed"));
    await turn();
    expect([...mine.files.keys()]).toEqual(["personal"]);
    expect(queued(TEAM)).toEqual(["앞 계정의 접속"]);
  });

  it("닫혀 있으면 아무것도 하지 않는다", () => {
    const { vaults, logs, files } = setup();
    logs.close();
    enable(vaults);
    logs.note(record("닫힌 때", { hostId: "팀 호스트 0" }));
    expect([files.files.size, logs.link(TEAM), logs.link("personal"), logs.hasQueued]).toEqual([0, null, null, false]);
  });
});

/** 다른 기기가 남긴 줄. */
function other(seq: number, id: string, metadata: Record<string, unknown> | null = null, over: Partial<ActivityLogRecord> = {}): TeamActivityItem {
  return {
    seq,
    id: `줄-${seq}`,
    source: "app",
    authorUserId: "나",
    authorEmail: "me@example.com",
    createdAt: AT,
    receivedAt: AT,
    activity: { v: 1, device: { id: "there-id", name: "저기" }, record: record(id, metadata, over) },
    memberChange: null,
    unreadable: null,
  };
}

describe("계정의 로그 — 화면에 보일 개인 기록", () => {
  it("이 기기의 기록에 다른 기기의 것을 더하고, 같은 일이면 이 기기의 것이다", () => {
    const { vaults, logs } = setup();
    enable(vaults);
    const { log } = logs.link("personal")!;
    log.receive([other(1, "저기 일"), other(2, "겹친 일", { from: "저기" }), { ...other(3, "못 푸는 줄"), activity: null, unreadable: "broken" }], true);
    expect(logs.withOthers([record("겹친 일", { from: "여기" }), record("내 일")])).toEqual([
      { ...record("겹친 일", { from: "여기" }), deviceName: "여기" },
      { ...record("내 일"), deviceName: "여기" },
      { ...record("저기 일"), deviceName: "저기" },
    ]);
    expect(logs.devices()).toEqual({ "there-id": { name: "저기", platform: null, lastSeenAt: AT } });
  });

  it("같은 일의 시작과 끝은 나중 줄 하나로 보인다", () => {
    const { vaults, logs } = setup();
    enable(vaults);
    const { log } = logs.link("personal")!;
    const step = (seq: number, status: string) => other(seq, "저기 접속", { status }, { kind: "session-lifecycle" });
    log.receive([step(1, "connected"), step(2, "closed")], true);
    expect(logs.withOthers([])).toMatchObject([{ id: "저기 접속", metadata: { status: "closed" } }]);
  });

  it("다른 기기의 접속은 서버에 올라온 녹화가 있어야 다시 볼 수 있다", () => {
    const { vaults, logs } = setup();
    enable(vaults);
    const { log } = logs.link("personal")!;
    const ids = [1, 2, 3, 4].map((index) => `00000000-0000-4000-8000-00000000000${index}`);
    log.receive(ids.map((recordingId, index) => other(index + 1, `접속 ${index}`, { recordingId, hasReplay: true }, { kind: "session-lifecycle" })), true);
    const found = (id: string, state: "ended" | "deleted", segmentCount: number) => ({ recordingId: id, state, segmentCount, authorEmail: "", viewable: true });
    log.noteReplays(ids, [found(ids[0], "ended", 3), found(ids[1], "ended", 0), found(ids[2], "deleted", 3)], 1);
    const shown = new Map(logs.withOthers([]).map(({ id, metadata }) => [id, metadata]));
    expect([0, 1, 2, 3].map((index) => shown.get(`접속 ${index}`)!.hasReplay)).toEqual([true, false, false, false]);
    expect(shown.get("접속 0")).toMatchObject({ replaySource: "personal" });
  });

  it("로컬 터미널은 어느 컴퓨터의 것인지 적는다 — 이름을 싣지 않은 옛 줄도", () => {
    const { vaults, logs } = setup();
    const mine = record("내 로컬", { hostId: "local-terminal" });
    expect(logs.withOthers([mine])[0].metadata).toEqual({ hostId: "local-terminal", localHostname: "여기" });
    enable(vaults);
    logs.link("personal")!.log.receive([other(1, "저기 로컬", { hostId: "local-terminal", localHostname: " " })], true);
    expect(logs.withOthers([])[0].metadata).toEqual({ hostId: "local-terminal", localHostname: "저기" });
  });

  it("기록을 지우면 다른 기기의 것도 사라지고, 지우기 전의 것은 다시 받지 않는다", () => {
    const { vaults, logs } = setup();
    enable(vaults);
    const { log } = logs.link("personal")!;
    log.receive([other(1, "옛일")], true);
    logs.clearPersonal("2026-12-30T02:00:00.000Z");
    log.receive([other(2, "늦게 온 옛일"), other(3, "새 일", null, { createdAt: "2026-12-30T03:00:00.000Z" })], true);
    expect(logs.withOthers([]).map(({ id }) => id)).toEqual(["새 일"]);
  });
});

describe("계정의 로그 — 저장", () => {
  it("잇따라 바뀌면 한 번만 저장하고, 닫을 때는 바로 저장한다", async () => {
    const { logs, files, queued } = setup();
    for (let index = 0; index < 50; index += 1) logs.note(record(`일 ${index}`, { hostId: "팀 호스트 0" }));
    expect(files.saves).toBe(0);
    await turn();
    expect([files.saves, queued(TEAM).length]).toEqual([1, 50]);
    logs.note(record("마지막", { hostId: "팀 호스트 0" }));
    logs.close();
    expect(queued(TEAM)).toHaveLength(51);
  });

  it("받은 줄은 잇따라 받는 동안 모았다가 한 번 저장하고 한 번 알린다", () => {
    vi.useFakeTimers();
    try {
      const { vaults, logs, files } = setup();
      enable(vaults);
      const told: string[] = [];
      logs.onChange((vaultId, part) => told.push(`${vaultId} ${part}`));
      const { log } = logs.link("personal")!;
      for (let seq = 1; seq <= 5; seq += 1) log.receive([other(seq, `일 ${seq}`)], true);
      expect([files.saves, told]).toEqual([0, []]);
      vi.advanceTimersByTime(1_000);
      expect([files.saves, told]).toEqual([1, ["personal received"]]);
      expect(files.files.get("personal")!.received!.lines).toHaveLength(5);
      log.receive([other(6, "일 6")], true);
      vi.advanceTimersByTime(1_000);
      expect(told).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("빠진 팀의 로그는 지우고, 없는 볼트의 남은 파일도 치운다", async () => {
    const { logs, files } = setup();
    logs.note(record("일", { hostId: "팀 호스트 0" }));
    logs.note(record("일", { hostId: "팀 호스트 1" }));
    await turn();
    logs.note(record("한 일 더", { hostId: "팀 호스트 0" }));
    logs.forget(TEAM);
    await turn();
    expect([...files.files.keys()]).toEqual([OTHER]);
    logs.keepOnly(new Set(["personal"]));
    expect([...files.files.keys()]).toEqual([]);
  });

  it("빠진 팀에서 시작한 접속이 끝나도 그 팀의 로그를 되살리지 않는다. 다른 팀에서 시작한 것은 그대로다", async () => {
    const { vaults, logs, files, queued } = setup();
    logs.note(session("빠진 팀 접속", "팀 호스트 0", "connected"));
    logs.note(session("남은 팀 접속", "팀 호스트 1", "connected"));
    await turn();
    vaults.removeTeam(TEAM);
    logs.forget(TEAM);
    vaults.getTeam(OTHER)!.vault.put("hosts", "팀 호스트 1", null);
    logs.note(session("빠진 팀 접속", "팀 호스트 0", "closed"));
    logs.note(session("남은 팀 접속", "팀 호스트 1", "closed"));
    await turn();
    expect([...files.files.keys()]).toEqual([OTHER]);
    expect(queued(OTHER)).toEqual(["남은 팀 접속", "남은 팀 접속"]);
  });

  it("그만 듣겠다고 하면 알리지 않는다", async () => {
    const { logs } = setup();
    const told: string[] = [];
    const stop = logs.onChange((vaultId) => told.push(vaultId));
    logs.note(record("일", { hostId: "팀 호스트 0" }));
    await turn();
    stop();
    logs.note(record("일 더", { hostId: "팀 호스트 0" }));
    await turn();
    expect(told).toEqual([TEAM]);
  });
});
