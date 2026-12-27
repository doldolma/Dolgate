// 에이전트가 보낸 조작 목록: 검사하고, 순서대로 실행하고, 기록에 남길 요약을 만든다.

import type { McpDesktopStep } from "../../../common/external-mcp";
import type { ScreenArea } from "../../remote-snapshot";
import { badArgument, Fault } from "../fault";
import type { DesktopAdapter, DesktopInput, WheelDirection } from "./adapter";
import type { DesktopControl, Turn } from "./control";
import { CTRL, ENTER, parseKey, SHIFT, withShift, type DesktopKey } from "./keys";
import {
  MARKS,
  pause,
  toRemoteArea,
  toRemotePoint,
  type DesktopScreen,
  type Frame,
  type Picture,
} from "./screen";

export type DesktopAction = { type: string } & Record<string, unknown>;

const MAX_ACTIONS = 50;
const MAX_TEXT = 4000;
export const MAX_TIMEOUT_MS = 120_000;
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_WAIT_MS = 5000;
/** 끝에서 화면이 조용해지기를 기다리는 한도. */
const LAST_WAIT_MS = 5000;
/** 붙여넣었거나 나눠 친 글자가 나타나 멈추기를 기다리는 한도. */
const TEXT_WAIT_MS = 2000;
/** 글자와 그에 이은 Enter 사이. 시작 메뉴와 실행 창은 친 글자를 찾아본 뒤에야 Enter 를 받는다(XFCE 는 0.14초까지 무시한다). */
const ENTER_GAP_MS = { least: 250, most: 650 };
/**
 * RDP 로 이보다 긴 글을 키로 이어 보내면 윈도우가 앞 글자를 되풀이해 조용히 틀린다(실측: 700자를 25자씩 나눠 쉬며 보내도
 * 12번 중 1번). 원격 클립보드에 싣고 붙여넣는다.
 */
const RDP_TYPED_MAX = 40;
const VNC_PART = 50;

/** 조작마다 받는 필드(필수, 선택). */
const FIELDS: Record<string, [string[], string[]?]> = {
  click: [["x", "y"], ["button"]],
  double_click: [["x", "y"]],
  right_click: [["x", "y"]],
  move: [["x", "y"]],
  drag: [["x", "y", "toX", "toY"]],
  scroll: [["x", "y", "direction"], ["amount"]],
  type_text: [["text"]],
  key_press: [["key"]],
  key_down: [["key"]],
  key_up: [["key"]],
  hotkey: [["keys"]],
  wait: [["ms"]],
  wait_for_screen_change: [[], ["region", "timeoutMs"]],
  wait_for_screen_stable: [[], ["region", "timeoutMs"]],
};
export const ACTION_TYPES = Object.keys(FIELDS);
const BUTTONS: Record<string, number> = { left: 0, middle: 1, right: 2 };
const DIRECTIONS = ["up", "down", "left", "right"];

const inRange = (value: unknown, min: number, max: number) =>
  Number.isFinite(value) && (value as number) >= min && (value as number) <= max;

/** 필드 하나의 문제. 없으면 undefined. */
function fieldProblem(name: string, value: unknown): string | undefined {
  switch (name) {
    case "x":
    case "y":
    case "toX":
    case "toY":
      return inRange(value, 0, 65535) ? undefined : "must be a pixel in the picture.";
    case "amount":
      return inRange(value, 1, 50) ? undefined : "must be a number of wheel notches from 1 to 50.";
    case "ms":
      return inRange(value, 0, 30_000) ? undefined : "must be a number from 0 to 30000.";
    case "timeoutMs":
      return inRange(value, 1, MAX_TIMEOUT_MS) ? undefined : `must be a number from 1 to ${MAX_TIMEOUT_MS}.`;
    case "button":
      return Object.hasOwn(BUTTONS, value as string) ? undefined : "must be left, middle or right.";
    case "direction":
      return DIRECTIONS.includes(value as string) ? undefined : `must be one of ${DIRECTIONS.join(", ")}.`;
    case "region":
      return regionProblem(value);
    case "text":
      return typeof value !== "string" || !value
        ? "must be a non-empty string."
        : value.length > MAX_TEXT
          ? `must be at most ${MAX_TEXT} characters. Split it into several calls.`
          : value.includes("\0")
            ? "must not contain NUL characters."
            : undefined;
    case "key":
      return keyProblem(value);
    case "keys":
      return !Array.isArray(value) || !value.length || value.length > 6
        ? 'must be a list of 1 to 6 key names, such as ["CTRL","C"].'
        : value.map(keyProblem).find((problem) => problem);
  }
  return undefined;
}

