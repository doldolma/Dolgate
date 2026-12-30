/*
 * 볼트 하나의 로그. 개인 볼트든 팀 볼트든 이것이다.
 *
 * - 이 기기에서 한 일은 올릴 줄(queue)에 두었다가 서버에 들어가면 뺀다.
 * - 서버의 줄은 번호가 이어진 한 토막(from~to)을 든다. 새 줄은 to 뒤를, 더 앞의 줄은 볼 때 from 앞을 받는다.
 *
 * 메모리에서만 일한다. 저장은 vault-logs.ts, 서버에 다녀오기는 sync.ts 가 한다.
 */
import type { ActivityLogRecord } from "../models";
import { isUuid } from "./ids";
import { lineBytes, lineId, recordingOf, type LogLine, type TeamActivityItem, type TeamActivityQuery, type TeamReplayStatus } from "./log-lines";
import { takeBatch } from "./push-batches";

/** 서버가 한 번에 받는 줄 수와 한 번에 주는 줄 수. */
export const LOG_PUSH_LINES = 100;
export const LOG_PAGE_LINES = 200;
/** 들고 있는 줄 수 — 가장 나중 번호부터 센다. */
const HELD_LINES = 10_000;
/** 녹화는 접속이 끝난 뒤에도 마저 올라간다. 한 시간 안의 것은 받을 때마다, 더 옛것은 30분마다 서버에 있는지 다시 묻는다. */
const RECENT_MS = 60 * 60_000;
const RECHECK_MS = 30 * 60_000;
const REPLAYS_AT_ONCE = 400;

/** 이 기기의 것. 로그아웃해도 남아, 다시 로그인하면 마저 올라간다. */
export interface OwnLog {
  queue: LogLine[];
  /** 로그 동기화를 켜기 전부터 이 기기에 있던 기록을 어디까지 올렸나. 올릴 일이 없었으면 null. */
  shared: { epoch: number | null; through: string; done: boolean } | null;
  /** 기록을 지운 때. 그 전의 줄은 다시 받지 않는다. */
  clearedAt: string | null;
}

/** 서버에서 받은 것. */
export interface ReceivedLog {
  /** 받은 번호의 처음과 끝. 하나도 없으면 0. */
  from: number;
  to: number;
  /** 볼 것이 더 앞에 없나. */
  whole: boolean;
  /** 최신부터. 이 기기가 남긴 개인 줄은 이 기기에 있으므로 두지 않는다. */
  lines: TeamActivityItem[];
  /** 줄을 남긴 다른 기기들. */
  devices: Record<string, LogDevice>;
  /** 줄에 딸린 녹화가 서버에 있는가. */
  replays: Record<string, KnownReplay>;
}

export interface LogDevice {
  name: string;
  platform: string | null;
  lastSeenAt: string;
}

export interface KnownReplay {
  state: TeamReplayStatus["state"] | "missing";
  segmentCount: number;
  checkedAt: number;
}

export interface StoredLog {
  own: OwnLog;
  received: ReceivedLog;
}
export type LogPart = keyof StoredLog;

/** 올릴 묶음 하나. */
export interface LogBatch {
  items: ReadonlyArray<{ line: LogLine; bytes: number }>;
  /** 서버에 들어갔거나, 다시 보내도 받지 않는다 — 올릴 것에서 뺀다. */
  finish(): void;
}

/** 로그 동기화를 켜기 전부터 이 기기에 있던 기록 하나. position 은 차례이고, 줄은 올릴 때 만든다. */
export interface OlderLine {
  position: string;
  line(): LogLine;
}

export interface VaultLogOptions {
  stored?: Partial<StoredLog> | null;
  /** 이 기기. 이 기기가 남긴 줄은 받아도 두지 않는다. 팀의 줄에는 기기가 없다. */
  deviceId?: string;
  /** 올릴 줄을 이만큼(바이트)까지 쌓는다. 넘으면 오래된 것부터 버린다. */
  queueBytes: number;
  /** 켜기 전부터 있던 기록. 개인 로그에만 있다 — 팀에는 그때그때의 일만 올린다. */
  olderLines?(): OlderLine[];
  /** 저장할 것이 바뀌었다. */
  onChange?(part: LogPart): void;
}

