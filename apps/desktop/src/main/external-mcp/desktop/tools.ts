// 원격 화면(RDP·VNC)을 에이전트에게 내주는 도구들.
//
// 에이전트의 대화마다 짧은 세션 번호로 화면에 붙는다. 사용자가 열어 둔 탭이 있으면 그 탭을 같이 쓰고, 없으면 창에 부탁해
// 뒤에서 새로 연다. 끊을 때는 에이전트가 연 것만 닫고, 사용자의 탭에서는 떨어지기만 한다(누구의 것인지는 control.ts).

import { randomInt, randomUUID } from "node:crypto";
import type { McpHostAccess, RdpHostRecord, VncHostRecord } from "@shared";
import { connectionDenied, hostBlocked } from "../host-access";
import { Fault } from "../fault";
import { hash, type Args, type Caller, type Job } from "../operations";
import { Slots } from "../queue";
import type { McpWindows } from "../backend";
import type { DesktopAdapter, DesktopKind } from "./adapter";
import { areaIn, perform } from "./actions";
import type { DesktopControl } from "./control";
import { DesktopScreen, FIRST_PAINT_MS, MARKS, type Picture, type Shot } from "./screen";

export type DesktopHost = RdpHostRecord | VncHostRecord;

/** 사람이 비밀번호·인증서 등에 답하기를 기다리는 시간(SSH 연결과 같다). */
const CONNECT_MS = 300_000;
/** 붙은 직후의 화면이 조용해지기를 기다리는 한도. 윈도우가 "환영합니다"를 지나 바탕 화면이 될 때까지는 기다리지 않는다. */
const FIRST_LOOK_MS = 3000;
/** 새로 연 RDP 는 첫 그림이 조각으로 띄엄띄엄 온다. 이만큼 조용해야 다 온 것으로 본다. */
const PIECES_MS = 1000;
const DEFAULT_WAIT_MS = 10_000;
/** 세션 번호에 쓰는 글자. 헷갈리는 것(0 o 1 l i)은 뺐다. */
const ID_LETTERS = "abcdefghjkmnpqrstuvwxyz23456789";

/** 실패마다 에이전트가 할 일. */
const nextSteps: Record<string, string> = {
  not_connected:
    "This conversation is not attached to that desktop. Call desktop_connect with the hostId and use the sessionId it returns.",
  session_closed:
    "The remote desktop session has ended, so nothing more was sent. Call desktop_connect again if you still need it.",
  frame_outdated:
    "The remote screen was rebuilt (resized or reconnected) after that picture, so its pixels no longer fit. Nothing was sent from there on. Use the picture you get now.",
  wait_timeout:
    "The screen did not change in time, so the actions after this wait were not done. Look at the picture before you go on.",
  timeout:
    "The time for this call ran out, so the actions from failedIndex on were not done. Look at the picture and go on from there. timeoutMs raises the limit.",
  user_takeover:
    "The user clicked or typed on this desktop, so your actions stopped there. Look at the picture and go on only if it still makes sense. You can act again 3 seconds after the user stops.",
  user_active:
    "The user is using this desktop right now, so nothing was sent. Wait with desktop_wait (until stable), look at what they did, then try again.",
  session_busy: "Another agent is acting on this desktop. Try again later.",
  view_only:
    "The user set this host to view only in Dolgate, so you can look at it but not act on it. Ask the user if you need to act.",
  screen_unavailable:
    "Dolgate could not read the remote screen. Take another screenshot. If it fails again, connect again.",
};

/** 대화 하나가 화면 하나에 붙은 것. */
interface Attachment {
  /** 에이전트가 쓰는 세션 번호. */
  id: string;
  conversation: string;
  hostId: string;
  adapter: DesktopAdapter;
  /** 앱의 세션 번호. */
  sessionId: string;
  closed: boolean;
}

/** 창에 부탁해 여는 중인 연결. 같은 호스트를 여럿이 기다리면 같이 쓴다. */
interface Opening {
  requestId: string;
  users: number;
  /** 연결 화면이 사람을 기다리는 이유. */
  waiting?: string;
  session: Promise<string>;
  resolve: (sessionId: string) => void;
  reject: (error: Error) => void;
}

