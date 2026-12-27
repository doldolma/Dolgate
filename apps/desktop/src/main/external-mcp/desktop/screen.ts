// 원격 화면 하나를 에이전트에게 보여 주는 일: 그림, 그림 위의 좌표, 화면이 바뀌거나 조용해지기를 기다리기.

import {
  ScreenClosedError,
  type RemoteScreenEvent,
  type ScreenArea,
  type Snapshot,
  type SnapshotRequest,
} from "../../remote-snapshot";
import { Fault } from "../fault";
import type { DesktopAdapter } from "./adapter";

/** 모든 Claude 모델과 Codex 가 더 줄이지 않는 크기. 에이전트가 본 좌표와 우리가 아는 좌표가 같아진다. */
const IMAGE_LIMITS = { side: 1568, patches: 1568 };
/** PNG 가 이보다 크면 JPEG 로 바꾼다. 도구 결과가 1MB(base64)를 넘으면 받지 않는 클라이언트가 있다. */
const PNG_LIMIT = 700 * 1024;
/** 기억하는 그림 수. */
const FRAMES = 32;
/** 지문을 적는 자리. 앞의 FRAMES 개는 그림마다 하나씩 쓰고, 나머지는 덮어쓴다. */
export const MARKS = { start: FRAMES, input: FRAMES + 1, quiet: [FRAMES + 2, FRAMES + 3] } as const;
/** 부분을 정하지 않은 대기에서 바뀐 것으로 치지 않는 칸 수(16x16). 커서 깜박임과 시계가 여기에 든다. */
const SMALL_CHANGE = 4;
/** 화면을 견주는 간격. 무언가 그려졌다는 알림이 오면 짧은 쪽, 없으면 긴 쪽이다. */
const LOOK_GAP_MS = 50;
const IDLE_LOOK_GAP_MS = 250;
/** 바뀌기 시작한 화면이 잠잠해지기를 더 기다리는 한도. */
const SETTLE_MS = 2000;
/** 이만큼 바뀌지 않으면 조용한 것으로 본다. 원격이 느리면 더 본다. */
const CALM_MS = 300;
/** 첫 그림을 기다리는 시간. 붙은 직후에는 원격이 화면을 준비하는 데 더 걸린다. */
export const FIRST_PAINT_MS = 10_000;
const REPAINT_MS = 5000;

export interface Picture {
  /** base64. */
  data: string;
  mimeType: "image/png" | "image/jpeg";
  /** 화면을 뜬 때(Date.now). */
  at: number;
}

/** 에이전트에게 준 그림 하나. */
export interface Frame {
  id: string;
  /** 그림이 원격 화면의 어디인가. */
  area: ScreenArea;
  width: number;
  height: number;
  /** 그때의 화면을 적어 둔 자리. */
  mark: number;
  generation: number;
}

export interface Shot {
  /** full 전체, region 부탁한 부분, blank 아직 아무것도 보이지 않아 그림이 없다. */
  screen: "full" | "region" | "blank";
  /** 그림이 없으면 무엇을 해 볼지. */
  note?: string;
  desktop: { width: number; height: number };
  image?: { frameId: string; width: number; height: number };
  picture?: Picture;
  /** 견줄 화면을 정했으면, 그때와 달라졌는지. */
  changed?: boolean;
}

export interface Wait {
  /** 이 부분만 본다. 아주 작은 변경도 센다. */
  region?: ScreenArea;
  limitMs: number;
  /** 적어도 이만큼은 조용해야 한다. */
  calmMs?: number;
}

export class DesktopScreen {
  private readonly frames = new Map<string, Frame>();
  private taken = 0;
  /** 화면이 새로 만들어질 때마다(크기가 바뀜, 다시 붙음) 오른다. 옛 그림의 좌표는 쓸 수 없다. */
  private generation = 0;
  private size?: { width: number; height: number };
  /** 화면이 새로 만들어졌다는 알림을 받은 횟수와, 그중 확인한 데까지. 다르면 지금 크기를 모른다. */
  private rebuilt = 0;
  private confirmed = 0;
  /** 코어에 물은 횟수와, 크기를 받아들인 마지막 물음. 그림은 늦게 오기도 해서 순서가 바뀔 수 있다. */
  private asked = 0;
  private applied = 0;
  /** 마지막으로 무언가 그려진 때. */
  private paintedAt = -Infinity;
  /** 최근 입력이 화면을 바꾸기까지 걸린 시간들. */
  private readonly delays: number[] = [];
  private readonly wakes = new Set<() => void>();
  private closed = false;
  /** 기다렸는데도 아무것도 보이지 않았다. 보일 때까지 다시 기다리지 않는다(모니터가 꺼진 원격). */
  private dark = false;
  /** 원격 클립보드에 글을 실을 수 있는가. 마지막 답에 든 값이다. */
  clipboard = false;