export class VaultLog {
  private own: OwnLog;
  private received: ReceivedLog;
  /** 보낸 줄. 답을 못 받았어도 서버에 들어갔을 수 있어 고치지 못한다. */
  private sending: ReadonlySet<LogLine> = new Set();
  /** 이번 실행에서 넣은 일 → 그 줄의 이름표와 실은 녹화. */
  private readonly added = new Map<string, { id: string; recordingId: string | null }>();
  /** 켜기 전부터 있던 기록 가운데 아직 안 올린 것. 오래된 것부터. */
  private older: OlderLine[] | null = null;
  private readonly sizes = new WeakMap<LogLine, number>();

  constructor(private readonly options: VaultLogOptions) {
    this.own = { queue: [], shared: null, clearedAt: null, ...options.stored?.own };
    this.received = options.stored?.received ?? nothingReceived();
  }

  stored(): StoredLog {
    return { own: this.own, received: this.received };
  }

  // ── 올리기 ────────────────────────────────────────────────────────────────

  get hasQueued(): boolean {
    return this.own.queue.length > 0;
  }

  /**
   * 이 기기에서 한 일 하나. 아직 안 보낸 줄이면 새 내용으로 바꾼다 — 접속의 시작 줄에는 곧 녹화가 붙는다. 이미 보냈으면 서버의 줄은 고칠 수
   * 없으므로, 녹화가 새로 붙었을 때만 새 이름표로 한 줄 더 올린다.
   */
  add(record: ActivityLogRecord, phase: "start" | "end" | null, body: LogLine["body"]): void {
    const work = lineId(record, phase);
    const recordingId = recordingOf(record);
    const known = this.added.get(work);
    const waiting = this.own.queue.find((line) => line.id === (known?.id ?? work) && !this.sending.has(line));
    if (known && !waiting && (!phase || !recordingId || recordingId === known.recordingId)) {
      return;
    }
    const id = waiting?.id ?? (known ? lineId(record, phase, recordingId) : work);
    const line: LogLine = { id, createdAt: record.updatedAt ?? record.createdAt, body };
    this.added.set(work, { id, recordingId });
    if (this.added.size > HELD_LINES) {
      this.added.delete(this.added.keys().next().value!);
    }
    const { queue } = this.own;
    this.changeOwn({ queue: this.fit(waiting ? queue.map((other) => (other === waiting ? line : other)) : [...queue, line]) });
  }

  /** 올릴 묶음 — 쌓인 줄을 먼저, 다 올렸으면 켜기 전부터 있던 것을 오래된 것부터. 없으면 null. */
  next(maxBytes: number, epoch: number | null): LogBatch | null {
    if (!this.hasQueued) {
      return this.nextOlder(maxBytes, epoch);
    }
    const items = takeBatch(this.sized(this.own.queue), maxBytes, LOG_PUSH_LINES);
    const lines = new Set(items.map(({ line }) => line));
    this.sending = lines;
    return { items, finish: () => this.changeOwn({ queue: this.own.queue.filter((line) => !lines.has(line)) }) };
  }

  private nextOlder(maxBytes: number, epoch: number | null): LogBatch | null {
    const { olderLines } = this.options;
    if (!olderLines) {
      return null;
    }
    const { shared } = this.own;
    const { through: before, done } = shared?.epoch === epoch ? shared : { through: "", done: false };
    if (done) {
      return null;
    }
    if (before === "") {
      this.older = null;
    }
    const older = (this.older ??= olderLines()
      .filter(({ position }) => position > before)
      .sort((left, right) => (left.position < right.position ? -1 : 1)));
    const items = takeBatch(this.sized(lazily(older, (entry) => entry.line())), maxBytes, LOG_PUSH_LINES);
    const finish = () => {
      // 보내는 사이 껐으면 그대로 둔다 — 다시 켜면 처음부터 맞춘다.
      if (this.older === older) {
        this.older = older.slice(items.length);
        const through = older[items.length - 1]?.position ?? before;
        this.changeOwn({ shared: { epoch, through, done: items.length === older.length } });
      }
    };
    if (items.length === 0) {
      finish();
      return null;
    }
    return { items, finish };
  }

