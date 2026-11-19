import { afterEach, describe, expect, it, vi } from "vitest";

// 팀 API 는 개인 동기화와 같은 규칙으로 토큰을 갱신하고 볼트 세대 거절을 올린다. 다른 실패는 서버의
// code 를 담아 던진다 — 팀 동기화가 "팀에서 빠짐"을 그것으로 가른다.

vi.mock("electron", () => ({
  app: { getPath: vi.fn(() => "/tmp"), getVersion: vi.fn(() => "1.9.14-test"), isPackaged: false },
  safeStorage: { isEncryptionAvailable: () => false },
}));

const { TeamApi, TeamApiError } = await import("./team-api");
const { SyncAuthenticationError, SyncVaultDekMismatchError } = await import("./sync-service");

function lease() {
  return {
    serverUrl: "https://sync.example.com",
    accessToken: "access-old",
    vaultEpoch: 5,
    signal: new AbortController().signal,
    isActive: () => true,
  };
}

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("TeamApi", () => {
  it("refreshes an expired token once and retries with the new one", async () => {
    const auth = {
      refreshSession: vi.fn(async () => ({ status: "authenticated" })),
      getAccessToken: () => "access-new",
      getClientIdentificationHeaders: () => ({ "X-Dolgate-Client": "desktop" }),
    };
    const seen: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: URL, init: RequestInit) => {
        const authorization = new Headers(init.headers).get("Authorization") ?? "";
        seen.push(authorization);
        return authorization === "Bearer access-new"
          ? json({ teams: [{ id: "t1", name: "Acme", role: "owner", wrappedTeamDek: "", dataFloor: 0 }] }, 200)
          : json({ error: "token is expired" }, 401);
      }),
    );

    const teams = await new TeamApi(auth).listTeams(lease());

    expect(seen).toEqual(["Bearer access-old", "Bearer access-new"]);
    expect(auth.refreshSession).toHaveBeenCalledTimes(1);
    // 사본을 아직 안 올린 멤버는 빈 문자열로 온다.
    expect(teams).toEqual([expect.objectContaining({ id: "t1", role: "owner", wrappedTeamDek: null })]);
  });

  it("gives up as signed out when the refresh fails", async () => {
    const auth = {
      refreshSession: vi.fn(async () => ({ status: "unauthenticated" })),
      getAccessToken: () => "access-new",
      getClientIdentificationHeaders: () => ({}),
    };
    vi.stubGlobal("fetch", vi.fn(async () => json({ error: "token is expired" }, 401)));

    await expect(new TeamApi(auth).listTeams(lease())).rejects.toBeInstanceOf(SyncAuthenticationError);
  });

  it("takes an owners-only refusal as a team error, not as a sign-in problem", async () => {
    const auth = {
      refreshSession: vi.fn(async () => ({ status: "authenticated" })),
      getAccessToken: () => "access-new",
      getClientIdentificationHeaders: () => ({}),
    };
    const api = new TeamApi(auth);
    const ownersOnly = () => json({ error: "owners only", code: "team_owner_only" }, 403);
    const fetchOwnersOnly = vi.fn(async () => ownersOnly());
    vi.stubGlobal("fetch", fetchOwnersOnly);

    const refused = await api.renameTeam(lease(), "t1", "Renamed").catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(TeamApiError);
    expect(refused).toMatchObject({ status: 403, code: "team_owner_only", message: "팀 소유자만 할 수 있습니다." });
    expect(auth.refreshSession).not.toHaveBeenCalled();
    expect(fetchOwnersOnly).toHaveBeenCalledTimes(1);

    // 토큰이 만료돼 갱신한 뒤에 받은 거절도 같다.
    const responses = [json({ error: "token is expired" }, 401), ownersOnly()];
    vi.stubGlobal("fetch", vi.fn(async () => responses.shift()!));
    await expect(api.renameTeam(lease(), "t1", "Renamed")).rejects.toMatchObject({
      name: "TeamApiError",
      code: "team_owner_only",
    });
    expect(auth.refreshSession).toHaveBeenCalledTimes(1);
  });

  it("keeps the server's code, and reports a vault epoch rejection like personal sync does", async () => {
    const auth = {
      refreshSession: vi.fn(),
      getAccessToken: () => "access-old",
      getClientIdentificationHeaders: () => ({}),
    };
    const api = new TeamApi(auth);

    vi.stubGlobal("fetch", vi.fn(async () => json({ error: "팀을 찾을 수 없습니다.", code: "team_not_found" }, 404)));
    const notFound = await api.getRecords(lease(), "t1", null).catch((error: unknown) => error);
    expect(notFound).toBeInstanceOf(TeamApiError);
    expect(notFound).toMatchObject({ status: 404, code: "team_not_found", message: "팀을 찾을 수 없습니다." });

    let epochHeader: string | null = null;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: URL, init: RequestInit) => {
        epochHeader = new Headers(init.headers).get("X-Dolgate-Vault-Epoch");
        return json({ error: "동기화 암호가 초기화되었습니다.", code: "vault_dek_mismatch" }, 409);
      }),
    );
    // 빈 칸은 보내지 않는다(나눠 보내기, ④) — 레코드 하나를 싣는다.
    const onePref = { hostPrefs: [{ id: "h1", encrypted_payload: "{}", updated_at: "2026-11-13T00:00:00.000Z" }] };
    await expect(api.putPrivate(lease(), "t1", onePref)).rejects.toBeInstanceOf(SyncVaultDekMismatchError);
    expect(epochHeader).toBe("5");
    expect(auth.refreshSession).not.toHaveBeenCalled();
  });

  it("words a team error it knows in the app's language and keeps the server's text otherwise", async () => {
    const api = new TeamApi({
      refreshSession: vi.fn(),
      getAccessToken: () => "access-old",
      getClientIdentificationHeaders: () => ({}),
    });
    const failWith = (body: unknown, status: number) => vi.stubGlobal("fetch", vi.fn(async () => json(body, status)));

    failWith({ error: "transfer first", code: "team_owner_must_transfer" }, 409);
    await expect(api.getRecords(lease(), "t1", null)).rejects.toMatchObject({
      code: "team_owner_must_transfer",
      message: "다른 멤버가 남아 있으면 소유권을 넘긴 뒤에 나갈 수 있습니다.",
    });

    // 더 새 서버의 code 나 code 없는 실패는 서버가 쓴 글 그대로다.
    failWith({ error: "새 서버의 규칙입니다.", code: "team_future_rule" }, 409);
    await expect(api.getRecords(lease(), "t1", null)).rejects.toMatchObject({
      code: "team_future_rule",
      message: "새 서버의 규칙입니다.",
    });
    failWith({ error: "code 없는 실패입니다." }, 400);
    await expect(api.getRecords(lease(), "t1", null)).rejects.toMatchObject({ code: null, message: "code 없는 실패입니다." });
  });

  // 서버 앞의 리버스 프록시는 본문이 크면 서버에 닿기 전에 HTML 413 을 준다 — code 가 없다. 그것도 '요청이 너무
  // 큼'으로 봐야 기록·녹화가 같은 요청을 끝없이 다시 보내지 않는다.
  it("takes a proxy's 413 without a code as a request that is too large, and keeps the server's own 413 code", async () => {
    const api = new TeamApi({
      refreshSession: vi.fn(),
      getAccessToken: () => "access-old",
      getClientIdentificationHeaders: () => ({}),
    });
    const nginx413 =
      "<html>\r\n<head><title>413 Request Entity Too Large</title></head>\r\n<body>\r\n<center><h1>413 Request Entity Too Large</h1></center>\r\n<hr><center>nginx</center>\r\n</body>\r\n</html>\r\n";
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(nginx413, { status: 413, headers: { "content-type": "text/html" } })),
    );
    const event = { id: "6e0a1b2c-3d4e-4f60-8a7b-9c0d1e2f3a4b", createdAt: "2026-11-17T00:00:00.000Z", payload: "x" };
    await expect(api.appendTeamEvents(lease(), "t1", [event])).rejects.toMatchObject({
      status: 413,
      code: "team_request_too_large",
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => json({ error: "녹화가 한 개 최대를 넘었습니다.", code: "team_replay_too_large" }, 413)),
    );
    await expect(api.putTeamReplayExtra(lease(), "t1", "r1", "snapshot", 1, new Uint8Array(4))).rejects.toMatchObject({
      status: 413,
      code: "team_replay_too_large",
    });

    // 다른 상태의 code 없는 실패는 그대로 code 가 없다.
    vi.stubGlobal("fetch", vi.fn(async () => new Response("<html>bad gateway</html>", { status: 502 })));
    await expect(api.appendTeamEvents(lease(), "t1", [event])).rejects.toMatchObject({ status: 502, code: null });
  });

  // 압축 프록시(nginx gzip·Cloudflare)는 ETag 를 W/ 로 약하게 바꾼다. 서버가 낸 모양으로 되돌려 둬야 다음 요청에
  // 그대로 돌려줘도 옛 서버까지 같은 값으로 본다.
  it("reads a proxy-weakened ETag in the form the server sent", async () => {
    const api = new TeamApi({
      refreshSession: vi.fn(),
      getAccessToken: () => "access-old",
      getClientIdentificationHeaders: () => ({}),
    });
    const weak = (body: unknown, etag: string) =>
      new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json", etag } });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: URL) =>
        new URL(String(url)).pathname.endsWith("/sync/watch")
          ? weak({ revision: 4, infoRevision: 2, privateRevision: 7 }, 'W/"t4.i2.p7"')
          : weak({ hosts: [] }, 'W/"3"'),
      ),
    );

    await expect(api.getRecords(lease(), "t1", null)).resolves.toMatchObject({ etag: '"3"' });
    await expect(api.watch(lease(), "t1", null, new AbortController().signal)).resolves.toMatchObject({
      etag: '"t4.i2.p7"',
    });
  });
});
