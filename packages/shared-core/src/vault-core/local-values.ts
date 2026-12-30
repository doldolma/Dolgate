import type { JsonObject } from "./json-merge";

/** 이 기기에만 두는 값의 이름. */
export type LocalValueName =
  /** 워크스페이스를 마지막으로 연 때. */
  | "workspaceOpenedAt"
  /** 호스트 키를 마지막으로 본 때. */
  | "knownHostSeenAt"
  /** 팀 호스트의 터미널 테마. */
  | "hostTheme"
  /** 팀 tailnet 에 이 기기에서 로그인한 계정. */
  | "tailnetLogin"
  /** 팀 tailnet 의 auth key. 사람의 인증 정보라 팀에 올리지 않는다. */
  | "tailnetAuthKey"
  /** 팀 정적 AWS 프로필의 열쇠. 위와 같다. */
  | "awsKey";

/**
 * 볼트의 기록에 딸렸지만 이 기기에만 두는 값. 올리지 않는다. 그 기록이나 볼트가 없어지면 함께 지운다.
 */
export class LocalValues {
  /** 값이 하나라도 바뀌면 오른다. */
  version = 0;

  constructor(
    private values: Readonly<JsonObject>,
    private readonly onChange: () => void,
  ) {}

  /** 저장해 둔 것을 담는다. 앱을 켤 때 한 번. */
  load(values: Readonly<JsonObject>): void {
    this.values = values;
    this.version += 1;
  }

  get<T>(name: LocalValueName, recordId: string): T | null {
    return ((this.values[keyOf(name, recordId)] as T | undefined) ?? null) as T | null;
  }

  set(name: LocalValueName, recordId: string, value: unknown): void {
    const key = keyOf(name, recordId);
    if (JSON.stringify(this.values[key] ?? null) === JSON.stringify(value ?? null)) {
      return;
    }
    const { [key]: _had, ...rest } = this.values;
    this.replace(value === null || value === undefined ? rest : { ...rest, [key]: value });
  }

  /** 없어진 기록들의 값을 지운다. */
  forget(recordIds: ReadonlySet<string>): void {
    const kept = Object.entries(this.values).filter(([key]) => !recordIds.has(key.slice(key.indexOf(":") + 1)));
    if (kept.length < Object.keys(this.values).length) {
      this.replace(Object.fromEntries(kept));
    }
  }

  clear(): void {
    this.replace({});
  }

  stored(): Readonly<JsonObject> {
    return this.values;
  }

  private replace(values: Readonly<JsonObject>): void {
    this.values = values;
    this.version += 1;
    this.onChange();
  }
}

function keyOf(name: LocalValueName, recordId: string): string {
  return `${name}:${recordId}`;
}