function keyProblem(value: unknown) {
  return typeof value === "string" && parseKey(value)
    ? undefined
    : `has ${JSON.stringify(value)}, which is not a key name. Use names such as ENTER, TAB, ESC, F5, CTRL, WIN, UP or a character on a US keyboard. For other text use type_text.`;
}

export function regionProblem(value: unknown) {
  const region = value as Partial<ScreenArea> | null;
  return region &&
    typeof region === "object" &&
    inRange(region.x, 0, 65535) &&
    inRange(region.y, 0, 65535) &&
    inRange(region.width, 1, 65535) &&
    inRange(region.height, 1, 65535)
    ? undefined
    : "must be {x, y, width, height} in pixels of the picture.";
}

/** 그림의 픽셀을 쓰는 조작인가. 그러면 어느 그림인지(frameId) 알아야 한다. */
const usesPicture = (action: DesktopAction) => action.x !== undefined || action.region !== undefined;

/** 보내기 전에 모두 검사한다. 하나라도 틀리면 아무것도 보내지 않는다. */
export function checkActions(actions: unknown, frameId: unknown) {
  if (!Array.isArray(actions) || !actions.length || actions.length > MAX_ACTIONS)
    throw badArgument(`actions must be a list of 1 to ${MAX_ACTIONS} actions.`, "actions");
  for (const [index, action] of (actions as DesktopAction[]).entries()) {
    const wrong = (message: string) => badArgument(`actions[${index}] ${message}`, "actions");
    const fields = typeof action?.type === "string" && Object.hasOwn(FIELDS, action.type) ? FIELDS[action.type] : undefined;
    if (!fields) throw wrong(`must have a type, one of ${ACTION_TYPES.join(", ")}.`);
    const [required, optional = []] = fields;
    for (const name of required) if (action[name] === undefined) throw wrong(`(${action.type}) needs ${name}.`);
    for (const [name, value] of Object.entries(action)) {
      if (name === "type" || value === undefined) continue;
      if (!required.includes(name) && !optional.includes(name))
        throw wrong(
          `(${action.type}) does not take ${name}. It takes ${[...required, ...optional].join(", ") || "no other fields"}.`,
        );
      const problem = fieldProblem(name, value);
      if (problem) throw wrong(`(${action.type}) ${name} ${problem}`);
    }
    if (usesPicture(action) && frameId === undefined)
      throw frameRequired(`actions[${index}] (${action.type}) uses pixels of a picture`);
  }
}

export const frameRequired = (why: string) =>
  new Fault("frame_required", {
    field: "frameId",
    message: `${why}, so frameId must say which one.`,
    nextStep: "Nothing was sent. Give the frameId of the picture whose pixels you mean. Take a screenshot if you have none.",
  });

/** 전체 시간의 기본값. 기다리는 한도는 따로 더한다 — 그러지 않으면 느린 원격에서 대기가 중간에 끊긴다. */
export function timeoutOf(actions: DesktopAction[], timeoutMs?: number) {
  if (timeoutMs !== undefined) return timeoutMs;
  const waits = actions.reduce(
    (sum, { type, ms, text, timeoutMs: wait }) =>
      sum +
      Number(ms ?? 0) +
      (type.startsWith("wait_for") ? Number(wait ?? DEFAULT_WAIT_MS) : 0) +
      // 나눠 치면 부분마다 기다린다.
      (typeof text === "string" ? TEXT_WAIT_MS * Math.ceil(text.length / RDP_TYPED_MAX) : 0),
    0,
  );
  return Math.min(MAX_TIMEOUT_MS, DEFAULT_TIMEOUT_MS + waits);
}

