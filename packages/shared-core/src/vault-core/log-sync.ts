/*
 * 볼트의 로그를 서버와 맞춘다. 덧붙이기만 하는 것이라 새 줄만 오간다. 스스로 돌지 않는다 — 볼트의 동기화(sync.ts)가 기록을 다 맞춘 뒤에
 * 부르고, 화면이 볼 때 부른다.
 */
import { PERSONAL_HISTORY_OWNER } from "../team-history-crypto";
import { VAULT_EPOCH_HEADER } from "../vault";
import { SyncHttpError, type SyncHttpRequest, type SyncHttpResponse } from "./http";
import { isUuid } from "./ids";
import { isObject } from "./json-merge";
import { openLine, sealLine, type ServerLine, type TeamActivityItem, type TeamActivityQuery, type TeamReplayStatus } from "./log-lines";
import { halveBatches, pushBatchBytes } from "./push-batches";
import { inSlices } from "./slices";
import type { VaultLink } from "./sync";
import { LOG_PAGE_LINES, LOG_PUSH_LINES, type VaultLog } from "./vault-log";
import type { LogLink } from "./vault-logs";

/** 로그가 있는 볼트. */
export interface LoggedVault extends VaultLink {
  log: LogLink;
}

export interface LogSyncOptions {
  serverKey: string;
  /** 개인 볼트 열쇠의 세대. */
  epoch: number | null;
  /** 늘 받아 두는 로그를 받는 간격(ms). */
  pollMs: number;
  send(request: SyncHttpRequest): Promise<SyncHttpResponse>;
  failure(status: number, link: VaultLink): Error;
}

/** 새 로그가 이만큼(쪽)을 넘게 밀렸으면 이어 받지 않고 최신부터 다시 든다. 앞의 것은 볼 때 받는다. */
const CATCH_UP_PAGES = 10;

export class LogSync {
  /** 서버가 로그를 모른다(옛 서버). 다음에 동기화를 켤 때 다시 해 본다. */
  private readonly unknown = new Set<VaultLog>();
  private readonly receiving = new Map<VaultLog, Promise<void>>();
  private readonly followedAt = new Map<VaultLog, number>();

  constructor(private readonly options: LogSyncOptions) {}

  /** 올릴 것을 올리고, 늘 받아 두는 로그면 받는다. isOver 가 참이 되면 거기까지만 한다 — 나머지는 다음에 부를 때 한다. */
  async sync(link: LoggedVault, isOver: () => boolean): Promise<void> {
    if (this.unknown.has(link.log.log)) {
      return;
    }
    if (link.log.send) {
      await this.push(link, isOver);
    }
    if (link.log.follow) {
      await this.follow(link, isOver);
    }
  }

  private async push(link: LoggedVault, isOver: () => boolean): Promise<void> {
    const { serverKey, epoch, failure } = this.options;
    const headers = link.teamId === null ? { [VAULT_EPOCH_HEADER]: String(epoch) } : undefined;
    do {
      const batch = link.log.log.next(pushBatchBytes(serverKey), epoch);
      if (!batch) {
        return;
      }
      const events = await inSlices(batch.items, ({ line }) => sealLine(line, link.keyBase64, ownerOf(link)));
      const { status } = await this.request(link, { method: "POST", path: "/events", headers, body: { events } });
      if (status === 413 && batch.items.length > 1) {
        halveBatches(serverKey, batch.items);
      } else if ((status >= 200 && status < 300) || status === 400 || status === 413) {
        // 받을 수 없다는 줄은 다시 보내도 같다.
        batch.finish();
      } else {
        throw failure(status, link);
      }
    } while (!isOver());
  }

  private async follow(link: LoggedVault, isOver: () => boolean): Promise<void> {
    const { log } = link.log;
    const now = Date.now();
    if (log.full && now - (this.followedAt.get(log) ?? 0) < this.options.pollMs) {
      return;
    }
    await this.receive(link);
    this.followedAt.set(log, now);
    while (!log.full && !isOver()) {
      const { from } = log;
      const items = await this.fetch(link, { before: from });
      if (log.from === from) {
        log.receive(items, items.length < LOG_PAGE_LINES);
      }
    }
    const ids = log.replaysToCheck(now);
    if (ids.length > 0) {
      log.noteReplays(ids, await this.replayStatuses(link, ids), now);
    }
  }