  /** 이 볼트에는 더 올리지 않는다 — 올리려던 것을 버린다. 다시 켜면 이 기기의 기록을 처음부터 맞춘다. */
  stopSending(): void {
    this.older = null;
    this.added.clear();
    this.changeOwn({ queue: [], shared: null });
  }

  /** 쌓인 줄이 정한 크기를 넘으면 오래된 것부터 버린다. */
  private fit(queue: LogLine[]): LogLine[] {
    let bytes = queue.reduce((sum, line) => sum + this.sizeOf(line), 0);
    let dropped = 0;
    while (bytes > this.options.queueBytes) {
      bytes -= this.sizeOf(queue[dropped]);
      dropped += 1;
    }
    return queue.slice(dropped);
  }

  private sizeOf(line: LogLine): number {
    const size = this.sizes.get(line) ?? lineBytes(line);
    this.sizes.set(line, size);
    return size;
  }

  private sized(lines: Iterable<LogLine>): Iterable<{ line: LogLine; bytes: number }> {
    return lazily(lines, (line) => ({ line, bytes: this.sizeOf(line) }));
  }

  // ── 받기 ─────────────────────────────────────────────────────────────────

  get from(): number {
    return this.received.from;
  }

  get to(): number {
    return this.received.to;
  }

  get whole(): boolean {
    return this.received.whole;
  }

  /** 앞의 줄을 더 들 것이 없다 — 다 들었거나, 들 만큼 들었다. */
  get full(): boolean {
    return this.whole || this.to - this.from + 1 >= HELD_LINES;
  }

  /** 든 것의 바로 뒤나 바로 앞에 이어지는 줄을 놓는다. whole 은 로그의 맨 처음까지 왔다는 뜻이다. */
  receive(items: readonly TeamActivityItem[], whole: boolean): void {
    const { from, to, lines, devices, replays } = this.received;
    const fresh = items.filter(({ seq }) => to === 0 || seq < from || seq > to);
    const numbers = fresh.map(({ seq }) => seq);
    const last = Math.max(to, ...numbers);
    const first = Math.min(...numbers, from || last);
    // 들 만큼만 든다. 넘으면 오래된 것부터 놓는다.
    const start = Math.max(first, last - HELD_LINES + 1);
    const { clearedAt } = this.own;
    // 지운 때보다 먼저 서버에 온 줄이면 그 앞은 모두 지운 것이다.
    const reached = whole || (clearedAt !== null && fresh.some(({ receivedAt }) => receivedAt <= clearedAt));
    const kept = fresh.filter((item) => !this.isOwn(item) && !this.isCleared(item));
    if (fresh.length > 0 || reached !== this.whole) {
      this.changeReceived({
        ...this.received,
        from: start,
        to: last,
        whole: reached && start === first,
        lines: [...lines, ...kept].sort((left, right) => right.seq - left.seq).filter(({ seq }) => seq >= start),
        devices: { ...devices, ...this.newDevices(fresh) },
        // 같은 일의 새 줄(끝남 등)이 왔다 — 그 녹화가 막 올라왔을 수 있으니 다시 묻는다.
        replays: without(replays, new Set(kept.map(({ activity }) => activity && recordingOf(activity.record)))),
      });
    }
  }

  private isOwn({ activity }: TeamActivityItem): boolean {
    const { deviceId } = this.options;
    return deviceId !== undefined && activity?.device?.id === deviceId;
  }

  private isCleared({ activity, createdAt }: TeamActivityItem): boolean {
    const { clearedAt } = this.own;
    return clearedAt !== null && (activity?.record.createdAt ?? createdAt) <= clearedAt;
  }