/** 기록과 활동에 남기는 요약. 친 글자는 몇 자인지만 남는다. */
export function summarize(actions: DesktopAction[]): McpDesktopStep[] {
  const typesCharacter = (name: string) => [...name].length === 1 || name.toUpperCase() === "SPACE";
  return actions.map(({ type, text, key, keys }) => {
    if (typeof text === "string") return { type, chars: [...text].length };
    const names = (Array.isArray(keys) ? keys : key === undefined ? [] : [key]).map(String);
    if (!names.length) return { type };
    const characters = names.filter(typesCharacter);
    // 글자만 찍히는 조합(그냥, 또는 Shift 와 함께)은 친 글자다. 비밀번호를 한 글자씩 누를 수도 있다.
    return characters.length && names.every((name) => typesCharacter(name) || name.toUpperCase() === "SHIFT")
      ? { type, chars: characters.length }
      : { type, keys: names.map((name) => name.toUpperCase()).join("+") };
  });
}

interface Run {
  adapter: DesktopAdapter;
  sessionId: string;
  screen: DesktopScreen;
  turn: Turn;
  signal: AbortSignal;
  deadline: number;
  frame?: Frame;
  /** Shift 를 누르고 있다(key_down). */
  shift: boolean;
  /** 마지막 입력. 그 직전의 화면이 `since` 에 적혀 있다. */
  input?: { since: number; sentAt: number };
  /** 앞의 대기가 화면 전체가 조용한 것을 봤고, 그 뒤로 한 일이 없다. 다시 기다릴 까닭이 없다. */
  calm: boolean;
  /** 방금 넣었고 그 뒤로 기다리지 않은 글자. 붙여넣은 것은 원격이 가져가는 데 시간이 걸린다. */
  text?: "typed" | "pasted";
}

interface ActionResult {
  type: string;
  ok: boolean;
  ms: number;
  stable?: boolean;
  pasted?: boolean;
  note?: string;
}

type Step = (run: Run) => Promise<Partial<ActionResult> | void>;

/** 입력을 나눠 보낸다. 앞에서 지금 화면을 적어 두고, 뒤에서 보낸 때를 적는다. 숫자는 쉬는 시간(ms)이다. */
async function put(run: Run, parts: Array<DesktopInput[] | number>) {
  // 답을 기다리지 않는다. 코어는 부탁을 받은 순서대로 보므로 입력을 보내기 전의 화면이 적힌다.
  const marked = run.screen.mark(MARKS.input, run.signal);
  marked.catch(() => undefined);
  run.calm = false;
  run.text = undefined;
  for (const part of parts) {
    if (typeof part === "number") await pause(part, run.signal);
    else run.turn.send(part);
  }
  run.input = { since: MARKS.input, sentAt: performance.now() };
  await marked;
}

const point = (frame: Frame | undefined, x: unknown, y: unknown) => {
  const at = frame && toRemotePoint(frame, Math.floor(x as number), Math.floor(y as number));
  if (!at)
    throw badArgument(
      `${x},${y} is outside the picture ${frame?.id}, which is ${frame?.width}x${frame?.height}.`,
      "actions",
    );
  return at;
};

export const areaIn = (frame: Frame | undefined, region: unknown, field = "actions"): ScreenArea => {
  const area = frame && toRemoteArea(frame, region as ScreenArea);
  if (!area)
    throw badArgument(`region is outside the picture ${frame?.id}, which is ${frame?.width}x${frame?.height}.`, field);
  return area;
};

const press = (key: DesktopKey, pressed: boolean): DesktopInput => ({ kind: "key", key, pressed });