  /** 새 줄을 받는다. 이미 받는 중이면 그것을 기다린다. */
  private receive(link: LoggedVault): Promise<void> {
    const { log } = link.log;
    const running = this.receiving.get(log) ?? this.receiveNew(link).finally(() => this.receiving.delete(log));
    this.receiving.set(log, running);
    return running;
  }

  private async receiveNew(link: LoggedVault): Promise<void> {
    const { log } = link.log;
    for (let page = 1; log.to > 0; page += 1) {
      const items = await this.fetch(link, { after: log.to - 1 });
      // 마지막으로 받은 줄부터 다시 묻는다. 그 줄이 없으면 동기화 암호를 새로 정해 지워졌거나, 서버를 옛것으로 되돌린 것이다.
      if (page > CATCH_UP_PAGES || !items.some(({ seq }) => seq === log.to)) {
        log.dropReceived();
        break;
      }
      log.receive(items, log.whole);
      if (items.length < LOG_PAGE_LINES) {
        return;
      }
    }
    const items = await this.fetch(link, {});
    log.receive(items, items.length < LOG_PAGE_LINES);
  }

  /** 로그에서 고른다. 새 줄까지 받아 보고, 든 것보다 앞을 달라면 더 받는다. */
  async read(link: LoggedVault, query: TeamActivityQuery): Promise<TeamActivityItem[]> {
    const { log } = link.log;
    const { before, after = 0, limit = LOG_PUSH_LINES } = query;
    if (before === undefined) {
      await this.receive(link);
      // 최신부터 다시 들었으면 그 사이에 빠진 줄이 있다.
      return after > 0 && after + 1 < log.from ? this.fetch(link, { after, limit }) : log.page(query);
    }
    const held = log.page(query);
    if (held.length === limit || log.whole) {
      return held;
    }
    const edge = log.from > 0 ? Math.min(before, log.from) : before;
    const older = await this.fetch(link, { before: edge, limit: limit - held.length });
    if (edge === log.from && !log.full) {
      log.receive(older, older.length < limit - held.length);
    }
    return [...held, ...older];
  }

  /** 그 녹화들이 서버에 있는가. 없는 것은 답에 없다. */
  async replayStatuses(link: LoggedVault, recordingIds: readonly string[]): Promise<TeamReplayStatus[]> {
    const ids = [...new Set(recordingIds)].filter(isUuid);
    const found: TeamReplayStatus[] = [];
    for (let start = 0; start < ids.length; start += LOG_PAGE_LINES) {
      const { status, body } = await this.request(link, { method: "GET", path: `/replays?ids=${ids.slice(start, start + LOG_PAGE_LINES).join(",")}` });
      if (status !== 200) {
        throw this.options.failure(status, link);
      }
      for (const { recordingId, state, authorEmail, segmentCount, viewable } of listIn<TeamReplayStatus>(body, "replays")) {
        found.push({ recordingId, state, authorEmail, segmentCount, viewable: viewable === true });
      }
    }
    return found;
  }

  private async fetch(link: LoggedVault, { before, after, limit = LOG_PAGE_LINES }: TeamActivityQuery): Promise<TeamActivityItem[]> {
    const place = before ? `before=${before}&` : after ? `after=${after}&` : "";
    const { status, body } = await this.request(link, { method: "GET", path: `/events?${place}limit=${limit}` });
    if (status !== 200) {
      throw this.options.failure(status, link);
    }
    return inSlices(listIn<ServerLine>(body, "events"), (line) => openLine(line, link.keyBase64, ownerOf(link)));
  }

  private async request(link: LoggedVault, request: SyncHttpRequest): Promise<SyncHttpResponse> {
    const base = link.teamId === null ? "/me/history" : `/teams/${encodeURIComponent(link.teamId)}`;
    const response = await this.options.send({ ...request, path: base + request.path });
    if (response.status === 404) {
      this.unknown.add(link.log.log);
    }
    return response;
  }
}

/** 로그를 잠글 때 함께 묶는 볼트의 이름. */
function ownerOf({ teamId }: VaultLink): string {
  return teamId ?? PERSONAL_HISTORY_OWNER;
}

/** 답의 목록. 앞단이 200 으로 다른 것을 돌려줬으면 던진다 — 빈 목록으로 읽으면 안 된다. */
function listIn<T>(body: unknown, name: string): T[] {
  const list = isObject(body) ? body[name] : null;
  if (!Array.isArray(list)) {
    throw new SyncHttpError(200);
  }
  return list as T[];
}