  constructor(
    private readonly adapter: DesktopAdapter,
    readonly sessionId: string,
    private readonly toJpeg: (png: Uint8Array) => Uint8Array,
  ) {}

  /** 코어가 알린 일. */
  hear(type: RemoteScreenEvent["type"]) {
    if (type === "changed") this.paintedAt = performance.now();
    if (type === "resized" || type === "connected") {
      this.rebuilt++;
      this.dark = false;
    }
    // RDP 는 그래픽 방식을 바꿔 스스로 다시 붙을 수 있다. 크기가 같아도 새 화면이다.
    if (type === "connected") this.generation++;
    if (type === "closed") this.closed = true;
    for (const wake of [...this.wakes]) wake();
  }

  /** 코어에 한 번 묻는다. 화면 크기는 답에 든 값만 믿는다 — 크기가 바뀌었다는 알림은 새 그림보다 먼저 온다. */
  private async look(request: SnapshotRequest, signal: AbortSignal): Promise<Snapshot> {
    signal.throwIfAborted();
    const number = ++this.asked;
    const { rebuilt } = this;
    let snapshot: Snapshot;
    try {
      snapshot = await abortable(this.adapter.snapshot(this.sessionId, request), signal);
    } catch (error) {
      if (signal.aborted) throw signal.reason;
      throw error instanceof ScreenClosedError
        ? new Fault("session_closed")
        : new Fault("screen_unavailable", {
            message: error instanceof Error ? error.message : String(error),
          });
    }
    if (snapshot.painted) this.dark = false;
    this.clipboard = snapshot.clipboard === true;
    if (number > this.applied) {
      this.applied = number;
      if (this.size && !this.sized(snapshot)) this.generation++;
      this.size = { width: snapshot.desktopWidth, height: snapshot.desktopHeight };
      // 알림보다 먼저 물은 것의 답은 옛 크기일 수 있다.
      this.confirmed = rebuilt;
    }
    return snapshot;
  }

  /** 그 답의 화면이 지금 아는 크기와 같은가. */
  private sized({ desktopWidth, desktopHeight }: Snapshot) {
    return this.size?.width === desktopWidth && this.size.height === desktopHeight;
  }

  /** 지금 화면을 적어 둔다. */
  async mark(slot: number, signal: AbortSignal) {
    await this.look({ mark: slot }, signal);
  }

  /** 그 자리에 적어 둔 화면과 달라졌는가. */
  async differs(slot: number, signal: AbortSignal): Promise<boolean> {
    const look = await this.look({ since: slot }, signal);
    return !!look.baselineMissing || (look.changedTiles ?? 0) > 0;
  }

  /** 첫 그림을 기다린다. 끝내 오지 않으면 false 다. */
  async painted(limitMs: number, signal: AbortSignal): Promise<boolean> {
    const deadline = performance.now() + limitMs;
    for (;;) {
      const asked = performance.now();
      if ((await this.look({}, signal)).painted) return true;
      if (this.dark || performance.now() >= deadline) {
        this.dark = true;
        return false;
      }
      await this.rest(asked, deadline, undefined, signal);
    }
  }

  /** 화면(또는 그 부분)을 그림으로 뜬다. `since` 가 있으면 그때와 달라졌는지도 본다. */
  async shoot(signal: AbortSignal, options: { region?: ScreenArea; since?: number } = {}): Promise<Shot> {
    const { region, since } = options;
    // 번호를 먼저 받는다. 두 번 겹쳐 떠도 같은 자리에 적지 않는다.
    const number = ++this.taken;
    const mark = number % FRAMES;
    const take = async () => {
      // 부분만 떠도 견줄 화면은 전체를 적는다. 다음에 다른 곳을 기다릴 수 있다.
      if (region) await this.mark(mark, signal);
      return this.look({ since, image: IMAGE_LIMITS, ...(region ? { region } : { mark }) }, signal);
    };
    let snapshot = await take();
    if (!snapshot.image && (await this.painted(REPAINT_MS, signal))) snapshot = await take();
    const desktop = { width: snapshot.desktopWidth, height: snapshot.desktopHeight };
    const changed =
      since === undefined ? undefined : !!snapshot.baselineMissing || (snapshot.changedTiles ?? 0) > 0;
    const { image } = snapshot;
    if (!image)
      return {
        screen: "blank",
        desktop,
        changed,
        note: "The remote screen is all black, so there is no picture. It may still be starting, or its display is asleep. Wait with desktop_wait, or press a key such as SHIFT to wake it.",
      };
    const frame: Frame = {
      id: `f${number}`,
      area: image.area,
      width: image.width,
      height: image.height,
      mark,
      // 그림을 만드는 사이에 크기가 바뀌었으면 이미 옛 그림이다.
      generation: this.sized(snapshot) ? this.generation : -1,
    };
    this.frames.set(frame.id, frame);
    this.frames.delete(`f${number - FRAMES}`);
    const jpeg = image.png.length > PNG_LIMIT;
    return {
      screen: region ? "region" : "full",
      desktop,
      changed,
      image: { frameId: frame.id, width: image.width, height: image.height },
      picture: {
        data: Buffer.from(jpeg ? this.toJpeg(image.png) : image.png).toString("base64"),
        mimeType: jpeg ? "image/jpeg" : "image/png",
        at: Date.now(),
      },
    };
  }