  private newDevices(items: readonly TeamActivityItem[]): Record<string, LogDevice> {
    const seen: Record<string, LogDevice> = {};
    for (const item of items) {
      const device = item.activity?.device;
      const known = device && (seen[device.id] ?? this.received.devices[device.id]);
      if (device?.id && !this.isOwn(item) && !(known && known.lastSeenAt >= item.createdAt)) {
        seen[device.id] = { name: device.name, platform: device.platform ?? null, lastSeenAt: item.createdAt };
      }
    }
    return seen;
  }

  /** 받은 줄. 최신부터. */
  get lines(): readonly TeamActivityItem[] {
    return this.received.lines;
  }

  /** 든 줄에서 고른다. */
  page({ before = Infinity, after, limit = LOG_PUSH_LINES }: TeamActivityQuery): TeamActivityItem[] {
    return after === undefined
      ? this.lines.filter(({ seq }) => seq < before).slice(0, limit)
      : this.lines.filter(({ seq }) => seq > after).slice(-limit).reverse();
  }

  get devices(): Readonly<Record<string, LogDevice>> {
    return this.received.devices;
  }

  /** 그 녹화가 서버에 있나. 아직 모르면 undefined. */
  replay(recordingId: string): KnownReplay | undefined {
    return this.received.replays[recordingId];
  }

  /** 서버에 있는지 물어볼 녹화 — 모르는 것과, 아직 없거나 올라오는 중이던 것. */
  replaysToCheck(now: number): string[] {
    const ids = new Set<string>();
    for (const { activity, createdAt } of this.lines) {
      const id = activity && recordingOf(activity.record);
      const known = id ? this.replay(id) : undefined;
      const wait = now - Date.parse(createdAt) < RECENT_MS ? 0 : RECHECK_MS;
      const settled = known && known.state !== "live" && known.state !== "missing";
      if (isUuid(id) && !settled && !(known && now - known.checkedAt < wait)) {
        ids.add(id);
      }
    }
    return [...ids].slice(0, REPLAYS_AT_ONCE);
  }

  /** 물어본 답을 적는다. 물어본 때만 달라졌으면 저장하지 않는다. */
  noteReplays(ids: readonly string[], found: readonly TeamReplayStatus[], checkedAt: number): void {
    const answers = new Map(found.map((replay) => [replay.recordingId, replay]));
    const next = ids.map((id) => {
      const { state = "missing" as const, segmentCount = 0 } = answers.get(id) ?? {};
      return [id, { state, segmentCount, checkedAt }] as const;
    });
    const isNew = next.some(([id, { state, segmentCount }]) => this.replay(id)?.state !== state || this.replay(id)?.segmentCount !== segmentCount);
    const received = { ...this.received, replays: { ...this.received.replays, ...Object.fromEntries(next) } };
    if (isNew) {
      this.changeReceived(received);
    } else {
      this.received = received;
    }
  }

  /** 받은 것을 놓는다. 원본은 서버에 있다. */
  dropReceived(): void {
    this.changeReceived(nothingReceived());
  }

  /** 사용자가 기록을 지웠다 — 받은 줄도 지우고, 그 전의 줄은 다시 받지 않는다. 이 기기의 것도 지웠으니 올리려고 읽어 둔 것을 놓는다. */
  clear(at: string): void {
    this.older = null;
    this.changeOwn({ clearedAt: at });
    this.changeReceived({ ...this.received, lines: [], replays: {}, whole: true });
  }

  // ── 안쪽 ─────────────────────────────────────────────────────────────────

  private changeOwn(change: Partial<OwnLog>): void {
    this.own = { ...this.own, ...change };
    this.options.onChange?.("own");
  }

  private changeReceived(received: ReceivedLog): void {
    this.received = received;
    this.options.onChange?.("received");
  }
}

function nothingReceived(): ReceivedLog {
  return { from: 0, to: 0, whole: false, lines: [], devices: {}, replays: {} };
}

function without<T>(values: Record<string, T>, ids: ReadonlySet<string | null>): Record<string, T> {
  return Object.fromEntries(Object.entries(values).filter(([id]) => !ids.has(id)));
}

function* lazily<T, U>(items: Iterable<T>, map: (item: T) => U): Generator<U> {
  for (const item of items) {
    yield map(item);
  }
}