export interface DesktopToolsOptions {
  adapters: Record<DesktopKind, DesktopAdapter>;
  control: DesktopControl;
  toJpeg: (png: Uint8Array) => Uint8Array;
  windows?: Pick<McpWindows, "openConnection" | "cancelConnection" | "confirmConnection" | "closeDesktop">;
  host: (id: string) => DesktopHost | null;
  hosts: () => DesktopHost[];
  access: (hostId: string) => McpHostAccess;
  describe: (hostId: string) => { stamp: string };
  /** 붙지 못한 까닭(창이 알린 문구)을 에이전트에게 줄 실패로 바꾼다. */
  connectionFailed: (j: Job, message: string) => unknown;
}

const conversationOf = (c: Caller) => hash(c.account, c.program, c.owner);

/** 이 호스트로 어디에 어떻게 붙는가. 붙어 있는 동안 고치면 그 세션은 이제 다른 컴퓨터다. */
export const placeOf = (host: DesktopHost | null) =>
  JSON.stringify(
    host && [host.hostname, host.port, host.tailnetId, host.kind === "vnc" ? host.sshTunnelHostId : host.awsSsm],
  );

export class DesktopTools {
  private readonly attachments = new Map<string, Attachment>();
  private readonly openings = new Map<string, Opening>();
  private readonly screens = new Map<string, DesktopScreen>();
  private readonly turns = new Map<string, Slots>();
  /** 세션마다 붙은 곳. */
  private readonly places = new Map<string, string>();
  /** 돌고 있는 작업. 그 대화가 끝나면 함께 멈춘다. */
  private readonly running = new Map<Job, string>();

  constructor(private readonly options: DesktopToolsOptions) {
    for (const adapter of Object.values(options.adapters))
      adapter.subscribe(({ type, sessionId }) => {
        this.screens.get(sessionId)?.hear(type);
        if (type === "connected") {
          const hostId = adapter.hostOf(sessionId) ?? "";
          this.places.set(sessionId, placeOf(options.host(hostId)));
          this.openings.get(hostId)?.resolve(sessionId);
        }
        if (type !== "closed") return;
        this.screens.delete(sessionId);
        this.turns.delete(sessionId);
        this.places.delete(sessionId);
        // 번호는 남겨 둔다. 다음에 부르면 '끝났다'고 알려 줘야 다시 연결한다.
        for (const attachment of this.attachments.values())
          if (attachment.sessionId === sessionId) attachment.closed = true;
      });
  }

  /** 이 도구가 다룰 호스트. 세션 번호로 부르는 도구는 그 세션의 호스트다. */
  hostId(name: string, a: Args, caller?: Caller): string {
    if (name === "desktop_connect") {
      if (!this.options.host(a.hostId))
        throw new Fault("host_unavailable", {
          message: "This is not an RDP or VNC host saved in Dolgate.",
          nextStep: "Use list_hosts: hosts with desktop_connect in capabilities have a remote desktop.",
        });
      return a.hostId;
    }
    return this.attachment(a.sessionId, caller && conversationOf(caller)).hostId;
  }

  private attachment(id: string | undefined, conversation: string | undefined): Attachment {
    const attachment = this.attachments.get(id ?? "");
    if (!attachment || attachment.conversation !== conversation) throw this.fault("not_connected");
    return attachment;
  }

  /** 붙은 뒤에 호스트의 주소가 바뀌었는가. 그 세션을 쓰면 다른 컴퓨터를 조작하게 된다. */
  private moved({ hostId, sessionId }: Pick<Attachment, "hostId" | "sessionId">) {
    const place = this.places.get(sessionId);
    return place !== undefined && place !== placeOf(this.options.host(hostId));
  }

  private fault(reason: string, detail: Record<string, unknown> = {}) {
    return new Fault(reason, { nextStep: nextSteps[reason], ...detail });
  }

  /** 바로 답하는 읽기. */
  read(name: string, a: Args, conversation: string): Record<string, unknown> {
    if (name === "desktop_get_info") {
      const attachment = this.attachment(a.sessionId, conversation);
      if (this.options.access(attachment.hostId) === "block") throw hostBlocked();
      return this.describeSession(attachment.adapter, attachment.sessionId, attachment.hostId, conversation);
    }
    return {
      sessions: this.options
        .hosts()
        .filter((host) => this.options.access(host.id) !== "block")
        .flatMap((host) => {
          const adapter = this.options.adapters[host.kind];
          return adapter
            .sessionsOf(host.id)
            .map((sessionId) => this.describeSession(adapter, sessionId, host.id, conversation));
        }),
    };
  }

