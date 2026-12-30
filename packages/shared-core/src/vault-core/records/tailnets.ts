import type { TailnetPayload, TailnetRecord } from "../../models";
import { compareText } from "../../text-compare";
import type { JsonObject } from "../json-merge";
import type { Vault } from "../vault";
import type { Hosts } from "./hosts";
import { created, RecordList } from "./record-list";

/** 등록한 tailnet. auth key 는 비밀이라 목록(listRecords)에는 있는지만 싣는다. 접속할 때 쓰는 것이 list 다. */
export class Tailnets extends RecordList<TailnetPayload> {
  constructor(
    vault: Vault,
    private readonly hosts: Hosts,
    overlays?: ReadonlyArray<{ readonly version: number }>,
  ) {
    super(vault, "tailnets", overlays);
  }

  protected show(record: JsonObject): TailnetPayload | null {
    const tailnet = record as unknown as TailnetPayload;
    if (typeof tailnet.label !== "string") {
      return null;
    }
    // 비운 칸(null)은 없는 칸으로 건넨다. 코어는 빈 것과 없는 것을 가른다.
    const filled = Object.fromEntries(Object.entries(record).filter(([, value]) => value !== null)) as unknown as TailnetPayload;
    return { ...filled, hasAuthKey: Boolean(tailnet.authKey), ephemeral: false };
  }

  protected compare(left: TailnetPayload, right: TailnetPayload): number {
    return compareText(left.createdAt, right.createdAt) || compareText(left.id, right.id);
  }

  /** 화면에 보일 목록 — auth key 를 뺀다. */
  listRecords(): TailnetRecord[] {
    return this.list().map(({ authKey: _secret, ...record }) => record);
  }

  /** 설정을 저장한다. authKey 를 주지 않으면 있던 것을 둔다. 빈 글이면 지운다. */
  save({ hasAuthKey: _known, ...record }: TailnetRecord, authKey?: string): TailnetRecord {
    const { id } = record;
    const saved = {
      label: record.label,
      controlUrl: record.controlUrl ?? null,
      tailnetName: record.tailnetName ?? null,
      loginName: record.loginName ?? null,
      // 1회용 열쇠가 많다. 노드를 앱과 함께 없애 달라고 하면 다음에 켤 때 그 열쇠로 다시 들어가지 못한다.
      ephemeral: false,
      ...(authKey === undefined ? {} : { authKey: authKey || null }),
    };
    const current = this.getById(id);
    this.vault.batch(() => {
      if (current) {
        this.edit(id, current, saved);
      } else {
        const filled = Object.fromEntries(Object.entries(saved).filter(([, value]) => value !== null));
        this.add(id, { id, ...filled, createdAt: record.createdAt ?? created().createdAt });
      }
      // 옛 앱은 열쇠가 있는지를 이 칸으로 안다.
      const stored = this.vault.get("tailnets", id)!;
      this.vault.put("tailnets", id, { ...stored, hasAuthKey: Boolean(stored.authKey) });
    });
    return this.listRecords().find((tailnet) => tailnet.id === id)!;
  }

  /** 지운다. 이 tailnet 을 지나던 호스트는 일반 네트워크로 돌린다. */
  removeMany(ids: readonly string[]): void {
    this.vault.batch(() => {
      super.removeMany(ids);
      ids.forEach((id) => this.hosts.clearTailnet(id));
    });
  }
}
