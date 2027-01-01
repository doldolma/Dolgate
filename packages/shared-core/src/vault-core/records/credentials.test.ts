import { describe, expect, it } from "vitest";
import type { HostSecretInput } from "../../client-api";
import type { SshHostRecord } from "../../models";
import { give, personalScope } from "./scope.test-support";

const ssh = (id: string, more: object = {}) => ({ id, kind: "ssh", label: id, hostname: "h", port: 22, username: "u", authType: "password", ...more });
const rdp = (id: string, more: object = {}) => ({ id, kind: "rdp", label: id, hostname: "h", port: 3389, ...more });
const shared = (secret: object) => [{ secretRef: "secret:1", label: "처음 것", ...secret }];

/** 볼트에 적힌 그대로. 화면에 보이는 것과 다를 수 있다. */
const written = ({ vault }: ReturnType<typeof personalScope>, id: string) => vault.get("hosts", id)!;
const contentOf = ({ hosts, credentials }: ReturnType<typeof personalScope>, id: string) => {
  const { secretRef, updatedAt, createdAt, ...content } = credentials.getById((hosts.getById(id) as SshHostRecord).secretRef!)! as unknown as Record<string, unknown>;
  return content;
};

describe("호스트 하나의 자격 증명 바꾸기", () => {
  it.each<[name: string, from: object, to: HostSecretInput, authType: "password" | "privateKey"]>([
    ["비밀번호", { password: "처음" }, { password: "새것" }, "password"],
    ["비밀번호에서 개인 키로", { password: "처음" }, { privateKeyPem: "키" }, "privateKey"],
  ])("같이 쓰던 것이면 이 호스트 것만 새로 만든다 — %s", (_name, from, to, authType) => {
    const scope = personalScope({ hosts: [ssh("a", { secretRef: "secret:1" }), ssh("b", { secretRef: "secret:1" })], secrets: shared(from) });
    const secretRef = scope.credentials.saveForHost("a", to, { label: "a 것", authType });
    expect(secretRef).not.toBe("secret:1");
    expect(written(scope, "a")).toMatchObject({ secretRef, authType });
    expect(contentOf(scope, "a")).toEqual({ label: "a 것", ...to });
    expect(written(scope, "b")).toMatchObject({ secretRef: "secret:1", authType: "password" });
    expect(contentOf(scope, "b")).toEqual({ label: "처음 것", ...from });
  });

  it("이 호스트만 쓰던 것이면 그 자리에서 고친다 — 이름은 그대로, 방식은 함께", () => {
    const scope = personalScope({ hosts: [ssh("a", { secretRef: "secret:1" }), ssh("b")], secrets: shared({ password: "처음" }) });
    expect(scope.credentials.saveForHost("a", { privateKeyPem: "키", passphrase: "암호" }, { label: "a 것", authType: "privateKey" })).toBe("secret:1");
    expect(scope.credentials.list()).toHaveLength(1);
    expect(contentOf(scope, "a")).toEqual({ label: "처음 것", privateKeyPem: "키", passphrase: "암호" });
    expect(written(scope, "a")).toMatchObject({ authType: "privateKey" });
  });

  it("저장된 개인 키를 바꾸면 앞 것을 남기고 새로 만든다. 같은 키면 그 자리에서 고친다", () => {
    const scope = personalScope({ hosts: [ssh("a", { authType: "privateKey", secretRef: "secret:1" })], secrets: shared({ privateKeyPem: "앞 키" }) });
    expect(scope.credentials.saveForHost("a", { privateKeyPem: "앞 키", passphrase: "암호" }, { label: "a 것", authType: "privateKey" })).toBe("secret:1");
    const secretRef = scope.credentials.saveForHost("a", { privateKeyPem: "새 키" }, { label: "a 것", authType: "privateKey" });
    expect(secretRef).not.toBe("secret:1");
    expect(scope.credentials.getById("secret:1")).toMatchObject({ privateKeyPem: "앞 키" });
  });

  it("걸린 것이 없거나 지워졌으면 새로 만든다. 호스트가 없으면 아무것도 만들지 않는다", () => {
    const scope = personalScope({ hosts: [ssh("a"), ssh("b", { secretRef: "secret:지워진 것" })] });
    for (const id of ["a", "b"]) {
      const secretRef = scope.credentials.saveForHost(id, { password: "새것" }, { label: id, authType: "password" });
      expect(written(scope, id)).toMatchObject({ secretRef });
    }
    expect(scope.credentials.saveForHost("없음", { password: "새것" }, { label: "없음", authType: "password" })).toBeNull();
    expect(scope.credentials.list()).toHaveLength(2);
  });

  it("RDP 는 종류와 계정까지 담고, 같이 쓰는 다른 호스트는 그대로다", () => {
    const account = { kind: "rdp", username: "admin", domain: "CORP", password: "처음" } as const;
    const scope = personalScope({ hosts: [rdp("a", { secretRef: "secret:1" }), rdp("b", { secretRef: "secret:1" })], secrets: shared(account) });
    scope.credentials.saveForHost("a", { ...account, password: "새것" }, { label: "a 것", authType: null });
    expect(contentOf(scope, "a")).toEqual({ label: "a 것", ...account, password: "새것" });
    expect(contentOf(scope, "b")).toEqual({ label: "처음 것", ...account });
    expect(written(scope, "a")).not.toHaveProperty("authType");
  });

  it("이력에는 한 묶음으로 남는다", () => {
    const saves = { count: 0 };
    const scope = personalScope(
      { hosts: [ssh("a", { secretRef: "secret:1" })], secrets: shared({ password: "처음" }) },
      { history: { deviceId: () => "기기", save: () => ({ set: `저장 ${(saves.count += 1)}` }) } },
    );
    scope.credentials.saveForHost("a", { privateKeyPem: "키" }, { label: "a 것", authType: "privateKey" });
    const lines = scope.vault.list("changes") as unknown as Array<{ kind: string; changes: Array<{ set: string; fields?: object }> }>;
    expect(new Set(lines.flatMap(({ changes }) => changes.map(({ set }) => set))).size).toBe(1);
    expect(lines.find(({ kind }) => kind === "hosts")?.changes[0].fields).toMatchObject({ authType: ["password", "privateKey"] });
  });
});