  private describeSession(adapter: DesktopAdapter, sessionId: string, hostId: string, conversation: string) {
    const host = this.options.host(hostId);
    const mine = [...this.attachments.values()].find(
      (item) => item.sessionId === sessionId && item.conversation === conversation,
    );
    return {
      ...(mine ? { sessionId: mine.id } : {}),
      hostId,
      label: host?.label,
      kind: adapter.kind,
      connected: !!adapter.hostOf(sessionId),
      desktop: adapter.size(sessionId),
      canAct: !(host?.kind === "vnc" && host.viewOnly),
      openedBy: this.options.control.isAgentOwned(sessionId) ? "agent" : "user",
    };
  }

  async run(j: Job): Promise<Record<string, unknown>> {
    const conversation = conversationOf(j.caller);
    this.running.set(j, conversation);
    try {
      if (j.name === "desktop_connect") return await this.connect(j, conversation);
      const attachment = this.attachment(j.args.sessionId, conversation);
      if (j.name === "desktop_disconnect") return this.disconnect(attachment);
      if (attachment.closed || this.moved(attachment)) throw this.fault("session_closed");
      const screen = this.screenOf(attachment);
      if (j.name === "desktop_screenshot") {
        j.state = "running";
        return this.show(j, await this.screenshot(j, screen));
      }
      return await this.inTurn(j, screen, () =>
        j.name === "desktop_wait" ? this.wait(j, screen) : this.act(j, attachment, screen),
      );
    } catch (error) {
      // 이유만 있는 실패(control·screen·actions 가 던진 것)에 할 일을 붙인다.
      if (error instanceof Fault && !error.detail?.nextStep && nextSteps[error.message])
        throw this.fault(error.message, error.detail);
      throw error;
    } finally {
      this.running.delete(j);
    }
  }

  private screenOf({ adapter, sessionId }: Attachment): DesktopScreen {
    let screen = this.screens.get(sessionId);
    if (!screen) {
      screen = new DesktopScreen(adapter, sessionId, this.options.toJpeg);
      this.screens.set(sessionId, screen);
    }
    return screen;
  }

  /** 한 화면은 한 번에 하나만 조작하거나 지켜본다. 다른 대화의 것은 줄을 선다. */
  private async inTurn<T>(j: Job, screen: DesktopScreen, act: () => Promise<T>): Promise<T> {
    let turn = this.turns.get(screen.sessionId);
    if (!turn) this.turns.set(screen.sessionId, (turn = new Slots(1)));
    const tired = new AbortController();
    const timer = setTimeout(() => tired.abort(), j.args.timeoutMs ?? DEFAULT_WAIT_MS);
    const release = await turn
      .acquire(AbortSignal.any([j.controller.signal, tired.signal]))
      .catch((error: unknown) => {
        throw j.controller.signal.aborted ? error : this.fault("session_busy");
      })
      .finally(() => clearTimeout(timer));
    try {
      j.state = "running";
      return await act();
    } finally {
      release();
    }
  }

  // ── 연결 ────────────────────────────────────────────────────────────────

  private async connect(j: Job, conversation: string) {
    const host = this.options.host(j.args.hostId)!;
    const adapter = this.options.adapters[host.kind];
    let opened = false;
    let attachment = [...this.attachments.values()].find(
      (item) => item.conversation === conversation && item.hostId === host.id && !item.closed,
    );
    if (attachment && this.moved(attachment)) {
      this.disconnect(attachment);
      attachment = undefined;
    }
    if (!attachment) {
      if (this.options.access(host.id) === "ask") await this.confirm(j, host);
      const present = this.pick(adapter, host.id);
      opened = !present;
      attachment = this.attach(conversation, host.id, adapter, present ?? (await this.open(j, host)));
      if (attachment.closed) throw this.fault("session_closed");
    }
    j.state = "running";
    const screen = this.screenOf(attachment);
    const { signal } = j.controller;
    if (await screen.painted(FIRST_PAINT_MS, signal))
      await screen.quiet(
        { limitMs: FIRST_LOOK_MS, ...(opened && adapter.kind === "rdp" ? { calmMs: PIECES_MS } : {}) },
        signal,
      );
    const { sessionId, desktop: _desktop, ...info } = this.describeSession(adapter, attachment.sessionId, host.id, conversation);
    return { sessionId, ...info, ...this.show(j, await screen.shoot(signal)) };
  }