/** 넣은 글자가 화면에 나타나 멈추기를 기다린다. */
async function landed(run: Run) {
  await run.screen.quiet({ limitMs: TEXT_WAIT_MS }, run.signal, run.input);
  run.text = undefined;
}

const isEnter = ({ type, key }: DesktopAction) =>
  type === "key_press" && parseKey(key as string)?.key.scancode === ENTER.scancode;

/**
 * Enter. 방금 넣은 글자 뒤에서는 조금 띄운다. 느린 원격이면 글자가 화면에 나타날 만큼 띄워, 뒤의 변경 대기가 그 글자를 Enter 가
 * 바꾼 것으로 보지 않게 한다. 화면이 멈추기를 기다리지는 않는다 — 그사이 늦게 뜬 창이 글자 없이 Enter 만 받으면 엉뚱한 것이
 * 실행된다(윈도우 실행 창에 남아 있던 앞의 명령이 실행된 적이 있다).
 */
async function enter(run: Run) {
  const { text } = run;
  if (text)
    await pause(Math.min(ENTER_GAP_MS.most, Math.max(ENTER_GAP_MS.least, 1.2 * run.screen.fastest)), run.signal);
  await put(run, [[press(ENTER, true), press(ENTER, false)]]);
  if (text === "pasted") run.text = text;
}

/** 조작 하나를 실행할 함수로 바꾼다. 좌표는 여기서 원격 화면의 픽셀이 된다. */
function compile(action: DesktopAction, frame: Frame | undefined): Step {
  const { type } = action;
  switch (type) {
    case "click":
    case "double_click":
    case "right_click": {
      const at = point(frame, action.x, action.y);
      const button = type === "right_click" ? 2 : BUTTONS[(action.button as string) ?? "left"];
      const click = [[{ kind: "button", button, pressed: true, ...at }], 40, [{ kind: "button", button, pressed: false, ...at }], 40] as Array<DesktopInput[] | number>;
      return (run) => put(run, [[{ kind: "move", ...at }], 20, ...click, ...(type === "double_click" ? click : [])]);
    }
    case "move": {
      const at = point(frame, action.x, action.y);
      return (run) => put(run, [[{ kind: "move", ...at }]]);
    }
    case "drag": {
      const from = point(frame, action.x, action.y);
      const to = point(frame, action.toX, action.toY);
      // 한 번에 건너뛰면 끌기로 보지 않는 프로그램이 있다.
      const path = Array.from({ length: 10 }, (_, index): Array<DesktopInput[] | number> => {
        const part = (index + 1) / 10;
        const x = Math.round(from.x + (to.x - from.x) * part);
        const y = Math.round(from.y + (to.y - from.y) * part);
        return [[{ kind: "move", x, y }], 20];
      }).flat();
      return (run) =>
        put(run, [
          [{ kind: "move", ...from }], 30,
          [{ kind: "button", button: 0, pressed: true, ...from }], 60,
          ...path, 60,
          [{ kind: "button", button: 0, pressed: false, ...to }],
        ]);
    }
    case "scroll": {
      const at = point(frame, action.x, action.y);
      const direction = action.direction as WheelDirection;
      const notches = Array.from({ length: Number(action.amount ?? 3) }, (): Array<DesktopInput[] | number> => [
        [{ kind: "wheel", direction, ...at }], 15,
      ]).flat();
      return (run) => put(run, [[{ kind: "move", ...at }], ...notches]);
    }
    case "type_text":
      return typeText((action.text as string).replace(/\r\n?/g, "\n"));
    case "key_press": {
      if (isEnter(action)) return enter;
      const { key, shift } = parseKey(action.key as string)!;
      return (run) =>
        shift && !run.shift
          ? put(run, [[press(SHIFT, true), press(withShift(key), true), press(withShift(key), false), press(SHIFT, false)]])
          : put(run, [[press(run.shift ? withShift(key) : key, true), press(run.shift ? withShift(key) : key, false)]]);
    }
    case "key_down":
    case "key_up": {
      const { key } = parseKey(action.key as string)!;
      return async (run) => {
        await put(run, [[press(run.shift ? withShift(key) : key, type === "key_down")]]);
        if (key.scancode === SHIFT.scancode) run.shift = type === "key_down";
      };
    }
    case "hotkey": {
      const parsed = (action.keys as string[]).map((name) => parseKey(name)!);
      const shift = parsed.some(({ key, shift: needed }) => needed || key.scancode === SHIFT.scancode);
      const keys = parsed.map(({ key }) => (shift ? withShift(key) : key));
      // Shift 를 눌러야 나오는 기호(Ctrl + "+")면 Shift 를 끼워 넣는다.
      if (shift && !keys.some((key) => key.scancode === SHIFT.scancode)) keys.splice(-1, 0, SHIFT);
      return (run) => put(run, [keys.map((key) => press(key, true)), 30, [...keys].reverse().map((key) => press(key, false))]);
    }
    case "wait":
      return (run) => {
        run.calm = false;
        if (run.text === "typed") run.text = undefined;
        return pause(Number(action.ms), run.signal);
      };
    default: {
      const region = action.region === undefined ? undefined : areaIn(frame, action.region);
      return async (run) => {
        const wait = {
          region,
          limitMs: Math.min(Number(action.timeoutMs ?? DEFAULT_WAIT_MS), run.deadline - performance.now()),
        };
        if (type === "wait_for_screen_stable" && run.calm) return { stable: true };
        // 입력보다 앞에 있으면 에이전트가 본 그림에서, 그림도 없으면 시작할 때의 화면에서 바뀌었는지 본다.
        const since = run.input?.since ?? run.frame?.mark ?? MARKS.start;
        const { changed, stable } =
          type === "wait_for_screen_stable"
            ? await run.screen.quiet(wait, run.signal, run.input)
            : await run.screen.changed(since, wait, run.signal, run.input?.sentAt);
        if (type === "wait_for_screen_change" && !changed) throw new Fault("wait_timeout");
        run.calm = stable && !region;
        run.text = undefined;
        return { stable };
      };
    }
  }
}

