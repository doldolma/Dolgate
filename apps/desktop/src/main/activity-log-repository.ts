import { randomUUID } from "node:crypto";
import type { ActivityLogCategory, ActivityLogLevel, ActivityLogRecord } from "@shared";
import type { ActivityLogMessage } from "./activity-log-message";
import type { LocalHistoryOwner } from "./local-history-scope";
import { getDesktopStateStorage } from "./state-storage";

export class ActivityLogRepository {
  private observer: ((record: ActivityLogRecord) => void) | null = null;

  /** 쓴 기록마다 불린다(팀 기록이 팀 볼트의 활동을 함께 올린다). 기록 쓰기는 이것의 실패와 상관없이 끝난다. */
  setObserver(observer: ((record: ActivityLogRecord) => void) | null): void {
    this.observer = observer;
  }

  private notifyObserver(record: ActivityLogRecord): ActivityLogRecord {
    try {
      this.observer?.(record);
    } catch (error) {
      console.warn('[activity-log] observer failed', error);
    }
    return record;
  }

  activate(owner: LocalHistoryOwner): void {
    getDesktopStateStorage().activateActivityLogScope(owner);
  }

  deactivate(): void {
    getDesktopStateStorage().deactivateActivityLogScope();
  }

  list(): ActivityLogRecord[] {
    return getDesktopStateStorage().listActivityLogs();
  }

  // message 는 logMessage() 로 만든 값을 권장한다 — 그러면 번역 키가 함께 저장돼 나중에
  // 언어를 바꿔도 목록이 현재 언어로 다시 그려진다. 문자열을 그대로 넘기면 그 문구가
  // 기록 당시 언어로 굳는다.
  append(
    level: ActivityLogLevel,
    category: ActivityLogCategory,
    message: string | ActivityLogMessage,
    metadata?: Record<string, unknown> | null
  ): ActivityLogRecord {
    const timestamp = new Date().toISOString();
    const resolved =
      typeof message === 'string'
        ? { message, messageKey: undefined, messageParams: null }
        : message;
    const record: ActivityLogRecord = {
      id: randomUUID(),
      level,
      category,
      kind: 'generic',
      message: resolved.message,
      messageKey: resolved.messageKey,
      messageParams: resolved.messageParams ?? null,
      metadata: metadata ?? null,
      createdAt: timestamp,
      updatedAt: timestamp
    };
    return this.notifyObserver(getDesktopStateStorage().appendActivityLog(record));
  }

  upsert(record: ActivityLogRecord): ActivityLogRecord {
    return this.notifyObserver(getDesktopStateStorage().upsertActivityLog(record));
  }

  /** 줄을 넣거나 고치되 파일에는 그 줄만 덧붙인다(자주 고치는 줄용 — 파일 전체를 다시 쓰지 않는다). */
  upsertAppend(record: ActivityLogRecord): ActivityLogRecord {
    return this.notifyObserver(getDesktopStateStorage().appendActivityLogVersion(record));
  }

  /** 한 종류의 줄만 최근 것부터 limit 개까지. */
  listOfKind(kind: ActivityLogRecord['kind'] & string, limit: number): ActivityLogRecord[] {
    return getDesktopStateStorage().listActivityLogsOfKind(kind, limit);
  }

  /** 여러 줄을 한 번에 고쳐 쓴다(기록 파일은 한 번만 쓴다). */
  upsertMany(records: readonly ActivityLogRecord[]): ActivityLogRecord[] {
    return getDesktopStateStorage().upsertActivityLogs(records).map((record) => this.notifyObserver(record));
  }

  clear(): void {
    getDesktopStateStorage().clearActivityLogs();
  }

  reconcileReplayFlags(existingRecordingIds: ReadonlySet<string>): number {
    return getDesktopStateStorage().reconcileReplayFlags(existingRecordingIds);
  }
}
