/** 기기 하나 — 앱을 별도 프로세스로 켜고 끄고 시킨다. 저장한 것은 폴더에 남아, 다른 버전의 앱으로 이어서 켤 수 있다. */
import { fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { createWriteStream, mkdirSync } from "node:fs";
import path from "node:path";
import type { AppAccount, Fault, Records } from "./apps/serve.ts";
import type { AppKind } from "./build.ts";

export interface AppOnDisk {
  kind: AppKind;
  version: string;
  file: string;
}

export interface DeviceOptions {
  name: string;
  folder: string;
  app: AppOnDisk;
  account: AppAccount;
  /** 이 기기의 시계가 얼마나 앞서는가. 늦으면 음수. */
  clockOffsetMs?: number;
}

export interface StartOptions {
  app?: AppOnDisk;
  account?: AppAccount;
  /** 연결이 끊긴 채 켜면 false. */
  online?: boolean;
}

export const PERSONAL = "personal";
/** 이만큼 기다려도 답이 없으면 멈춘 것이다. */
const ANSWER_LIMIT_MS = 60_000;

export class Device {
  readonly name: string;
  private process: ChildProcess | null = null;
  private waiting = new Map<number, { command: string; resolve(value: unknown): void; reject(error: Error): void }>();
  private asked = 0;
  private app: AppOnDisk;
  private readonly options: DeviceOptions;

  constructor(options: DeviceOptions) {
    this.options = options;
    this.name = options.name;
    this.app = options.app;
  }

  get kind(): AppKind {
    return this.app.kind;
  }

  get version(): string {
    return this.app.version;
  }

  get account(): AppAccount {
    return this.options.account;
  }

  /** 켠다. app 을 주면 그 버전으로 업데이트한(또는 되돌린) 것이고, account 를 주면 새로 로그인한 것이다. */
  async start({ app = this.app, account = this.options.account, online = true }: StartOptions = {}): Promise<this> {
    this.app = app;
    this.options.account = account;
    const { folder, clockOffsetMs = 0 } = this.options;
    mkdirSync(folder, { recursive: true });
    const log = createWriteStream(path.join(folder, "app.log"), { flags: "a" });
    const child = fork(app.file, [], {
      cwd: folder,
      env: { ...process.env, DATA_DIR: folder, DOLSSH_USER_DATA_DIR: folder, APP_VERSION: app.version, DEVICE_NAME: this.name, CLOCK_OFFSET_MS: String(clockOffsetMs) },
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
    child.stdout!.pipe(log);
    child.stderr!.pipe(log);
    this.process = child;
    const ready = new Promise<void>((resolve) => {
      child.on("message", (message: { ready?: true; id: number; value?: unknown; error?: string }) => {
        if (message.ready) {
          resolve();
          return;
        }
        const { command, ...asked } = this.waiting.get(message.id)!;
        this.waiting.delete(message.id);
        if (message.error === undefined) asked.resolve(message.value);
        else asked.reject(new Error(`${this.label} could not ${command}: ${message.error}`));
      });
    });
    child.on("exit", (code) => {
      this.waiting.forEach(({ command, reject }) => reject(new Error(`${this.label} exited (${code}) during ${command}; see ${path.join(folder, "app.log")}`)));
      this.waiting.clear();
      this.process = null;
    });
    await Promise.race([ready, once(child, "exit").then(([code]) => Promise.reject(new Error(`${this.label} did not start (${code}); see ${path.join(folder, "app.log")}`)))]);
    await this.setOnline(online);
    await this.call("open", account);
    return this;
  }

  get label(): string {
    return `${this.name} (${this.app.kind} ${this.app.version})`;
  }

  call<T = void>(command: string, ...given: unknown[]): Promise<T> {
    const id = (this.asked += 1);
    const answer = new Promise<unknown>((resolve, reject) => {
      if (!this.process) {
        reject(new Error(`${this.label} is off; cannot ${command}`));
        return;
      }
      const timer = setTimeout(() => reject(new Error(`${this.label} did not answer ${command}`)), ANSWER_LIMIT_MS);
      const settle = <A>(done: (value: A) => void) => (value: A) => {
        clearTimeout(timer);
        done(value);
      };
      this.waiting.set(id, { command, resolve: settle(resolve), reject: settle(reject) });
      this.process.send({ id, command, given });
    });
    return answer as Promise<T>;
  }

  /** 사용자가 앱을 끈다. */
  async quit(): Promise<void> {
    const child = this.process;
    if (child) {
      const exited = once(child, "exit");
      await this.call("quit");
      await exited;
    }
  }

  /** 앱이 갑자기 죽는다. */
  async kill(): Promise<void> {
    const child = this.process;
    if (child) {
      const exited = once(child, "exit");
      child.kill("SIGKILL");
      await exited;
    }
  }

  async restart(options?: StartOptions): Promise<this> {
    await this.quit();
    return this.start(options);
  }

  sync = () => this.call("sync");
  status = () => this.call<{ status: string; error: string | null; pending: boolean }>("status");
  records = (vaultId = PERSONAL) => this.call<Records>("records", vaultId);
  create = (kind: string, id: string, fields: object = {}, vaultId = PERSONAL) => this.call<string>("create", vaultId, kind, id, fields);
  edit = (kind: string, id: string, fields: object, vaultId = PERSONAL) => this.call("edit", vaultId, kind, id, fields);
  remove = (kind: string, id: string, vaultId = PERSONAL) => this.call("remove", vaultId, kind, id);
  /** 다음 버전처럼, 다른 버전이 모르는 칸이나 종류를 쓴다. */
  write = (kind: string, id: string, fields: object, vaultId = PERSONAL) => this.call("write", vaultId, kind, id, fields);
  setOnline = (online: boolean) => this.call("setOnline", online);
  failNextPushes = (...faults: Fault[]) => this.call("failNextPushes", faults);
  pushCount = () => this.call<number>("pushCount");
  takePushed = () => this.call<string[]>("takePushed");
  takeRequests = () => this.call<string[]>("takeRequests");

  /** 앱이 보이는 기록 하나. 없으면 undefined. */
  async show(kind: string, id: string, vaultId = PERSONAL): Promise<Record<string, any> | undefined> {
    return (await this.records(vaultId))[kind]?.find((record) => (kind === "secrets" ? record.secretRef : record.id) === id);
  }
}
