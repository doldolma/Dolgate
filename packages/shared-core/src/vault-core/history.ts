/*
 * 볼트 이력을 쓴다 — 누가, 언제, 무엇을 무엇으로 바꿨나. 볼트의 put 한 곳에서만 부르므로 어느 기기에서 고쳐도 남는다. 보는 것은
 * vault-changes.ts 다.
 *
 * 이력도 볼트의 기록이다(종류 changes). 줄 하나는 한 기기가 기록 하나에 남긴 변경들이고 그 기기만 덧붙인다.
 */
import {
  dropExpiredChanges,
  editedFields,
  withChange,
  type ChangeAuthor,
  type ChangeLog,
  type RecordChange,
} from "../vault-changes";
import { newId } from "./ids";
import type { JsonObject } from "./json-merge";
import { vaultKind, type HistoryKind } from "./kinds";
import type { Vault } from "./vault";

/** 저장 하나. 그 안에서 바뀐 것은 이력에 한 묶음으로 보인다. */
export interface VaultSave {
  set: string;
  by?: ChangeAuthor;
  /** 이력에서 복원한 저장. */
  restore?: true;
}

export interface HistoryOptions {
  /** 이 기기. 줄은 기기마다 따로다. */
  deviceId(): string;
  /** 저장이 시작될 때 누가 하는 어느 저장인지 묻는다. */
  save(): Partial<VaultSave>;
}

/** 이력에 적는 칸만 — 비밀과 이 기기에만 뜻이 있는 것을 뺀다. */
export function recordedContent(kind: HistoryKind, record: JsonObject): JsonObject {
  const { unrecorded = [] } = vaultKind(kind);
  return Object.fromEntries(Object.entries(record).filter(([name]) => !unrecorded.includes(name)));
}

export class HistoryWriter {
  private current: VaultSave | null = null;

  constructor(
    private readonly vault: Vault,
    private readonly options: HistoryOptions,
  ) {}

  /** run 안에서 고친 것을 저장 하나로 묶는다. */
  asOneSave<T>(run: () => T): T {
    if (this.current) {
      return run();
    }
    this.current = { set: newId(), ...this.options.save() };
    try {
      return run();
    } finally {
      this.current = null;
    }
  }

  write(kind: HistoryKind, recordId: string, before: JsonObject | null, after: JsonObject | null, time: string): void {
    const change = this.describe(kind, before, after);
    if (!change) {
      return;
    }
    const deviceId = this.options.deviceId();
    const id = [deviceId, kind, recordId].join(":");
    const line = this.vault.get("changes", id) as ChangeLog | null;
    const changes = withChange(kind, line?.changes ?? [], { ...this.current!, time, ...change });
    this.vault.put("changes", id, changes.length > 0 ? { id, kind, recordId, deviceId, changes } : null);
  }

  /** 새로 만든 것은 적지 않는다. 지운 것을 되살린 것은 누가 했는지 남긴다. */
  private describe(kind: HistoryKind, before: JsonObject | null, after: JsonObject | null): Partial<RecordChange> | null {
    if (!before) {
      return this.current?.restore ? {} : null;
    }
    if (!after) {
      return { deleted: recordedContent(kind, before) };
    }
    const fields = editedFields(kind, recordedContent(kind, before), recordedContent(kind, after));
    return fields && { fields };
  }

  /** 기간이 지난 변경을 치운다. 쓰지 않게 된 기기의 줄도 있어 어느 기기의 것이든 치운다. */
  dropExpired(now: number): void {
    const byRecord = new Map<string, ChangeLog[]>();
    for (const line of this.vault.list("changes") as unknown as ChangeLog[]) {
      const key = `${line.kind}\0${line.recordId}`;
      byRecord.set(key, [...(byRecord.get(key) ?? []), line]);
    }
    this.vault.batch(() => {
      for (const lines of byRecord.values()) {
        const exists = this.vault.get(lines[0].kind, lines[0].recordId) !== null;
        for (const line of dropExpiredChanges(lines, exists, now)) {
          this.vault.put("changes", line.id, line.changes.length > 0 ? line : null, line.updatedAt);
        }
      }
    });
  }
}
