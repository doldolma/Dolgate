const { generateKeyPairSync } = require("node:crypto");

/** 종류마다 하나씩, 서로 엮인 것(점프·터널·스니펫·포워딩·DNS·워크스페이스)까지 만든다. */
const makeEverything = (page) =>
  page.evaluate(async (privateKeyPem) => {
    const api = window.dolssh;
    const ssh = { kind: "ssh", port: 22, username: "ubuntu", authType: "password", groupName: null, tags: [] };
    const snippet = await api.snippets.create({ label: "시작", command: "cd /srv && ls -la", keyword: "s1" });
    await api.groups.create("회사", null);
    await api.groups.create("서버", "회사");
    await api.groups.saveNotes("회사/서버", { text: "그룹 메모", expectedRevision: null });
    const jump = await api.hosts.create({ ...ssh, label: "점프", hostname: "10.0.0.1" }, { password: " 앞뒤 빈칸 " });
    const main = await api.hosts.create(
      {
        ...ssh, label: "한글 서버", hostname: "srv.example.test", port: 2222, username: "운영자", groupName: "회사/서버", tags: ["prod", "한글"],
        jumpHostId: jump.id, jumpHostIds: [jump.id], startupCommand: { type: "snippet", snippetId: snippet.id }, agentForwarding: true,
        env: [{ key: "GREETING", value: "x=y;'\" 한글" }],
      },
      { password: "p@ss \"word\" 1" },
    );
    await api.hosts.saveNotes(main.id, { text: "여러 줄\n메모", expectedRevision: null });
    const key = await api.hosts.create({ ...ssh, label: "키", hostname: "10.0.0.3", authType: "privateKey" }, { privateKeyPem, passphrase: "키 암호" });
    await api.hosts.create({ ...ssh, label: "같이 쓰는 인증 정보", hostname: "10.0.0.4", secretRef: main.secretRef });
    await api.hosts.create(
      { kind: "rdp", label: "원격 윈도우", hostname: "10.0.0.7", port: 3390, groupName: null, tags: [], audioEnabled: true, microphoneEnabled: true, colorDepth: 16, adminSession: true, useAllMonitors: true },
      { kind: "rdp", username: "user", domain: "CORP", password: "rdp-1" },
    );
    await api.hosts.create(
      { kind: "vnc", label: "원격 화면", hostname: "127.0.0.1", port: 5901, groupName: null, tags: [], shared: false, viewOnly: true, imageQuality: "lossless", sshTunnelHostId: jump.id },
      { kind: "vnc", username: "user", password: "vnc-1" },
    );
    await api.hosts.create({
      kind: "serial", label: "시리얼", groupName: null, tags: [], transport: "local", devicePath: "/dev/tty.usb1", host: null, port: null, baudRate: 115200, dataBits: 7,
      parity: "even", stopBits: 2, flowControl: "rts-cts", transmitLineEnding: "crlf", localEcho: true, localLineEditing: true,
    });
    const forward = { hostId: main.id, transport: "ssh", bindAddress: "127.0.0.1" };
    const rule = await api.portForwards.create({ ...forward, label: "db", mode: "local", bindPort: 15432, targetHost: "db.internal", targetPort: 5432 });
    await api.portForwards.create({ ...forward, label: "socks", mode: "dynamic", bindPort: 1080 });
    await api.dnsOverrides.create({ type: "linked", hostname: "db.example.test", portForwardRuleId: rule.id });
    const leaf = (id, host) => ({ id, kind: "leaf", target: { kind: "host", hostId: host.id, label: host.label } });
    await api.savedWorkspaces.create({ name: "작업대", favorite: true, groupName: "회사", root: { id: "r", kind: "split", axis: "horizontal", ratio: 0.3, first: leaf("a", main), second: leaf("b", key) } });
  }, generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs1", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } }).privateKey);

/** 비교할 것을 모두 모은다. 언제 만들고 고쳤는지와 그 차례는 옮긴 쪽에서 새로 정해진다. */
const everything = (page) =>
  page.evaluate(async () => {
    const api = window.dolssh;
    const hosts = await api.hosts.list();
    const credentials = {};
    for (const host of hosts) {
      if (host.secretRef) credentials[host.label] = await api.keychain.load(host.secretRef);
    }
    const byId = (records) => Object.fromEntries(records.map((record) => [record.id, record]));
    const all = {
      hosts: byId(hosts), credentials, groups: byId(await api.groups.list()), forwards: byId((await api.portForwards.list()).rules),
      dns: byId(await api.dnsOverrides.list()), snippets: byId(await api.snippets.list()), workspaces: byId(await api.savedWorkspaces.list()),
    };
    return JSON.parse(JSON.stringify(all, (name, value) => (["createdAt", "updatedAt"].includes(name) ? undefined : value)));
  });

module.exports = { everything, makeEverything };