  /** 그 번호의 그림. 모르는 번호이거나 그 뒤에 화면이 새로 만들어졌으면 frame_outdated 다. */
  frame(id: string): Frame {
    const frame = this.frames.get(id);
    if (!frame || frame.generation !== this.generation) throw new Fault("frame_outdated");
    return frame;
  }

  /** 크기가 바뀌었을 수 있으면 확인한 뒤, 그 그림의 좌표를 아직 쓸 수 있는지 본다. */
  async confirm(frame: Frame, signal: AbortSignal) {
    if (this.confirmed !== this.rebuilt) await this.look({}, signal);
    this.frame(frame.id);
  }

  /** 최근 입력이 화면을 바꾸기까지 걸린 시간의 가운데 값. 아직 재지 못했으면 null. */
  private get delay(): number | null {
    return this.delays.length ? [...this.delays].sort((a, b) => a - b)[this.delays.length >> 1] : null;
  }

  /** 이 원격이 최근 입력에 가장 빨리 답한 시간. 아직 재지 못했으면 0 이다. */
  get fastest(): number {
    return this.delays.length ? Math.min(...this.delays) : 0;
  }

  private learn(sentAt: number) {
    this.delays.push(Math.min(1000, Math.max(0, performance.now() - sentAt)));
    if (this.delays.length > 5) this.delays.shift();
  }

  /**
   * `since` 에 적어 둔 화면에서 바뀔 때까지 기다린다. 이미 바뀌었으면 기다리지 않는다. 시간 안에 안 바뀌면 changed 가
   * false 다. 바뀌었으면 잠잠해질 때까지 조금 더 본다 — 창은 뜨기 시작한 순간에는 아직 글자를 받지 못한다.
   * `sentAt` 은 입력을 보낸 때다. 있으면 원격이 얼마나 빨리 답하는지 배운다.
   */
  async changed(
    since: number,
    { region, limitMs }: Wait,
    signal: AbortSignal,
    sentAt?: number,
  ): Promise<{ changed: boolean; stable: boolean }> {
    const small = region ? 0 : SMALL_CHANGE;
    const deadline = performance.now() + limitMs;
    for (;;) {
      const asked = performance.now();
      const { baselineMissing, changedTiles = 0 } = await this.look({ since, region }, signal);
      if (baselineMissing || changedTiles > small) {
        if (sentAt !== undefined) this.learn(sentAt);
        const { stable } = await this.quiet(
          { region, limitMs: Math.min(SETTLE_MS, deadline - performance.now()) },
          signal,
        );
        return { changed: true, stable };
      }
      if (performance.now() >= deadline) return { changed: false, stable: true };
      await this.rest(asked, deadline, region, signal);
    }
  }