  /** 그 호스트에 붙어 있는 세션. 여럿이면 사용자가 가장 최근에 쓴 것, 쓴 것이 없으면 가장 나중에 붙은 것이다. */
  private pick(adapter: DesktopAdapter, hostId: string): string | undefined {
    const { control } = this.options;
    return adapter
      .sessionsOf(hostId)
      .filter((sessionId) => !this.moved({ hostId, sessionId }))
      .reduce<string | undefined>(
        (best, sessionId) =>
          best !== undefined && control.lastUse(best) > control.lastUse(sessionId) ? best : sessionId,
        undefined,
      );
  }

  private attach(conversation: string, hostId: string, adapter: DesktopAdapter, sessionId: string) {
    // 답을 기다리다 다시 부르기도 한다. 한 대화는 한 화면에 한 번만 붙는다.
    for (const item of this.attachments.values())
      if (item.conversation === conversation && item.sessionId === sessionId && !item.closed) return item;
    let id: string;
    do id = Array.from({ length: 4 }, () => ID_LETTERS[randomInt(ID_LETTERS.length)]).join("");
    while (this.attachments.has(id));
    // 이 대화가 전에 쓰던, 이미 끝난 번호는 치운다.
    for (const [old, item] of this.attachments)
      if (item.closed && item.conversation === conversation && item.hostId === hostId) this.attachments.delete(old);
    // 붙었다는 알림을 기다리는 사이에 벌써 끝났을 수 있다.
    const closed = !adapter.hostOf(sessionId);
    const attachment: Attachment = { id, conversation, hostId, adapter, sessionId, closed };
    this.attachments.set(id, attachment);
    return attachment;
  }

  /** 매번 확인하는 호스트. 화면을 보여 주기 전에 묻고, 허용은 이 대화가 떨어질 때까지 간다. */
  private async confirm(j: Job, host: DesktopHost) {
    const { confirmConnection } = this.options.windows ?? {};
    if (!confirmConnection) throw new Fault("tool_unavailable");
    j.waitingFor = "connect_confirm";
    try {
      const answer = await confirmConnection(
        { hostId: host.id, host: host.label, program: j.caller.program },
        j.controller.signal,
      );
      j.controller.signal.throwIfAborted();
      if (answer !== "allow") throw connectionDenied(answer);
    } finally {
      j.waitingFor = undefined;
    }
  }

  /** 창에 부탁해 연결을 연다. 붙었다는 것은 관리자가 알린다 — 비밀번호를 다시 넣거나 저절로 다시 붙은 것도 안다. */
  private async open(j: Job, host: DesktopHost): Promise<string> {
    const { windows } = this.options;
    if (!windows) throw new Fault("tool_unavailable");
    let opening = this.openings.get(host.id);
    if (!opening) {
      let resolve!: Opening["resolve"];
      let reject!: Opening["reject"];
      const session = new Promise<string>((yes, no) => ([resolve, reject] = [yes, no]));
      session.catch(() => undefined);
      opening = { requestId: randomUUID(), users: 0, session, resolve, reject };
      this.openings.set(host.id, opening);
      windows.openConnection({ requestId: opening.requestId, hostId: host.id });
    }
    j.state = "connecting";
    opening.users++;
    let settled = false;
    const { signal } = j.controller;
    let stop!: () => void;
    let timer: NodeJS.Timeout | undefined;
    try {
      const sessionId = await Promise.race([
        opening.session,
        new Promise<never>((_, reject) => {
          stop = () => reject(signal.reason);
          signal.addEventListener("abort", stop, { once: true });
          if (signal.aborted) stop();
          timer = setTimeout(
            () =>
              reject(
                new Fault("authentication_timeout", {
                  source: "connection",
                  nextStep:
                    "Nobody finished connecting to this host in Dolgate within 5 minutes. Ask the user to be at the Dolgate window, then try again.",
                }),
              ),
            Math.max(0, j.start + CONNECT_MS - Date.now()),
          );
        }),
      ]);
      settled = true;
      return sessionId;
    } catch (error) {
      if (error instanceof Fault || signal.aborted) throw error;
      settled = true;
      throw this.options.connectionFailed(j, error instanceof Error ? error.message : String(error));
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
      const last = !--opening.users;
      if (this.openings.get(host.id) === opening && (settled || last)) {
        this.openings.delete(host.id);
        if (!settled) windows.cancelConnection(opening.requestId);
      }
    }
  }