function typeText(whole: string): Step {
  // 끝의 줄바꿈은 Enter 다. 글자와 따로 누른다.
  const submit = whole.endsWith("\n");
  const text = submit ? whole.slice(0, -1) : whole;
  const type = typeCharacters(text);
  return async (run) => {
    const result = text ? await type(run) : undefined;
    if (submit) await enter(run);
    return result;
  };
}

function typeCharacters(text: string): Step {
  const characters = [...text];
  const typed = (part: string[]) => part.map((character): DesktopInput => ({ kind: "character", character }));
  return async (run) => {
    if (run.adapter.kind === "vnc" || characters.length <= RDP_TYPED_MAX) {
      const size = run.adapter.kind === "vnc" ? VNC_PART : RDP_TYPED_MAX;
      const parts: Array<DesktopInput[] | number> = [];
      for (let at = 0; at < characters.length; at += size) parts.push(...(at ? [30] : []), typed(characters.slice(at, at + size)));
      await put(run, parts);
      run.text = "typed";
      return;
    }
    if (run.screen.clipboard) {
      run.adapter.setClipboard(run.sessionId, text.replace(/\n/g, "\r\n"));
      const paste = parseKey("v")!.key;
      // 원격이 새 클립보드를 알아챌 시간을 준다.
      await put(run, [400, [press(CTRL, true), press(paste, true), press(paste, false), press(CTRL, false)]]);
      run.text = "pasted";
      return { pasted: true };
    }
    for (let at = 0; at < characters.length; at += RDP_TYPED_MAX) {
      await put(run, [typed(characters.slice(at, at + RDP_TYPED_MAX))]);
      await landed(run);
    }
    return {
      note: "The remote clipboard is not available, so the text was typed. A busy Windows can mix up long typed text: check on the screen that it is right.",
    };
  };
}

