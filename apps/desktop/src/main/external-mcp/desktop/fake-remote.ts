// 테스트에서만 쓰는 가짜 원격 화면. 칸(16x16)마다 번호를 들고 있다가, 진짜 코어처럼 적고 견주고 그림을 준다.

import { vi } from "vitest";
import { ScreenClosedError, type RemoteScreenEvent, type Snapshot, type SnapshotRequest } from "../../remote-snapshot";
import { encodeRdp, encodeVnc, type DesktopAdapter, type DesktopKind, type WireInput } from "./adapter";

const TILE = 16;

export class FakeRemote implements DesktopAdapter {
  readonly sent: WireInput[] = [];
  readonly pasted: string[] = [];
  readonly asked: SnapshotRequest[] = [];
  readonly disconnect = vi.fn((sessionId: string) => this.close(sessionId));
  /** 입력을 받을 때마다 부른다. 화면을 바꾸는 원격을 흉내 낸다. */
  onInput: (inputs: WireInput[]) => void = () => undefined;
  painted = true;
  /** 원격 클립보드에 글을 실을 수 있는가(RDP). */
  clipboard = true;
  /** 그림 한 장의 크기(바이트). */
  weight = 100;
  /** 코어가 답하기까지. */
  latency = 5;
  sessions = new Map<string, string>([["app-1", "h1"]]);
  private width = 1280;
  private height = 800;
  private tiles = new Map<string, number>();
  private readonly marks = new Map<number, Map<string, number> | null>();
  private readonly listeners = new Set<(event: RemoteScreenEvent) => void>();

  constructor(readonly kind: DesktopKind = "vnc") {}

  sessionsOf = (hostId: string) => [...this.sessions].filter(([, host]) => host === hostId).map(([id]) => id);
  hostOf = (sessionId: string) => this.sessions.get(sessionId);
  size = () => ({ width: this.width, height: this.height });
  encode = (inputs: Parameters<DesktopAdapter["encode"]>[0]) =>
    this.kind === "rdp" ? encodeRdp(inputs) : encodeVnc(inputs);

  send(_sessionId: string, inputs: WireInput[]) {
    this.sent.push(...inputs);
    this.onInput(inputs);
  }

  setClipboard(_sessionId: string, text: string) {
    this.pasted.push(text);
  }

  subscribe(listener: (event: RemoteScreenEvent) => void) {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  tell(type: RemoteScreenEvent["type"], sessionId = "app-1") {
    for (const listener of [...this.listeners]) listener({ type, sessionId });
  }

  /** (x, y) 부터 칸 count 개를 새로 그린다(오른쪽으로). */
  paint(x = 0, y = 0, count = 20) {
    for (let index = 0; index < count; index++) {
      const key = `${Math.floor(x / TILE) + index},${Math.floor(y / TILE)}`;
      this.tiles.set(key, (this.tiles.get(key) ?? 0) + 1);
    }
    this.tell("changed");
  }

  resize(width: number, height: number) {
    [this.width, this.height] = [width, height];
    this.tiles = new Map();
    this.marks.clear();
    this.tell("resized");
  }

  open(sessionId: string, hostId = "h1") {
    this.sessions.set(sessionId, hostId);
    this.tell("connected", sessionId);
  }

  close(sessionId = "app-1") {
    this.sessions.delete(sessionId);
    this.tell("closed", sessionId);
  }

  async snapshot(sessionId: string, request: SnapshotRequest): Promise<Snapshot> {
    if (!this.sessions.has(sessionId)) throw new ScreenClosedError();
    this.asked.push(request);
    // 코어는 받은 순서대로 바로 본다. 늦는 것은 답뿐이다.
    const answer = this.look(request);
    await new Promise((resolve) => setTimeout(resolve, this.latency));
    if (!this.sessions.has(sessionId)) throw new ScreenClosedError();
    return answer;
  }

  private look({ since, mark, region, image }: SnapshotRequest): Snapshot {
    const area = region ?? { x: 0, y: 0, width: this.width, height: this.height };
    const inside = (key: string) => {
      const [x, y] = key.split(",").map((at) => Number(at) * TILE);
      return x + TILE > area.x && x < area.x + area.width && y + TILE > area.y && y < area.y + area.height;
    };
    const before = since === undefined ? undefined : this.marks.get(since);
    const keys = new Set([...this.tiles.keys(), ...(before?.keys() ?? [])]);
    const changedTiles = before
      ? [...keys].filter((key) => inside(key) && this.tiles.get(key) !== before.get(key)).length
      : undefined;
    if (mark !== undefined) {
      const kept = region ? this.marks.get(mark) : undefined;
      const now = new Map(this.tiles);
      if (kept) for (const key of new Set([...now.keys(), ...kept.keys()])) if (!inside(key)) {
        const old = kept.get(key);
        if (old === undefined) now.delete(key);
        else now.set(key, old);
      }
      this.marks.set(mark, now);
    }
    const scale = Math.min(1, 1456 / area.width);
    return {
      desktopWidth: this.width,
      desktopHeight: this.height,
      painted: this.painted,
      ...(this.kind === "rdp" ? { clipboard: this.clipboard } : {}),
      changedTiles,
      baselineMissing: since !== undefined && !before,
      ...(image && this.painted
        ? {
            image: {
              area,
              width: Math.round(area.width * scale),
              height: Math.round(area.height * scale),
              png: new Uint8Array(this.weight),
            },
          }
        : {}),
    };
  }
}
