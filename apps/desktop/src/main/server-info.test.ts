import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createServerInfoReader,
  isServerInfoMissing,
  type ServerInfoRead,
} from "@shared";
import { fetchDesktopServerInfo } from "./server-info";
import { TeamApi, TeamApiError } from "./team-api";

const SERVER = "https://sync.example.com";
const INFO: ServerInfoRead = { kind: "info", info: { serverVersion: "1" } };

afterEach(() => {
  vi.unstubAllGlobals();
});

/** 부를 때마다 차례로 답하는 가짜 읽기 — 몇 번 읽었는지 센다. */
function fakeFetch(...answers: Array<ServerInfoRead | Error | Promise<ServerInfoRead>>) {
  const calls: string[] = [];
  const fetchInfo = vi.fn(async (serverUrl: string) => {
    calls.push(serverUrl);
    const answer = answers.length > 1 ? answers.shift()! : answers[0]!;
    if (answer instanceof Error) {
      throw answer;
    }
    return answer;
  });
  return { calls, fetchInfo };
}

describe("server info reader", () => {
  it("reads a server once and shares it, one request for callers at the same time", async () => {
    const fake = fakeFetch(INFO);
    const reader = createServerInfoReader({ fetchInfo: fake.fetchInfo });

    const [first, second] = await Promise.all([reader.read(SERVER), reader.read(SERVER)]);
    await reader.read(SERVER);

    expect(first).toBe(INFO);
    expect(second).toBe(INFO);
    expect(fake.calls).toEqual([SERVER]);
    expect(reader.peek(SERVER)).toBe(INFO);
    expect(reader.peek("https://other.example.com")).toBeNull();
  });

  it("keeps the answer until told to read fresh — sync start reads fresh, the rest share that answer", async () => {
    const fake = fakeFetch(INFO);
    const reader = createServerInfoReader({ fetchInfo: fake.fetchInfo });

    await reader.read(SERVER);
    // 시간이 지나도 다시 묻지 않는다 — 보낼 때마다 읽지 않는다.
    await reader.read(SERVER);
    expect(fake.calls).toHaveLength(1);

    // 동기화를 새로 시작한다(서버를 올렸을 수 있다) — 새로 한 번 읽는다.
    reader.invalidate(SERVER);
    await reader.read(SERVER);
    expect(fake.calls).toHaveLength(2);
  });

  it("does not remember a failed read — the next caller reads again", async () => {
    const fake = fakeFetch(new Error("502"), INFO);
    const reader = createServerInfoReader({ fetchInfo: fake.fetchInfo });

    await expect(reader.read(SERVER)).rejects.toThrow("502");
    expect(reader.peek(SERVER)).toBeNull();
    await expect(reader.read(SERVER)).resolves.toBe(INFO);
    expect(fake.calls).toHaveLength(2);
  });

  it("remembers that a server has no /api/info, like any answer", async () => {
    const fake = fakeFetch({ kind: "none" });
    const reader = createServerInfoReader({ fetchInfo: fake.fetchInfo });

    await expect(reader.read(SERVER)).resolves.toEqual({ kind: "none" });
    await reader.read(SERVER);
    expect(fake.calls).toHaveLength(1);
  });

  it("reads again after invalidate, and keeps no answer of a read sent before it", async () => {
    let answerOld!: (read: ServerInfoRead) => void;
    const old = new Promise<ServerInfoRead>((resolve) => {
      answerOld = resolve;
    });
    const fresh: ServerInfoRead = { kind: "info", info: { serverVersion: "2" } };
    const fake = fakeFetch(old, fresh);
    const reader = createServerInfoReader({ fetchInfo: fake.fetchInfo });

    const before = reader.read(SERVER);
    reader.invalidate(SERVER);
    const after = reader.read(SERVER);
    answerOld(INFO);

    await expect(before).resolves.toBe(INFO);
    await expect(after).resolves.toBe(fresh);
    expect(reader.peek(SERVER)).toBe(fresh);
    expect(fake.calls).toHaveLength(2);
  });

  it("forgets everything on clear, including a read on its way", async () => {
    let answer!: (read: ServerInfoRead) => void;
    const pending = new Promise<ServerInfoRead>((resolve) => {
      answer = resolve;
    });
    const fake = fakeFetch(INFO, pending, INFO);
    const reader = createServerInfoReader({ fetchInfo: fake.fetchInfo });
    await reader.read(SERVER);
    reader.invalidate(SERVER);

    const flying = reader.read("https://other.example.com");
    reader.clear();
    answer(INFO);
    await flying;

    expect(reader.peek(SERVER)).toBeNull();
    expect(reader.peek("https://other.example.com")).toBeNull();
  });

  // 데스크톱의 동기화는 주소를 끝 / 를 붙여 쓰고(new URL().toString()), 다른 곳은 출처로 쓴다. 같은 서버를 따로 읽지 않게 한다.
  it("takes addresses that differ only after the origin (a trailing slash, a path) as the same server", async () => {
    const fake = fakeFetch(INFO);
    const reader = createServerInfoReader({ fetchInfo: fake.fetchInfo });

    await reader.read("https://sync.example.com/");
    await reader.read("https://sync.example.com");
    await reader.read("https://sync.example.com/dolgate/");
    expect(fake.calls).toEqual(["https://sync.example.com/"]);
    reader.invalidate("https://sync.example.com");
    expect(reader.peek("https://sync.example.com/")).toBeNull();
    await reader.read("https://sync.example.com:8443/");
    expect(fake.calls).toHaveLength(2);
  });

  it("takes only 404, 405 and 501 as a server without /api/info", () => {
    expect([404, 405, 501].map(isServerInfoMissing)).toEqual([true, true, true]);
    expect([400, 401, 403, 500, 502, 503, 504].map(isServerInfoMissing)).toEqual(Array(7).fill(false));
  });
});

describe("reading server info on the desktop", () => {
  const answer = (response: () => Response) =>
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => response()),
    );

  it("gives the info, 'none' for a server without /api/info, and throws for any other failure", async () => {
    answer(() => Response.json({ serverVersion: "1.9" }));
    await expect(fetchDesktopServerInfo(SERVER)).resolves.toEqual({ kind: "info", info: { serverVersion: "1.9" } });

    for (const status of [404, 405, 501]) {
      answer(() => new Response("not here", { status }));
      await expect(fetchDesktopServerInfo(SERVER)).resolves.toEqual({ kind: "none" });
    }

    for (const status of [500, 502, 503]) {
      answer(() => new Response("<html>bad gateway</html>", { status }));
      await expect(fetchDesktopServerInfo(SERVER)).rejects.toThrow();
    }

    // 앞단이 200 에 HTML 을 실었다.
    answer(() => new Response("<html>maintenance</html>", { status: 200 }));
    await expect(fetchDesktopServerInfo(SERVER)).rejects.toThrow();
  });

  it("the team API calls a missing /api/info null and throws for a failure behind the proxy", async () => {
    const api = new TeamApi({} as never);
    const lease = { serverUrl: SERVER, accessToken: "", vaultEpoch: null, signal: new AbortController().signal, isActive: () => true };

    answer(() => new Response("not found", { status: 404 }));
    await expect(api.getServerInfo(lease)).resolves.toBeNull();

    answer(() => new Response("<html>502 Bad Gateway</html>", { status: 502 }));
    await expect(api.getServerInfo(lease)).rejects.toBeInstanceOf(TeamApiError);
  });
});