describe("쓰는 호스트 모두에게 바꾸기", () => {
  const key = { privateKeyPem: "키" };
  const certificate = { ...key, certificateText: "인증서" };
  it.each([
    ["비밀번호에서 개인 키로", { password: "비밀" }, key, "password", "privateKey"],
    ["개인 키에서 비밀번호로", key, { password: "비밀" }, "privateKey", "password"],
    ["개인 키에서 인증서로", key, certificate, "privateKey", "certificate"],
    ["인증서에서 개인 키로", certificate, key, "certificate", "privateKey"],
  ])("붙는 방식이 달라지면 호스트에 적힌 방식도 바뀐다 — %s", (_name, from, to, before, after) => {
    const scope = personalScope({
      hosts: [ssh("a", { authType: before, secretRef: "secret:1" }), ssh("b", { authType: before, secretRef: "secret:1" }), ssh("남", { authType: before })],
      secrets: shared(from),
    });
    scope.credentials.save({ secretRef: "secret:1", label: "처음 것", ...to });
    expect(["a", "b", "남"].map((id) => written(scope, id).authType)).toEqual([after, after, before]);
  });

  it("방식이 그대로면 호스트는 건드리지 않는다 — 올릴 것도 생기지 않는다", () => {
    const scope = personalScope({
      hosts: [ssh("a", { secretRef: "secret:1" }), ssh("agent", { authType: "agent", secretRef: "secret:2" })],
      secrets: [...shared({ password: "처음" }), { secretRef: "secret:2", label: "둘", password: "비밀" }],
    });
    scope.credentials.save({ secretRef: "secret:1", label: "새 이름", password: "새것" });
    scope.credentials.save({ secretRef: "secret:2", label: "둘", ...key });
    expect(scope.vault.pending().map(({ kind, id }) => `${kind} ${id}`)).toEqual(["secrets secret:1", "secrets secret:2"]);
    expect(written(scope, "agent")).toMatchObject({ authType: "agent" });
  });
});

describe("방식이 이미 어긋난 호스트", () => {
  const mismatched = () => personalScope({ hosts: [ssh("a", { secretRef: "secret:1" })], secrets: shared({ privateKeyPem: "키" }) });

  it("자격 증명에 든 것에 맞춰 보인다. 볼트에는 적지 않아 올릴 것이 없다", () => {
    const { hosts, vault } = mismatched();
    expect(hosts.getById("a")).toMatchObject({ authType: "privateKey" });
    expect(hosts.list()).toMatchObject([{ authType: "privateKey" }]);
    expect(hosts.list()[0]).toBe(hosts.getById("a"));
    expect(vault.pending()).toEqual([]);
  });

  it("다른 기기가 자격 증명을 고치면 그때부터 맞춰 보인다", () => {
    const { hosts, vault } = personalScope({ hosts: [ssh("a", { secretRef: "secret:1" })], secrets: shared({ password: "비밀" }) });
    expect(hosts.list()).toMatchObject([{ authType: "password" }]);
    give(vault, { secrets: shared({ privateKeyPem: "키" }) });
    expect(hosts.list()).toMatchObject([{ authType: "privateKey" }]);
  });

  it("자격 증명을 다시 저장하면 적힌 것도 바로잡힌다 — 옛 앱도 붙는다", () => {
    const passphrase = { privateKeyPem: "키", passphrase: "암호" };
    const [one, all] = [mismatched(), mismatched()];
    one.credentials.saveForHost("a", passphrase, { label: "a", authType: "privateKey" });
    all.credentials.save({ secretRef: "secret:1", label: "처음 것", ...passphrase });
    expect([one, all].map((scope) => written(scope, "a").authType)).toEqual(["privateKey", "privateKey"]);
  });
});
