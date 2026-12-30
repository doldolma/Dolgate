/** 실제 서버 하나와 계정들. 기기는 여기서 만든다. */
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createWriteStream, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AppAccount } from "./apps/serve.ts";
import { buildApp, buildServer, loadCore, type AppKind } from "./build.ts";
import { Device, type AppOnDisk } from "./device.ts";
import { NEW_VERSION, NEXT_VERSION, RELEASES } from "./releases.ts";

export const APP_VERSIONS = [...RELEASES.map(({ version }) => version), NEW_VERSION, NEXT_VERSION];
export const SERVER_VERSIONS = [...RELEASES.filter(({ server }) => server).map(({ version }) => version), NEW_VERSION];

const core = await loadCore();
const apps = new Map<string, Promise<AppOnDisk>>();
const servers = new Map<string, string>();

/** 그 버전의 앱. 한 번 묶은 것은 다시 묶지 않는다. */
export function app(kind: AppKind, version: string): Promise<AppOnDisk> {
  const key = `${kind} ${version}`;
  if (!apps.has(key)) {
    apps.set(key, buildApp(kind, version).then((file) => ({ kind, version, file })));
  }
  return apps.get(key)!;
}

export interface Account extends AppAccount {
  password: string;
}

const PASSWORD = "versions-test-password";

export class World {
  readonly serverUrl: string;
  readonly devices: Device[] = [];
  private readonly folder: string;
  private readonly server: ChildProcess;
  private accounts = 0;

  private constructor(serverUrl: string, folder: string, server: ChildProcess) {
    this.serverUrl = serverUrl;
    this.folder = folder;
    this.server = server;
  }

  static async open(serverVersion: string = NEW_VERSION): Promise<World> {
    const binary = servers.get(serverVersion) ?? buildServer(serverVersion);
    servers.set(serverVersion, binary);
    for (let tries = 0; tries < 5; tries += 1) {
      const world = await World.tryOpen(binary);
      if (world) return world;
      // 고른 포트를 그 사이 다른 프로세스가 잡았다.
    }
    throw new Error(`sync-api ${serverVersion} did not start`);
  }

