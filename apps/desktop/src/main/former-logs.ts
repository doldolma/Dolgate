/*
 * 옛 앱(1.10.1 까지)이 따로 두던 로그를 옮긴다 — 아직 안 올린 줄, 기록을 지운 때, 예전 기록을 어디까지 올렸나. 받아 둔 다른 기기의 줄은
 * 옮기지 않는다. 서버에서 다시 받는다.
 */
import { readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { PERSONAL_VAULT_ID, type LogStore, type OwnLog } from "@shared";

/** 옛 대기열의 줄. */
interface FormerLine {
  eventId: string;
  createdAt: string;
  body: OwnLog["queue"][number]["body"];
}
interface FormerQueue {
  teams?: Record<string, FormerLine[]>;
}
/** 예전 것을 어디까지 올렸나. cursor 는 마지막으로 올린 기록의 자리다. */
interface FormerProgress {
  epoch: number;
  deviceId: string;
  cursor?: string | null;
  done: boolean;
}

/** 이 계정의 기록 폴더에 있는 옛 로그를 store 로 옮긴다. 예전 녹화를 다 올린 세대를 돌려준다. */
export function adoptFormerLogs(historyDirectory: string, store: LogStore, deviceId: string): number | null {
  const files = {
    teams: path.join(historyDirectory, "team-history", "events-outbox.json"),
    personal: path.join(historyDirectory, "personal-history", "events-outbox.json"),
    received: path.join(historyDirectory, "personal-history", "remote-events.json"),
    progress: path.join(historyDirectory, "personal-history", "backfill.json"),
  };
  const queues = { ...read<FormerQueue>(files.teams)?.teams, ...read<FormerQueue>(files.personal)?.teams };
  const clearedAt = read<{ clearedAt?: string | null }>(files.received)?.clearedAt ?? null;
  const progress = read<{ logs?: FormerProgress | null; replays?: FormerProgress | null }>(files.progress);
  const mine = (former?: FormerProgress | null) => (former?.deviceId === deviceId ? former : null);
  const logs = mine(progress?.logs);
  const personal: Partial<OwnLog> = {
    ...(clearedAt && { clearedAt }),
    ...(logs && { shared: { epoch: logs.epoch, through: logs.cursor ?? "", done: logs.done } }),
  };
  for (const vaultId of new Set([...Object.keys(queues), ...(Object.keys(personal).length > 0 ? [PERSONAL_VAULT_ID] : [])])) {
    const own: OwnLog = { queue: [], shared: null, clearedAt: null, ...store.load(vaultId)?.own };
    const known = new Set(own.queue.map(({ id }) => id));
    const lines = (queues[vaultId] ?? []).map(({ eventId: id, createdAt, body }) => ({ id, createdAt, body }));
    store.save(vaultId, "own", {
      ...own,
      ...(vaultId === PERSONAL_VAULT_ID && personal),
      queue: [...own.queue, ...lines.filter(({ id }) => !known.has(id))],
    });
  }
  Object.values(files).forEach((file) => rmSync(file, { force: true }));
  const replays = mine(progress?.replays);
  return replays?.done ? replays.epoch : null;
}

function read<T>(file: string): T | null {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return null;
  }
}
