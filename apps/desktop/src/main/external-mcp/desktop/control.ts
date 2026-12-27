// 사용자와 에이전트가 한 원격 화면을 같이 쓸 때의 규칙. 사용자가 먼저다.
//
// 사용자의 입력(ipc/rdp.ts·vnc.ts)과 에이전트의 입력(actions.ts)이 모두 여기를 지난다.
// - 에이전트가 조작하는 동안 사용자가 누르거나 굴리면 에이전트를 멈추고, 에이전트가 눌러 둔 것을 뗀 뒤 그 입력을 보낸다.
//   마우스를 움직이기만 하거나 보조 키(Ctrl 등)만 누른 것은 끼어든 것으로 보지 않는다.
// - 그동안 창 크기에 맞춘 해상도 요청과 클립보드 올리기는 미룬다.
// - 에이전트가 연 세션은 사용자가 한 번 조작하면 그때부터 사용자의 것이다.

import type { RdpManager } from "../../rdp-manager";
import type { VncManager } from "../../vnc-manager";
import { Fault } from "../fault";
import {
  rdpAdapter,
  vncAdapter,
  type DesktopAdapter,
  type DesktopInput,
  type DesktopKind,
  type WireInput,
} from "./adapter";
import { isModifier } from "./keys";

/** 사용자가 손을 뗀 뒤 에이전트가 다시 조작할 수 있기까지. */
const USER_REST_MS = 3000;
/** 누른 채로 이만큼 조용하면 떼는 알림을 놓친 것으로 본다. */
const STUCK_MS = 30_000;

interface Session {
  /** 도는 중인 에이전트의 조작. */
  turn?: Turn;
  /** 에이전트가 원격에 눌러 둔 것(떼는 입력). */
  held: Map<string, DesktopInput>;
  /** 사용자가 원격에 눌러 둔 것. */
  down: Map<string, WireInput>;
  /** 에이전트가 조작하는 동안 사용자가 누른 보조 키. 아직 보내지 않았다. */
  withheld: Map<string, WireInput>;
  /** 사용자의 포인터가 마지막으로 있던 자리. */
  pointer?: { x: number; y: number };
  /** 원격의 포인터가 사용자의 자리와 다르다(에이전트가 옮겼거나 사용자의 이동을 버렸다). */
  strayed: boolean;
  /** 버린 잠금 키 상태(RDP). */
  locks?: WireInput;
  /** 사용자가 마지막으로 누르거나 굴리거나 뗀 때. */
  lastUse: number;
  /** 사용자가 마지막으로 보조 키를 누른 때. 그것만으로는 쓰는 것으로 치지 않지만, 누르고 있는 동안은 기다린다. */
  heldSince: number;
  /** 에이전트가 열었고 사용자가 아직 조작하지 않았다. */
  agentOwned: boolean;
  /** 에이전트가 쓰는 동안 미뤄 둔 것. 종류마다 마지막 것만 남긴다. */
  postponed: Map<Postponed, () => void>;
}

/** 창 크기에 맞춘 해상도 요청, 이 컴퓨터의 클립보드 올리기. */
type Postponed = "resize" | "clipboard";

const inputId = (event: WireInput) => {
  switch (event.kind) {
    case "mouseButton":
      return `button ${event.button}`;
    case "key":
      return `key ${"scancode" in event ? event.scancode : event.keysym}`;
    case "unicode":
      return `character ${event.character}`;
    default:
      return event.kind;
  }
};

/** 에이전트의 조작 한 차례. 끝나면 눌러 둔 것이 남지 않는다. */
export class Turn {
  private readonly stopping = new AbortController();
  constructor(
    private readonly session: Session,
    private readonly adapter: DesktopAdapter,
    private readonly sessionId: string,
  ) {}

  /** 사용자가 끼어들면 멈춘다(이유는 user_takeover). */
  get signal() {
    return this.stopping.signal;
  }

  send(inputs: DesktopInput[]) {
    this.signal.throwIfAborted();
    const { held } = this.session;
    for (const input of inputs) {
      if (input.kind === "move" || input.kind === "wheel") this.session.strayed = true;
      if (input.kind !== "button" && input.kind !== "key") continue;
      const id = input.kind === "button" ? `button ${input.button}` : `key ${input.key.scancode} ${input.key.keysym}`;
      if (input.pressed) held.set(id, { ...input, pressed: false });
      else held.delete(id);
    }
    this.adapter.send(this.sessionId, this.adapter.encode(inputs));
  }

