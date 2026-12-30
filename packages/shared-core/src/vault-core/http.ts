/** 동기화 요청 하나를 보낸다. 데스크톱과 폰이 같이 쓴다 — 토큰을 갱신하는 법만 저마다 넘긴다. */

export interface SyncHttpRequest {
  method: "GET" | "POST" | "PUT";
  path: string;
  headers?: Record<string, string>;
  body?: unknown;
  signal?: AbortSignal;
}

export interface SyncHttpResponse {
  status: number;
  etag: string | null;
  body: unknown;
}

export class SyncHttpError extends Error {
  constructor(readonly status: number) {
    super(`sync request failed: ${status}`);
    this.name = "SyncHttpError";
  }
}

/** 답이 제때 오지 않아 끊었다. 글은 비워 둔다 — 화면은 저마다의 문구를 쓴다. */
export class SyncTimeoutError extends Error {
  constructor() {
    super("");
    this.name = "SyncTimeoutError";
  }
}

export interface SyncTransport {
  serverUrl: string;
  /** 이 앱의 이름과 버전. */
  headers(): Record<string, string> | Promise<Record<string, string>>;
  token(): string;
  /** 토큰이 만료됐다 — 새 토큰을 준다. 서버가 거절했으면 null, 지금 물어볼 수 없으면(끊김) 던진다. */
  refresh(): Promise<string | null>;
}

/** 보내고, 토큰이 만료됐으면 한 번 갱신해 다시 보낸다. 앞단이 HTML 같은 것을 돌려주면 body 는 null 이다. */
export async function sendSyncRequest(transport: SyncTransport, request: SyncHttpRequest): Promise<SyncHttpResponse> {
  const { method, path, body, signal } = request;
  const url = new URL(path, transport.serverUrl).toString();
  const headers = {
    ...(await transport.headers()),
    // 안드로이드의 HTTP 캐시를 건너뛴다. 캐시는 서버의 304 를 저장해 둔 옛 본문으로 바꿔 200 인 척 넘긴다.
    ...(method === "GET" ? { "Cache-Control": "no-cache" } : {}),
    ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    ...request.headers,
  };
  const send = (token: string) =>
    fetch(url, {
      method,
      headers: { ...headers, Authorization: `Bearer ${token}` },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    });
  let response = await send(transport.token());
  if (response.status === 401) {
    const token = await transport.refresh();
    if (token === null) {
      return { status: 401, etag: null, body: null };
    }
    response = await send(token);
  }
  const empty = response.status === 204 || response.status === 304;
  return { status: response.status, etag: response.headers.get("etag"), body: empty ? null : parseJson(await response.text()) };
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}