  private static async tryOpen(binary: string): Promise<World | null> {
    const folder = mkdtempSync(path.join(tmpdir(), "dolgate-versions-"));
    const port = await freePort();
    // 옛 서버는 한 주소에서 잇따라 로그인하면 막는다. 여기서는 모든 기기가 한 주소다.
    const often = { limit: 100_000, windowSeconds: 60 };
    writeFileSync(path.join(folder, "config.json"), JSON.stringify({ auth: { rateLimit: { login: often, signup: often, refresh: often } } }));
    const server = spawn(binary, [], {
      cwd: folder,
      env: {
        ...process.env,
        PORT: String(port),
        DATABASE_URL: `file:${path.join(folder, "sync.db")}`,
        AUTH_SIGNING_PRIVATE_KEY_PATH: path.join(folder, "signing.pem"),
        DOLSSH_API_CONFIG_PATH: path.join(folder, "config.json"),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const log = createWriteStream(path.join(folder, "server.log"));
    server.stdout!.pipe(log);
    server.stderr!.pipe(log);
    const world = new World(`http://127.0.0.1:${port}`, folder, server);
    while (server.exitCode === null) {
      // 다른 서버가 대신 답하는 것이 아닌지, 이 서버가 살아 있는지까지 본다.
      if (await fetch(`${world.serverUrl}/healthz`).then(({ ok }) => ok, () => false)) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        if (server.exitCode === null) return world;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    rmSync(folder, { recursive: true, force: true });
    return null;
  }

  /** 앱과 서버를 끄고 지운다. */
  async close(): Promise<void> {
    await Promise.all(this.devices.map((device) => device.kill()));
    const exited = once(this.server, "exit");
    this.server.kill();
    await exited;
    rmSync(this.folder, { recursive: true, force: true });
  }

  async api<T = any>(method: string, route: string, body?: object, account?: Account): Promise<T> {
    const response = await fetch(this.serverUrl + route, {
      method,
      headers: {
        "X-Dolgate-Client": "desktop",
        "X-Dolgate-Client-Version": NEW_VERSION,
        ...(body ? { "Content-Type": "application/json" } : {}),
        ...(account ? { Authorization: `Bearer ${account.accessToken}`, "X-Dolgate-Vault-Epoch": String(account.epoch) } : {}),
      },
      body: body && JSON.stringify(body),
    });
    if (!response.ok) {
      throw new Error(`${method} ${route}: ${response.status} ${await response.text()}`);
    }
    return (await response.json().catch(() => ({}))) as T;
  }

  /** 계정을 만들고 동기화 암호까지 정한다. */
  async signUp(): Promise<Account> {
    const email = `user${(this.accounts += 1)}@versions.test`;
    const { user, tokens } = await this.api("POST", "/auth/signup", { email, password: PASSWORD });
    const account: Account = { userId: user.id, email, password: PASSWORD, serverUrl: this.serverUrl, accessToken: tokens.accessToken, keyBase64: "", epoch: 0 };
    await this.setVaultKey(account);
    return account;
  }

  /** 새 볼트 열쇠를 정한다 — 처음이거나, 동기화 암호를 잃어 볼트를 초기화한 것이다. 서버의 개인 볼트가 비워진다. */
  async setVaultKey(account: Account): Promise<void> {
    const key = randomBytes(32);
    const setUp = (route: string) =>
      this.api<{ epoch: number; wrapRevision?: number }>(
        "POST",
        route,
        { wrappedDekBase64: randomBytes(60).toString("base64"), dekVerifierBase64: core.computeVaultDekVerifier(new Uint8Array(key)), kdf: core.createVaultKdfDescriptor(), expectedEpoch: account.epoch },
        account,
      );
    if (account.epoch) {
      const { epoch, wrapRevision } = await setUp("/auth/vault/reset");
      Object.assign(account, { epoch, keyBase64: key.toString("base64") });
      if (wrapRevision !== undefined) return;
      // 1.9.15 서버는 비우기만 한다. 열쇠는 따로 정한다.
    }
    const { epoch } = await setUp("/auth/vault");
    Object.assign(account, { epoch, keyBase64: key.toString("base64") });
  }

  /** 이 계정으로 로그인하고 볼트를 연다. */
  async login(account: Account): Promise<AppAccount> {
    const session = await this.api("POST", "/auth/login", { email: account.email, password: account.password });
    return { ...account, accessToken: session.tokens.accessToken, session };
  }

  /** 이 계정으로 로그인한 기기를 켠다. */
  async device(kind: AppKind, version: string, account: Account, { name = `${kind}-${version}`, clockOffsetMs = 0 } = {}): Promise<Device> {
    const [file, session] = await Promise.all([app(kind, version), this.login(account)]);
    const folder = path.join(this.folder, `${this.devices.length}-${name}`);
    const device = new Device({ name, folder, app: file, account: session, clockOffsetMs });
    this.devices.push(device);
    return device.start();
  }

  /** 켜 둔 기기. 이름은 따로 정하지 않았으면 "desktop-1.10.1" 처럼 앱과 버전이다. */
  named(name: string): Device {
    const device = this.devices.find((candidate) => candidate.name === name);
    if (!device) {
      throw new Error(`there is no device ${name}`);
    }
    return device;
  }

  /** 서버에 있는 그 종류의 기록들을 열어 본다. 지운 것은 뺀다. */
  async stored(account: Account, kind: string): Promise<Array<Record<string, any>>> {
    const records = (await this.api("GET", "/sync", undefined, account))[kind] ?? [];
    return records
      .filter(({ deleted_at }: { deleted_at?: string }) => !deleted_at)
      .map(({ encrypted_payload }: { encrypted_payload: string }) => core.openRecord(encrypted_payload, account.keyBase64));
  }

  /** 서버의 이 계정 자료가 몇 번째 판인가. 아무도 올리지 않으면 그대로다. */
  async revision(account: Account): Promise<string | null> {
    const response = await fetch(`${this.serverUrl}/sync`, { headers: { Authorization: `Bearer ${account.accessToken}`, "X-Dolgate-Client": "desktop", "X-Dolgate-Client-Version": NEW_VERSION } });
    await response.arrayBuffer();
    return response.headers.get("etag");
  }
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });
}
