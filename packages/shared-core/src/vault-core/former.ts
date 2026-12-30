/** 옛 앱(1.10.1 까지)이 이 기기에 둔 기록을 볼트로 옮길 때 쓰는 것. 저장하던 모양은 플랫폼마다 달라 읽는 일은 앱이 한다. */
import type { JsonObject } from "./json-merge";
import { keyOf, type FormerRecord } from "./vault";

/** 옛 앱이 들고 있던, 기록마다 서버에 있는 시각(밀리초). */
export interface FormerPosition {
  serverAt?: Record<string, number>;
}

/** 옛 기록을 모은다. 서버에 있는 시각과 견줘 올린 것인지 안 올린 것인지 정한다. */
export class FormerRecords {
  readonly list: FormerRecord[] = [];

  constructor(private readonly position: FormerPosition | null | undefined) {}

  /** 지운 것이면 value 가 null 이다. */
  add(kind: string, id: unknown, value: JsonObject | null, updatedAt: unknown): void {
    // 옛 버전이 모양을 틀리게 남긴 것이 있다. 서버는 하나만 틀려도 함께 올린 것을 모두 받지 않는다. 시각을 읽을 수 없으면 가장 옛것이다.
    if (typeof id !== "string") {
      return;
    }
    const at = new Date(Date.parse(String(updatedAt)) || 0).toISOString();
    const known = this.position?.serverAt?.[keyOf(kind, id)];
    const serverAt = known === undefined ? null : known === Date.parse(at) ? at : new Date(known).toISOString();
    this.list.push({ kind, id, value, at, serverAt });
  }
}