  /**
   * 화면이 조용해질 때까지 기다린다. `input` 이 있으면 그 입력이 화면을 바꾸기 시작할 시간도 준다 — 입력 직전의 화면
   * (since)과 견준다. 기다리는 시간은 원격이 답하는 빠르기에 맞춘다. 고정하면 느린 네트워크에서 바뀌기 전의 화면을
   * 조용하다고 본다.
   */
  async quiet(
    { region, limitMs, calmMs = CALM_MS }: Wait,
    signal: AbortSignal,
    input?: { since: number; sentAt: number },
  ): Promise<{ stable: boolean; changed: boolean }> {
    const small = region ? 0 : SMALL_CHANGE;
    const calm = () => Math.max(calmMs, 1.5 * (this.delay ?? 200));
    // 아직 얼마나 빠른지 모르면 넉넉히 기다려 잰다.
    const reaction = !input ? calm() : this.delay === null ? 1500 : Math.max(400, 2 * this.delay);
    const start = performance.now();
    const deadline = start + limitMs;
    let changedAt: number | null = null;
    // 견줄 화면과 지금 화면을 두 자리에 번갈아 적는다. 많이 바뀌었을 때만 자리를 바꾼다 — 조금씩 이어지는 변화도 쌓이면 센다.
    let [spare, held]: readonly number[] = MARKS.quiet;
    let since = input?.since;
    for (;;) {
      const asked = performance.now();
      const look = await this.look({ since, mark: spare, region }, signal);
      const now = performance.now();
      const changed = since !== undefined && (!!look.baselineMissing || (look.changedTiles ?? 0) > small);
      if (changed && changedAt === null && input) this.learn(input.sentAt);
      if (changed || since === undefined) {
        since = spare;
        [spare, held] = [held, spare];
      }
      // 아직 그려지지 않은 화면은 조용한 것이 아니다.
      if (changed || !look.painted) changedAt = now;
      const settled = changedAt === null ? Math.max(input?.sentAt ?? start, start) + reaction : changedAt + calm();
      if (now >= settled) return { stable: true, changed: changedAt !== null };
      if (now >= deadline) return { stable: false, changed: changedAt !== null };
      await this.rest(asked, Math.min(settled, deadline), region, signal);
    }
  }

  /** 다음에 볼 때까지 쉰다. 무언가 그려졌으면 짧게, 아니면 알림을 기다린다. */
  private async rest(asked: number, until: number, region: ScreenArea | undefined, signal: AbortSignal) {
    const { width, height } = region ?? this.size ?? { width: 0, height: 0 };
    // 견주는 데 백만 픽셀에 1ms 쯤 든다. 그 열 배는 쉰다(모니터 세 대를 합친 맥은 이천만 픽셀이다).
    const gap = Math.max(LOOK_GAP_MS, (width * height) / 1e5);
    await pause(Math.min(gap, until - performance.now()), signal);
    // 그사이 그려진 것이 없으면 코어의 알림이 오는 대로 깬다.
    if (this.paintedAt < asked && !this.closed)
      await pause(Math.min(IDLE_LOOK_GAP_MS, until - performance.now()), signal, this.wakes);
  }
}

/** ms 만큼 쉰다. 신호가 오면 그 까닭으로 끝나고, `wakes` 를 주면 거기에 깨우는 함수를 넣어 둔다. */
export function pause(ms: number, signal: AbortSignal, wakes?: Set<() => void>): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const finish = (settle: () => void) => () => {
      clearTimeout(timer);
      wakes?.delete(done);
      signal.removeEventListener("abort", stop);
      settle();
    };
    const done = finish(resolve);
    const stop = finish(() => reject(signal.reason));
    const timer = setTimeout(done, Math.max(0, ms));
    signal.addEventListener("abort", stop, { once: true });
    wakes?.add(done);
  });
}

/** 신호가 오면 답을 기다리지 않는다. 답은 버린다. */
function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const stop = () => reject(signal.reason);
    signal.addEventListener("abort", stop, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}

/** 그림의 한 점을 원격 화면의 픽셀로 옮긴다. 그림 밖이면 null. */
export function toRemotePoint(frame: Frame, x: number, y: number) {
  if (x < 0 || y < 0 || x >= frame.width || y >= frame.height) return null;
  const { area } = frame;
  return {
    x: area.x + Math.floor(((x + 0.5) * area.width) / frame.width),
    y: area.y + Math.floor(((y + 0.5) * area.height) / frame.height),
  };
}

/** 그림의 사각형을 원격 화면의 사각형으로 옮긴다. 걸친 픽셀까지 든다. 그림 밖이면 null. */
export function toRemoteArea(frame: Frame, region: ScreenArea): ScreenArea | null {
  const right = Math.min(frame.width, region.x + region.width);
  const bottom = Math.min(frame.height, region.y + region.height);
  if (region.x < 0 || region.y < 0 || right <= region.x || bottom <= region.y) return null;
  const { area } = frame;
  const across = area.width / frame.width;
  const down = area.height / frame.height;
  const x = Math.floor(region.x * across);
  const y = Math.floor(region.y * down);
  return {
    x: area.x + x,
    y: area.y + y,
    width: Math.min(area.width, Math.ceil(right * across)) - x,
    height: Math.min(area.height, Math.ceil(bottom * down)) - y,
  };
}