export interface Batch {
  adapter: DesktopAdapter;
  control: DesktopControl;
  screen: DesktopScreen;
  actions: DesktopAction[];
  frameId?: string;
  waitForStable?: boolean;
  returnScreenshot?: boolean;
  timeoutMs?: number;
  /** 에이전트가 취소했다. */
  signal: AbortSignal;
}

/** 조작들을 순서대로 실행한다. 하나가 실패하면 뒤의 것은 하지 않고, 그래도 지금 화면은 준다. */
export async function perform(batch: Batch): Promise<{ body: Record<string, unknown>; picture?: Picture; failure?: Fault }> {
  const { adapter, control, screen, actions } = batch;
  const { sessionId } = screen;
  const start = performance.now();
  const limitMs = timeoutOf(actions, batch.timeoutMs);
  const limit = new AbortController();
  const timer = setTimeout(() => limit.abort(new Fault("timeout")), limitMs);
  const results: ActionResult[] = [];
  let failure: Fault | undefined;
  let stable: boolean | undefined;
  let turn: Turn | undefined;
  try {
    turn = control.begin(adapter, sessionId);
    const asked = AbortSignal.any([batch.signal, turn.signal]);
    const signal = AbortSignal.any([asked, limit.signal]);
    // 시작할 때의 화면을 적는다. 화면 크기도 이 답으로 확인한다.
    await screen.mark(MARKS.start, signal);
    const frame = batch.frameId === undefined ? undefined : screen.frame(batch.frameId);
    const steps = actions.map((action) => compile(action, usesPicture(action) ? frame : undefined));
    const run: Run = {
      adapter, sessionId, screen, turn, signal, frame,
      deadline: start + limitMs,
      shift: false,
      calm: false,
    };
    for (const [index, step] of steps.entries()) {
      const action = actions[index];
      const began = performance.now();
      const result: ActionResult = { type: action.type, ok: false, ms: 0 };
      results.push(result);
      try {
        // 붙여넣은 글은 원격이 다 가져간 뒤에 다음 것을 보낸다. 그 전에 다음 글을 실으면 클립보드가 덮인다.
        if (run.text === "pasted" && !isEnter(action) && !action.type.startsWith("wait")) await landed(run);
        if (frame && usesPicture(action)) await screen.confirm(frame, signal);
        Object.assign(result, await step(run), { ok: true });
      } finally {
        result.ms = Math.round(performance.now() - began);
      }
      if (result.stable !== undefined) stable = result.stable;
    }
    // 마지막이 기다리기였으면 에이전트가 볼 곳을 정한 것이다. 화면 전체를 한 번 더 기다리지 않는다.
    const last = actions.at(-1)!;
    const waited = last.type === "wait_for_screen_stable" || last.region !== undefined;
    if (batch.waitForStable === false) {
      if (run.text === "pasted") await landed(run);
    } else if (!run.calm && !waited)
      stable = (
        await screen.quiet({ limitMs: Math.min(LAST_WAIT_MS, Math.max(0, start + limitMs - performance.now())) }, asked, run.input)
      ).stable;
  } catch (error) {
    if (batch.signal.aborted || !(error instanceof Fault)) throw error;
    failure = error;
  } finally {
    clearTimeout(timer);
    turn?.end();
  }

  const failedIndex = results.findIndex((result) => !result.ok);
  const body: Record<string, unknown> = {
    completed: failedIndex < 0 ? results.length : failedIndex,
    ...(failedIndex < 0 ? {} : { failedIndex }),
    results,
    ...(stable === undefined ? {} : { stable }),
  };
  if (failure?.message === "session_closed") return { body, failure };
  if (batch.returnScreenshot === false && !failure)
    return { body: { ...body, changed: await screen.differs(MARKS.start, batch.signal), screen: "none" } };
  try {
    const { picture, changed, ...shot } = await screen.shoot(batch.signal, { since: MARKS.start });
    return { body: { ...body, changed, ...shot }, picture, failure };
  } catch (error) {
    if (!failure || batch.signal.aborted) throw error;
    // 화면까지 못 가져왔어도 먼저 난 실패를 알린다.
    return { body, failure };
  }
}