  private opening(requestId: string) {
    return [...this.openings.values()].find((opening) => opening.requestId === requestId);
  }

  /** 창: 연결 화면이 사람을 기다린다. 이 도구의 부탁이 아니면 false. */
  noteConnectionState(requestId: string, waiting: string | null): boolean {
    const opening = this.opening(requestId);
    if (opening) opening.waiting = waiting ?? undefined;
    return !!opening;
  }

  /** 창: 연결이 실패했거나 사용자가 탭을 닫았다. 이 도구의 부탁이 아니면 false. */
  connectionEnded(requestId: string, outcome: "failed" | "cancelled", message?: string): boolean {
    const opening = this.opening(requestId);
    opening?.reject(
      outcome === "failed"
        ? new Error(message || "Connection failed")
        : new Fault("connection_cancelled", {
            source: "connection",
            nextStep: "The user closed the connection tab in Dolgate. Ask the user before trying again.",
          }),
    );
    return !!opening;
  }

  /** 지금 사람을 기다리는 이유. */
  waiting(j: Job): string | undefined {
    return j.waitingFor ?? (j.state === "connecting" ? this.openings.get(j.args.hostId)?.waiting : undefined);
  }

  // ── 끊기 ────────────────────────────────────────────────────────────────

  private disconnect({ id, adapter, hostId, sessionId, closed: ended }: Attachment) {
    this.attachments.delete(id);
    let closed = !ended && this.closeUnused(adapter, sessionId);
    if (ended) {
      // 끊긴 뒤 Dolgate 가 그 탭을 다시 붙이는 중이거나 벌써 붙였을 수 있다. 에이전트가 연 것이면 그것도 거둔다.
      this.options.windows?.closeDesktop?.(sessionId, hostId);
      for (const again of adapter.sessionsOf(hostId)) closed = this.closeUnused(adapter, again) || closed;
    }
    return {
      closed,
      ...(closed || ended
        ? {}
        : { message: "You left this desktop. The user (or another agent) is using it, so it stays open." }),
    };
  }

  /** 에이전트가 연 세션이고 아무 대화도 쓰지 않으면 닫는다. */
  private closeUnused(adapter: DesktopAdapter, sessionId: string): boolean {
    if (
      !this.options.control.isAgentOwned(sessionId) ||
      [...this.attachments.values()].some((item) => item.sessionId === sessionId)
    )
      return false;
    // 탭부터 치운다. 세션만 끊으면 창은 갑자기 끊긴 것으로 보고 다시 로그인한다.
    this.options.windows?.closeDesktop?.(sessionId, adapter.hostOf(sessionId) ?? "");
    adapter.disconnect(sessionId);
    return true;
  }

  /** 고른 화면에서 에이전트를 모두 뗀다. 에이전트가 연 것은 닫는다. */
  private leave(chosen: (hostId: string) => boolean) {
    for (const [hostId, opening] of this.openings)
      if (chosen(hostId)) opening.reject(new Fault("cancelled"));
    for (const attachment of [...this.attachments.values()])
      if (chosen(attachment.hostId)) this.attachments.delete(attachment.id);
    for (const j of this.running.keys()) if (chosen(j.hostId)) j.controller.abort();
    // 대화가 끝나 아무도 붙어 있지 않은 것도 에이전트가 연 것이면 닫는다.
    for (const adapter of Object.values(this.options.adapters))
      for (const host of this.options.hosts())
        if (host.kind === adapter.kind && chosen(host.id))
          for (const sessionId of adapter.sessionsOf(host.id)) this.closeUnused(adapter, sessionId);
  }

  /** 모두 뗀다(MCP 끄기, 연결 모두 종료, 볼트 잠금). */
  closeAll() {
    if (this.busy) this.leave(() => true);
  }

  /** 이 호스트(도장)에서 뗀다. */
  close(stamp: string) {
    if (this.busy) this.leave((hostId) => this.stampOf(hostId) === stamp);
  }

  /** 호스트 권한이 바뀌었다. 막은 호스트에서는 떨어진다. */
  accessChanged() {
    if (this.busy) this.leave((hostId) => this.options.access(hostId) === "block");
  }