  /** 눌러 둔 것을 떼는 입력. 마지막에 누른 것부터다. */
  release(): WireInput[] {
    const inputs = [...this.session.held.values()].reverse();
    this.session.held.clear();
    return this.adapter.encode(inputs);
  }

  takenOver() {
    this.stopping.abort(new Fault("user_takeover"));
  }

  end() {
    const { session } = this;
    if (session.turn !== this) return;
    session.turn = undefined;
    // 사용자가 누르고 있던 보조 키와 잠금 키 상태는 이제 보낸다. 두면 다음 단축키가 그냥 글자가 된다.
    const rest = [...this.release(), ...takeWithheld(session)];
    if (rest.length) this.adapter.send(this.sessionId, rest);
    if (!session.agentOwned) for (const act of takePostponed(session)) act();
  }
}

function takeWithheld(session: Session): WireInput[] {
  const events = [...(session.locks ? [session.locks] : []), ...session.withheld.values()];
  session.locks = undefined;
  for (const [id, event] of session.withheld) session.down.set(id, event);
  session.withheld.clear();
  return events;
}

function takePostponed(session: Session) {
  const acts = [...session.postponed.values()];
  session.postponed.clear();
  return acts;
}

export class DesktopControl {
  private readonly sessions = new Map<string, Session>();
  /** 에이전트가 연 화면을 사용자가 처음 조작했다. */
  onTaken: ((sessionId: string) => void) | null = null;
  constructor(
    private readonly adapters: Record<DesktopKind, DesktopAdapter>,
    private readonly now: () => number = () => performance.now(),
  ) {
    for (const adapter of Object.values(adapters))
      adapter.subscribe((event) => {
        if (event.type === "closed") this.forget(event.sessionId);
      });
  }

  private of(sessionId: string): Session {
    let session = this.sessions.get(sessionId);
    if (!session) {
      session = {
        held: new Map(),
        down: new Map(),
        withheld: new Map(),
        strayed: false,
        lastUse: -Infinity,
        heldSince: -Infinity,
        agentOwned: false,
        postponed: new Map(),
      };
      this.sessions.set(sessionId, session);
    }
    return session;
  }

  /** 에이전트를 위해 여는 세션이다. 붙기 전에 적어 둔다. */
  openedByAgent(sessionId: string) {
    this.of(sessionId).agentOwned = true;
  }

  /** 끝났거나 붙지 못한 세션이다. */
  forget(sessionId: string) {
    this.sessions.delete(sessionId);
  }

  /** 에이전트가 닫아도 되는 세션인가. */
  isAgentOwned(sessionId: string) {
    return this.sessions.get(sessionId)?.agentOwned === true;
  }

  /** 에이전트가 열었고 사용자가 아직 조작하지 않은 세션들. */
  agentOwned(): string[] {
    return [...this.sessions].filter(([, session]) => session.agentOwned).map(([sessionId]) => sessionId);
  }

  /** 사용자가 이 화면을 마지막으로 쓴 때(없으면 -Infinity). 탭이 여럿일 때 고르는 데 쓴다. */
  lastUse(sessionId: string) {
    return this.sessions.get(sessionId)?.lastUse ?? -Infinity;
  }

