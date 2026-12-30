/*
 * 앱 하나를 도는 프로세스의 공통 부분 — 부모(device.ts)가 시키는 일을 하나씩 하고, 시계와 연결을 시험이 정한 대로 만든다. 앱의 코드보다
 * 먼저 불러야 한다.
 */

/** 이 기기의 계정. 부모가 만들어 준다. */
export interface AppAccount {
  userId: string;
  email: string;
  serverUrl: string;
  accessToken: string;
  /** 개인 볼트의 열쇠. */
  keyBase64: string;
  epoch: number;
  /** 폰만 — 저장해 둔 로그인과 볼트 열쇠. */
  session?: object;
}

export type Records = Record<string, Array<Record<string, unknown>>>;

/** 부모가 시키는 일. 볼트는 "personal" 이거나 팀 id 다. */
export interface AppCommands {
  /** 켠다. 저장해 둔 것을 읽고 계정에 붙는다. */
  open(account: AppAccount): unknown;
  /** 지금 맞추고, 할 일이 없을 때까지 기다린다. */
  sync(): unknown;
  status(): { status: string; error: string | null; pending: boolean };
  /** 앱이 보이는 기록들. */
  records(vaultId: string): Records;
  create(vaultId: string, kind: string, id: string, fields: object): unknown;
  /** 앱의 화면이 하는 대로 고친다. */
  edit(vaultId: string, kind: string, id: string, fields: object): unknown;
  remove(vaultId: string, kind: string, id: string): unknown;
  logout(): unknown;
  /** 끈다. */
  quit(): unknown;
  [more: string]: (...given: never[]) => unknown;
}

// ── 시계 ─────────────────────────────────────────────────────────────────

const clockOffsetMs = Number(process.env.CLOCK_OFFSET_MS ?? 0);
if (clockOffsetMs) {
  const RealDate = Date;
  const now = () => RealDate.now() + clockOffsetMs;
  globalThis.Date = class extends RealDate {
    constructor(...given: []) {
      super(...((given.length ? given : [now()]) as []));
    }
    static now = now;
  } as DateConstructor;
}

// ── 연결 ─────────────────────────────────────────────────────────────────

/** 다음 올리기에 생길 일: 닿지 못함, 닿았지만 답을 못 받음, 같은 것이 두 번 감. */
export type Fault = "unsent" | "unanswered" | "twice";

const network = { online: true, bodyLimit: Infinity, faults: [] as Fault[], requests: [] as string[], pushed: [] as string[], pushCount: 0 };
const realFetch = globalThis.fetch;

globalThis.fetch = async (input, init) => {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input : input.url);
  const method = init?.method ?? "GET";
  const lost = () => new TypeError("fetch failed");
  if (!network.online) {
    throw lost();
  }
  const isPush = method !== "GET" && /\/(sync|me)$/.test(url.pathname);
  const fault = isPush ? network.faults.shift() : undefined;
  network.requests.push(`${method} ${url.pathname}${url.search}`);
  if (isPush) {
    network.pushCount += 1;
    network.pushed.push(...pushedRecords(String(init?.body)));
  }
  if (fault === "unsent") {
    throw lost();
  }
  if (isPush && Buffer.byteLength(String(init?.body)) > network.bodyLimit) {
    return new Response("<html><body>413 Request Entity Too Large</body></html>", { status: 413 });
  }
  if (fault === "twice") {
    await (await realFetch(input, init)).arrayBuffer();
  }
  const response = await realFetch(input, init);
  if (fault === "unanswered") {
    await response.arrayBuffer();
    throw lost();
  }
  // 기다리는 사이 연결이 끊겼으면 답도 오지 않는다.
  if (!network.online) {
    throw lost();
  }
  return response;
};

/** 올린 기록들 — "종류 id". */
function pushedRecords(body: string): string[] {
  const kinds = JSON.parse(body) as Record<string, unknown>;
  return Object.entries((kinds.records ?? kinds) as object).flatMap(([kind, records]) => (Array.isArray(records) ? records.map(({ id }) => `${kind} ${id}`) : []));
}

const networkCommands = {
  setOnline: (online: boolean) => void (network.online = online),
  failNextPushes: (faults: Fault[]) => void network.faults.push(...faults),
  /** 지난번에 물은 뒤로 보낸 요청. 기다리는 요청(watch)은 뺀다. */
  /** 서버 앞단이 이보다 큰 요청을 받지 않는다. */
  limitBodies: (bytes: number) => void (network.bodyLimit = bytes),
  /** 켠 뒤로 올린 횟수. */
  pushCount: () => network.pushCount,
  /** 지난번에 물은 뒤로 올린 기록. */
  takePushed: () => network.pushed.splice(0),
  takeRequests: () => network.requests.splice(0).filter((request) => !request.includes("/sync/watch")),
};

// ── 부모와 ────────────────────────────────────────────────────────────────

export function serve(commands: AppCommands): void {
  const all = { ...networkCommands, ...commands } as unknown as Record<string, (...given: unknown[]) => unknown>;
  process.on("message", async ({ id, command, given }: { id: number; command: string; given: unknown[] }) => {
    try {
      const run = all[command];
      if (!run) {
        throw new Error(`this app cannot ${command}`);
      }
      process.send!({ id, value: (await run(...given)) ?? null });
    } catch (error) {
      process.send!({ id, error: error instanceof Error ? (error.stack ?? error.message) : String(error) });
    }
    if (command === "quit") {
      process.disconnect();
      process.exit(0);
    }
  });
  process.on("disconnect", () => process.exit(0));
  process.send!({ ready: true });
}

export const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** 그렇게 될 때까지 기다린다. */
export async function until(check: () => boolean, what: string, limitMs = 10_000): Promise<void> {
  const deadline = performance.now() + limitMs;
  while (!check()) {
    if (performance.now() > deadline) {
      throw new Error(`waited too long: ${what}`);
    }
    await wait(5);
  }
}