  /** 대화가 끝났다(에이전트가 꺼졌다). 붙어 있던 것만 떼고 탭은 남긴다 — 사용자가 이어서 볼 수 있다. */
  conversationEnded(conversation: string) {
    for (const [id, attachment] of this.attachments)
      if (attachment.conversation === conversation) this.attachments.delete(id);
    for (const [j, owner] of this.running) if (owner === conversation) j.controller.abort();
  }

  private get busy() {
    return this.running.size > 0 || this.connectedHosts().length > 0;
  }

  /** 에이전트가 붙어 있거나 에이전트가 열어 둔 화면이 있는 호스트. */
  private connectedHosts(): string[] {
    const hosts = new Set([...this.attachments.values()].filter((item) => !item.closed).map((item) => item.hostId));
    const { control } = this.options;
    for (const sessionId of control.agentOwned())
      for (const adapter of Object.values(this.options.adapters)) {
        const hostId = adapter.hostOf(sessionId);
        if (hostId) hosts.add(hostId);
      }
    return [...hosts];
  }

  isConnected(hostId: string) {
    return this.connectedHosts().includes(hostId);
  }

  /** 붙어 있는 호스트들의 도장(활동 화면이 이것으로 묶는다). */
  connections(): string[] {
    return this.connectedHosts().flatMap((hostId) => this.stampOf(hostId) ?? []);
  }

  private stampOf(hostId: string) {
    try {
      return this.options.describe(hostId).stamp;
    } catch {
      return undefined;
    }
  }

  // ── 화면 ────────────────────────────────────────────────────────────────

  /** 그림은 작업에 따로 두고(오래 들고 있지 않는다) 나머지를 결과로 준다. */
  private show(j: Job, { picture, changed: _changed, ...shot }: Shot & { picture?: Picture }) {
    j.picture = picture;
    return shot;
  }

  private region(screen: DesktopScreen, a: Args) {
    return a.region && areaIn(screen.frame(a.frameId!), a.region, "region");
  }

  private async screenshot(j: Job, screen: DesktopScreen): Promise<Shot> {
    const { signal } = j.controller;
    if (!j.args.region) return screen.shoot(signal);
    try {
      const region = this.region(screen, j.args);
      await screen.confirm(screen.frame(j.args.frameId!), signal);
      return await screen.shoot(signal, { region });
    } catch (error) {
      throw await this.withScreen(j, screen, error);
    }
  }

  /** 옛 그림의 자리를 가리켰으면 새 화면 전체를 함께 준다. */
  private async withScreen(j: Job, screen: DesktopScreen, error: unknown) {
    if (!(error instanceof Fault) || error.message !== "frame_outdated") return error;
    return this.fault(error.message, this.show(j, await screen.shoot(j.controller.signal)));
  }

  private async wait(j: Job, screen: DesktopScreen) {
    const { args } = j;
    const { signal } = j.controller;
    const limitMs = args.timeoutMs ?? DEFAULT_WAIT_MS;
    let outcome: { changed: boolean; stable: boolean };
    try {
      const frame = args.frameId === undefined ? undefined : screen.frame(args.frameId);
      const region = this.region(screen, args);
      if (args.until === "change") {
        // 에이전트가 본 그림에서 바뀌었는지 본다. 생각하는 사이에 끝난 일을 놓치지 않는다. 그림을 안 정했으면 지금부터다.
        if (!frame) await screen.mark(MARKS.start, signal);
        outcome = await screen.changed(frame?.mark ?? MARKS.start, { region, limitMs }, signal);
      } else outcome = await screen.quiet({ region, limitMs }, signal);
    } catch (error) {
      throw await this.withScreen(j, screen, error);
    }
    return { ...outcome, ...this.show(j, await screen.shoot(signal)) };
  }

  private async act(j: Job, { adapter, hostId }: Attachment, screen: DesktopScreen) {
    const host = this.options.host(hostId);
    if (host?.kind === "vnc" && host.viewOnly)
      throw this.fault("view_only", this.show(j, await screen.shoot(j.controller.signal)));
    const { actions, frameId, waitForStable, returnScreenshot, timeoutMs } = j.args;
    const { body, picture, failure } = await perform({
      adapter,
      control: this.options.control,
      screen,
      actions: actions!,
      frameId,
      waitForStable,
      returnScreenshot,
      timeoutMs,
      signal: j.controller.signal,
    });
    j.picture = picture;
    if (failure)
      throw new Fault(failure.message, { nextStep: nextSteps[failure.message], ...failure.detail, ...body });
    return body;
  }
}