  /**
   * 사용자가 보낸 입력에서 원격으로 보낼 것을 고른다. 에이전트가 조작하는 중이고 사용자가 끼어들었으면, 에이전트를 멈추고
   * 뒷정리까지 담아 돌려준다.
   */
  fromUser<E extends WireInput>(sessionId: string, events: E[]): E[] {
    const session = this.of(sessionId);
    const out: WireInput[] = [];
    for (const event of events) {
      if (event.kind === "mouseMove") {
        session.pointer = { x: event.x, y: event.y };
        if (session.turn) {
          session.strayed = true;
        } else {
          session.strayed = false;
          out.push(event);
        }
        continue;
      }
      if (event.kind === "locks") {
        // 서버는 이 신호를 받으면 눌린 키를 모두 뗀 것으로 본다. 에이전트가 누르고 있던 것이 풀린다.
        if (session.turn) session.locks = event;
        else out.push(event);
        continue;
      }
      if (event.kind === "mouseMoveScreen") continue;

      const id = inputId(event);
      if (event.kind !== "wheel" && !event.pressed) {
        const pressed = session.down.delete(id);
        if (session.withheld.delete(id)) continue;
        // 화면은 포인터나 포커스를 잃으면 버튼과 키를 뗀다. 에이전트가 누르고 있는 것까지 풀리지 않게, 조작 중에는 사용자가
        // 누른 것만 뗀다.
        if (pressed || !session.turn) out.push(event);
        if (pressed) session.lastUse = this.now();
        continue;
      }
      const modifier =
        event.kind === "key" && isModifier("scancode" in event ? event.scancode : event.keysym);
      if (modifier && session.turn) {
        session.withheld.set(id, event);
        continue;
      }
      if (!modifier) {
        const { turn } = session;
        if (turn) {
          session.turn = undefined;
          turn.takenOver();
          out.push(...turn.release(), ...takeWithheld(session));
        }
        // RDP 의 버튼과 휠에는 좌표가 없다. 에이전트가 두고 간 자리에 찍히지 않게 사용자의 자리를 먼저 보낸다.
        if (session.strayed && session.pointer && event.kind !== "key" && event.kind !== "unicode") {
          out.push({ kind: "mouseMove", ...session.pointer });
          session.strayed = false;
        }
        session.lastUse = this.now();
        if (session.agentOwned) {
          session.agentOwned = false;
          this.onTaken?.(sessionId);
        }
        // 이제 사용자가 쓰는 화면이다. 미뤄 둔 것을 이 입력 다음에 한다.
        for (const act of takePostponed(session)) queueMicrotask(act);
      }
      if (event.kind !== "wheel") session.down.set(id, event);
      if (modifier) session.heldSince = this.now();
      out.push(event);
    }
    return out as E[];
  }

  /**
   * 사용자의 창이 스스로 보내는 것(해상도 요청, 클립보드 올리기). 에이전트가 보는 화면이 그사이 바뀌거나, 사용자가 탭을
   * 보기만 했는데 클립보드가 넘어가지 않게, 사용자가 쓸 때까지 미룬다.
   */
  fromWindow(sessionId: string, what: Postponed, act: () => void) {
    if (this.isUsers(sessionId)) act();
    else this.of(sessionId).postponed.set(what, act);
  }

  /** 지금 사용자가 쓰는 화면인가(에이전트가 조작하는 중이 아니고, 에이전트가 열어 혼자 쓰는 것도 아니다). */
  isUsers(sessionId: string) {
    const session = this.sessions.get(sessionId);
    return !session || (!session.turn && !session.agentOwned);
  }

  /** 사용자가 지금 이 화면을 쓰고 있는가. */
  private inUse({ lastUse, heldSince, down }: Session) {
    const now = this.now();
    return now - lastUse < USER_REST_MS || (down.size > 0 && now - Math.max(lastUse, heldSince) < STUCK_MS);
  }

  /** 에이전트의 조작을 시작한다. 사용자가 쓰는 중이면 user_active 다. */
  begin(adapter: DesktopAdapter, sessionId: string): Turn {
    const session = this.of(sessionId);
    if (session.turn) throw new Fault("session_busy");
    if (this.inUse(session)) throw new Fault("user_active");
    if (session.down.size) {
      // 떼는 알림을 놓친 것들이다. 남겨 두면 에이전트의 글자가 단축키가 된다.
      const stuck = [...session.down.values()].map((event) => ({ ...event, pressed: false }) as WireInput);
      session.down.clear();
      adapter.send(sessionId, stuck);
    }
    const turn = new Turn(session, adapter, sessionId);
    session.turn = turn;
    return turn;
  }
}

/** 앱에 하나. 두 관리자의 원격 화면을 사용자와 에이전트가 이것으로 나눠 쓴다. */
export function remoteScreens(rdpManager: RdpManager, vncManager: VncManager) {
  const adapters = { rdp: rdpAdapter(rdpManager), vnc: vncAdapter(vncManager) };
  return { adapters, control: new DesktopControl(adapters) };
}

export type RemoteScreens = ReturnType<typeof remoteScreens>;
/** 사용자의 조작을 받는 쪽(ipc/rdp.ts·vnc.ts)이 쓰는 부분. */
export type ScreenControl = Pick<
  DesktopControl,
  "openedByAgent" | "forget" | "fromUser" | "fromWindow" | "isUsers"
>;
