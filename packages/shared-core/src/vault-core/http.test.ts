import { afterEach, describe, expect, it, vi } from "vitest";
import { sendSyncRequest, type SyncTransport } from "./http";

interface Sent {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | undefined;
}

/** 차례로 이 답을 준다. */
function answering(...answers: Response[]): Sent[] {
  const sent: Sent[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    sent.push({ url, method: init.method!, headers: init.headers as Record<string, string>, body: init.body as string | undefined });
    return answers.shift()!;
  });
  return sent;
}

const transport = (refresh: SyncTransport["refresh"] = async () => "새 토큰"): SyncTransport => ({
  serverUrl: "https://sync.example.test/",
  headers: async () => ({ "X-Dolgate-Client": "test" }),
  token: () => "토큰",
  refresh,
});

describe("동기화 요청 하나", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("이 앱의 이름과 토큰을 붙여 보내고, 답의 ETag 와 본문을 준다", async () => {
    const sent = answering(Response.json({ hosts: [] }, { headers: { etag: '"r1"' } }));
    await expect(sendSyncRequest(transport(), { method: "GET", path: "/sync?since=3", headers: { "If-None-Match": '"r0"' } })).resolves.toEqual({
      status: 200,
      etag: '"r1"',
      body: { hosts: [] },
    });
    expect(sent).toEqual([
      {
        url: "https://sync.example.test/sync?since=3",
        method: "GET",
        headers: { "X-Dolgate-Client": "test", "Cache-Control": "no-cache", "If-None-Match": '"r0"', Authorization: "Bearer 토큰" },
        body: undefined,
      },
    ]);
  });

  it("올릴 때는 본문을 JSON 으로 보낸다", async () => {
    const sent = answering(new Response(null, { status: 204 }));
    await expect(sendSyncRequest(transport(), { method: "POST", path: "/sync", body: { hosts: [1] } })).resolves.toEqual({ status: 204, etag: null, body: null });
    expect(sent[0]).toMatchObject({ body: '{"hosts":[1]}', headers: { "Content-Type": "application/json" } });
    expect(sent[0].headers).not.toHaveProperty("Cache-Control");
  });

  it("토큰이 만료됐으면 한 번만 갱신해 다시 보낸다", async () => {
    const sent = answering(new Response("", { status: 401 }), Response.json({ ok: true }));
    await expect(sendSyncRequest(transport(), { method: "GET", path: "/sync" })).resolves.toMatchObject({ status: 200, body: { ok: true } });
    expect(sent.map(({ headers }) => headers.Authorization)).toEqual(["Bearer 토큰", "Bearer 새 토큰"]);
    answering(new Response("", { status: 401 }), new Response("", { status: 401 }));
    await expect(sendSyncRequest(transport(), { method: "GET", path: "/sync" })).resolves.toMatchObject({ status: 401 });
  });

  it("서버가 갱신을 거절하면 401 이고, 갱신하러 닿지 못하면 던진다", async () => {
    answering(new Response("", { status: 401 }));
    await expect(sendSyncRequest(transport(async () => null), { method: "GET", path: "/sync" })).resolves.toEqual({ status: 401, etag: null, body: null });
    answering(new Response("", { status: 401 }));
    const offline = transport(() => Promise.reject(new TypeError("Network request failed")));
    await expect(sendSyncRequest(offline, { method: "GET", path: "/sync" })).rejects.toThrow("Network request failed");
  });

  it("바뀐 것이 없거나 JSON 이 아닌 답이면 본문이 없다", async () => {
    answering(new Response(null, { status: 304 }), new Response("<html>502</html>", { status: 502 }));
    await expect(sendSyncRequest(transport(), { method: "GET", path: "/sync" })).resolves.toMatchObject({ status: 304, body: null });
    await expect(sendSyncRequest(transport(), { method: "GET", path: "/sync" })).resolves.toMatchObject({ status: 502, body: null });
  });
});
