import { describe, expect, it } from "vitest";
import type { HostSecretInput } from "./client-api";
import type { AuthType } from "./models";
import { teamSshLogin, type TeamHostCredentials } from "./team-member-prefs";

const KEY = { privateKeyPem: "TEAM-KEY", passphrase: "team-phrase" };
const PASSWORD = { password: "team-pw" };

type Case = [string, AuthType, HostSecretInput | null, TeamHostCredentials, { authType: AuthType; secrets: HostSecretInput }];

describe("팀 SSH 호스트에 붙을 때의 방식과 비밀값", () => {
  it.each<Case>([
    // 내 것만으로 붙는다.
    ["내가 고른 방식의 것이 있으면 내 것만 쓴다", "privateKey", KEY, { authType: "password", password: "mine" }, { authType: "password", secrets: { password: "mine" } }],
    ["팀과 같은 방식의 것이 있어도 그렇다", "password", PASSWORD, { password: "mine" }, { authType: "password", secrets: { password: "mine" } }],
    ["비밀값을 쓰지 않는 방식에서는 넣은 것을 그대로 쓴다", "agent", null, { password: "mine" }, { authType: "agent", secrets: { password: "mine" } }],
    // 팀 것에 얹는다.
    ["이름만 두면 팀 것으로 붙는다", "privateKey", KEY, { username: "alice" }, { authType: "privateKey", secrets: KEY }],
    ["키 암호만 내 것이면 팀 키에 얹는다", "privateKey", KEY, { passphrase: "mine" }, { authType: "privateKey", secrets: { privateKeyPem: "TEAM-KEY", passphrase: "mine" } }],
    ["인증서만 내 것이면 팀 키에 얹는다", "certificate", { ...KEY, certificateText: "OLD" }, { certificateText: "mine" }, { authType: "certificate", secrets: { ...KEY, certificateText: "mine" } }],
    ["방식만 고르면 비밀값은 팀 것이다", "password", { ...PASSWORD, ...KEY }, { authType: "privateKey" }, { authType: "privateKey", secrets: { ...PASSWORD, ...KEY } }],
    // 접속하며 비밀번호나 키를 넣어 둔 뒤에 팀이 방식을 바꿨다.
    ["팀 계정이면 팀이 바꾼 키로 붙는다", "privateKey", KEY, { password: "mine" }, { authType: "privateKey", secrets: { ...KEY, password: "mine" } }],
    ["팀 계정이면 팀이 바꾼 비밀번호로 붙는다", "password", PASSWORD, { privateKeyPem: "mine" }, { authType: "password", secrets: { ...PASSWORD, privateKeyPem: "mine" } }],
    ["이름이 같으면 팀 계정이다", "privateKey", KEY, { username: "deploy", password: "mine" }, { authType: "privateKey", secrets: { ...KEY, password: "mine" } }],
    ["내 계정이면 내 비밀번호로 붙는다", "privateKey", KEY, { username: "alice", password: "mine" }, { authType: "password", secrets: { password: "mine" } }],
    ["내 계정이면 내 키로 붙는다", "password", PASSWORD, { username: "alice", privateKeyPem: "mine" }, { authType: "privateKey", secrets: { privateKeyPem: "mine" } }],
    // 비밀번호를 빼고 공유했다.
    ["팀 것이 없으면 내 것에 든 것으로 붙는다", "privateKey", null, { password: "mine" }, { authType: "password", secrets: { password: "mine" } }],
    ["둘 다 없으면 팀의 방식으로 묻는다", "privateKey", null, { username: "alice" }, { authType: "privateKey", secrets: {} }],
  ])("%s", (_name, authType, teamSecrets, mine, expected) => {
    const login = teamSshLogin({ username: "deploy", authType }, teamSecrets, mine);
    expect({ ...login, secrets: JSON.parse(JSON.stringify(login.secrets)) }).toEqual(expected);
  });
});
