import {
  agentsMayEditNotes,
  changedFields,
  isKnownHostKind,
  listChangeSets,
  projectSecretMetadata,
  recordLabel,
  stripAwsProfileKeys,
  type ChangedKind,
  type ChangedRecord,
  type ChangeSet,
  type HostRecord,
  type ManagedAwsProfilePayload,
  type ManagedSecretPayload,
  type NotesRecord,
  type RecordChange,
  type SavedWorkspaceNode,
  type SavedWorkspaceRecord,
  type VaultChangedField,
  type VaultChangeItem,
  type VaultChangeRef,
  type VaultChangeSet,
  type VaultChangesPage,
  type VaultRestoredRecord,
  type VaultRestoreOutcome,
  type VaultRestoreOverwrite,
  type VaultRestoreSkipped,
} from "@shared";
import { t } from "./i18n";
import { CHANGE_LOG_SEAL, decodeSecretFromStorage } from "./secret-store";
import { changeDeviceId, getDesktopStateStorage, type DesktopVaultContents } from "./state-storage";
import type { VaultCatalog, VaultScope } from "./vault-catalog";
import { asOneRestore, currentSave, writeChange } from "./vault-history";
import { listHostReferences, type VaultReferenceKind } from "./vault-references";
import { vaultRootOf } from "./vault-root";
import { vaultRecord } from "./vault-write-times";

/*
 * 볼트 이력을 보고 복원한다. 개인·팀 볼트가 같다. 이력은 볼트 안에 있으므로(vault-history.ts) 서버에 묻지 않는다.
 *
 * - 복원: 고친 것은 그때 바뀐 필드만 이전 값으로 되돌리고, 지운 것은 지우기 직전의 내용으로 되살린다. 그것도 누가 언제
 *   복원했는지 이력에 남고 보통 올리기로 간다.
 * - 딸린 것: 되돌린 것이 가리키는데 지워진 것(비밀번호·점프 호스트·tailnet·AWS 프로필·시작 스니펫, 포워딩의 호스트, DNS 의
 *   포워딩, Workspace 의 호스트)은 지우기 직전의 내용으로 함께 되살린다.
 * - 덮기: 그 뒤에 다시 바뀐 것을 덮게 되면 그때만 화면이 묻는다(needs-confirm).
 */

/** 목록 한 번에 주는 묶음 수. */
const SETS_PER_PAGE = 30;

type Fields = Record<string, unknown>;

/** 볼트에 다시 쓸 레코드 하나 — 되돌리거나 되살린 내용 전부. */
interface Target {
  kind: ChangedKind;
  id: string;
  value: Fields;
}

export interface VaultHistoryServiceOptions {
  vaults: Pick<VaultCatalog, "getScope" | "assertCanEditVault">;
  /** 복원을 마친 뒤 — 기록을 남기고, 올리고, 창에 알린다. */
  onRestored(vaultId: string, outcome: Extract<VaultRestoreOutcome, { status: "restored" }>): void;
}

export class VaultHistoryService {
  private readonly storage = getDesktopStateStorage();

  constructor(private readonly options: VaultHistoryServiceOptions) {}

  /** 볼트에서 바뀐 것을 한 번에 저장한 묶음으로, 새것부터. */
  list(vaultId: string, query: { before?: string } = {}): VaultChangesPage {
    const history = this.open(vaultId);
    const start = query.before ? history.sets.findIndex(({ set }) => set === query.before) + 1 : 0;
    const page = history.sets.slice(start, start + SETS_PER_PAGE);
    return {
      sets: page.map((set) => history.view(set)),
      nextBefore: start + page.length < history.sets.length ? page[page.length - 1].set : null,
    };
  }

  /** 레코드 하나의 이력, 새것부터. */
  listRecord(vaultId: string, kind: ChangedKind, recordId: string): VaultChangeSet[] {
    const history = this.open(vaultId);
    return history.setsOf(kind, recordId).map((set) => history.view(set, { withNotes: true }));
  }

  async restore(
    vaultId: string,
    { set, record }: VaultChangeRef,
    options: { overwrite?: boolean } = {},
  ): Promise<VaultRestoreOutcome> {
    this.options.vaults.assertCanEditVault(vaultId);
    const scope = this.scopeOf(vaultId);
    const history = this.open(vaultId);
    const change = (record ? history.setsOf(record.kind, record.id) : history.sets).find((entry) => entry.set === set);
    if (!change) {
      throw new Error(t("vaultHistory.gone"));
    }

    const skipped: VaultRestoreSkipped[] = [];
    const wanted: Target[] = [];
    const overwrites: VaultRestoreOverwrite[] = [];
    for (const changed of change.records.filter(isRevertible)) {
      const target = history.targetOf(changed);
      if (!target) {
        skipped.push({ ...history.describe(changed.kind, changed.recordId), reason: "unreadable" });
      } else if (!history.isCurrent(target)) {
        wanted.push(target);
        const later = history.laterChange(changed);
        if (later) {
          overwrites.push({ ...history.describe(target.kind, target.id), by: later.by ?? null, at: later.time ?? null });
        }
      }
    }
    if (overwrites.length > 0 && !options.overwrite) {
      return { status: "needs-confirm", overwrites };
    }

    // 다른 볼트가 쓰는 id 와 이 빌드가 모르는 호스트 종류는 담지 않는다(받을 때와 같다).
    const outside = this.storage.collectRecordIdsOutsideVault(vaultId);
    const allowed = (targets: readonly Target[]) =>
      targets.filter((target) => {
        const reason = outside[target.kind].has(target.id)
          ? "other-vault"
          : target.kind === "hosts" && !isKnownHostKind((target.value as unknown as HostRecord).kind)
            ? "unreadable"
            : null;
        if (reason) {
          skipped.push({ ...history.describe(target.kind, target.id), reason });
        }
        return !reason;
      });
    const restored = allowed(wanted);
    const dependencies = allowed(history.dependenciesOf(wanted));
    if (restored.length + dependencies.length > 0) {
      await asOneRestore(() => this.write(vaultId, scope, history, [...dependencies, ...restored]));
    }
    const describe = (targets: readonly Target[]) => targets.map(({ kind, id }) => history.describe(kind, id));
    const outcome = {
      status: "restored" as const,
      restored: describe(restored),
      dependencies: describe(dependencies),
      skipped,
    };
    if (restored.length + dependencies.length > 0) {
      this.options.onRestored(vaultId, outcome);
    }
    return outcome;
  }

  private async write(vaultId: string, scope: VaultScope, history: OpenHistory, wanted: readonly Target[]): Promise<void> {
    const targets = wanted.map((target) => ({
      ...target,
      time: this.storage.restoreTime(vaultId, target.kind, target.id),
      gone: !history.has(target.kind, target.id),
    }));
    for (const target of targets) {
      if (target.kind === "secrets") {
        const secret = { ...target.value, updatedAt: target.time } as unknown as ManagedSecretPayload;
        await scope.secrets.save(target.id, JSON.stringify(secret));
        const { linkedHostCount: _count, updatedAt: _time, kind, username, domain, ...metadata } = projectSecretMetadata(secret, {
          linkedHostCount: 0,
          updatedAt: secret.updatedAt,
        });
        scope.secretMetadata.upsert({
          ...metadata,
          kind: kind ?? undefined,
          username: username ?? undefined,
          domain: domain ?? undefined,
        });
      } else if (target.kind === "awsProfiles") {
        const profile = { ...target.value, updatedAt: target.time } as unknown as ManagedAwsProfilePayload;
        const here = scope.awsProfiles.getPayloadById(target.id);
        // 키는 이력에 없다 — 이 기기에 있으면 그대로 둔다.
        scope.awsProfiles.upsert(
          profile.kind === "static" && here?.kind === "static"
            ? { ...profile, accessKeyId: here.accessKeyId, secretAccessKey: here.secretAccessKey }
            : profile,
        );
      }
    }
    this.storage.restoreVaultRecords(vaultId, targets);
    // 고친 것은 저장하며 이력에 남는다. 지웠던 것은 되살아나기만 해서 바뀐 필드가 없으므로 여기서 적는다.
    const revived = targets.filter(({ gone }) => gone);
    this.storage.updateState((state) => {
      for (const { kind, id, time } of revived) {
        writeChange(vaultRootOf(vaultId).data(state), changeDeviceId(state), kind, id, { ...currentSave(vaultId), time }, CHANGE_LOG_SEAL);
      }
    });
  }

  private open(vaultId: string): OpenHistory {
    this.scopeOf(vaultId);
    return new OpenHistory(this.storage.readVaultContents(vaultId));
  }

  private scopeOf(vaultId: string): VaultScope {
    const scope = this.options.vaults.getScope(vaultId);
    if (!scope) {
      throw new Error(t("teams.notOnDevice"));
    }
    return scope;
  }
}

function keyOf(kind: ChangedKind, id: string): string {
  return `${kind}\0${id}`;
}

function isAfter(left: string, right: string): boolean {
  return Date.parse(left) > Date.parse(right);
}

/** 되돌릴 것이 있는 변경인가 — 지운 것을 되살린 줄에는 없다(다시 없애려면 지우면 된다). */
function isRevertible({ change }: ChangedRecord): boolean {
  return Boolean(change.deleted ?? change.fields);
}

/** 이력과 지금 레코드를 함께 연 것 — 한 번의 물음 동안만 쓴다. */
class OpenHistory {
  /** 묶음, 새것부터. */
  readonly sets: ChangeSet[];
  /** 레코드마다의 변경, 새것부터. */
  private readonly changes = new Map<string, RecordChange[]>();

  constructor(private readonly vault: DesktopVaultContents) {
    const logs = vault.data.changes.map((log) => ({ ...log, changes: CHANGE_LOG_SEAL.open(log) }));
    this.sets = listChangeSets(logs);
    for (const { kind, recordId, changes } of logs) {
      const key = keyOf(kind, recordId);
      this.changes.set(key, [...(this.changes.get(key) ?? []), ...changes]);
    }
    for (const changes of this.changes.values()) {
      changes.sort((a, b) => Date.parse(b.time) - Date.parse(a.time));
    }
  }

  /** 그 레코드가 든 묶음 — 그 레코드의 것만 남긴다. 호스트면 그 호스트가 쓰는(쓰던) 비밀번호도 함께 본다. */
  setsOf(kind: ChangedKind, recordId: string): ChangeSet[] {
    const keys = new Set([keyOf(kind, recordId)]);
    if (kind === "hosts") {
      const refs = [
        (this.current(kind, recordId) as Fields | null)?.secretRef,
        ...(this.changes.get(keyOf(kind, recordId)) ?? []).flatMap((change) => change.fields?.secretRef ?? []),
      ];
      refs.forEach((ref) => typeof ref === "string" && keys.add(keyOf("secrets", ref)));
    }
    return this.sets.flatMap((set) => {
      const records = set.records.filter((record) => keys.has(keyOf(record.kind, record.recordId)));
      return records.length > 0 ? [{ ...set, records }] : [];
    });
  }

  view(set: ChangeSet, options: { withNotes?: boolean } = {}): VaultChangeSet {
    const revertible = set.records.filter(isRevertible);
    const targets = revertible.map((record) => this.targetOf(record));
    const restored = targets.length > 0 && targets.every((target) => target !== null && this.isCurrent(target));
    return {
      set: set.set,
      time: set.time,
      by: set.by ?? {},
      isRestore: Boolean(set.restore),
      items: set.records.map((record) => this.itemOf(record, options)),
      changedLater: !restored && revertible.some((record) => this.laterChange(record) !== null),
      restorable: revertible.length > 0,
      restored,
    };
  }

  /** 볼트에 지금 있는가. */
  has(kind: ChangedKind, id: string): boolean {
    return this.current(kind, id) !== null;
  }

  describe(kind: ChangedKind, recordId: string): VaultRestoredRecord {
    return { kind, recordId, label: this.nameOf(kind, recordId) };
  }

  /** 복원하면 놓일 내용. 남은 내용이 없으면 null. */
  targetOf({ kind, recordId, change }: ChangedRecord): Target | null {
    if (change.deleted) {
      return { kind, id: recordId, value: change.deleted };
    }
    if (kind === "secrets") {
      const before = change.fields?.secret?.[0] as Fields | undefined;
      return before ? { kind, id: recordId, value: before } : null;
    }
    // 그 뒤에 지워졌으면 지우기 직전의 내용에서 되돌린다.
    const base = this.current(kind, recordId) ?? this.deletedContent(kind, recordId);
    const was = Object.fromEntries(Object.entries(change.fields ?? {}).map(([name, [value]]) => [name, value]));
    return base ? { kind, id: recordId, value: { ...base, ...was } } : null;
  }

  isCurrent({ kind, id, value }: Target): boolean {
    const current = this.current(kind, id);
    return current !== null && changedFields(kind, current, value) === null;
  }

  /** 복원하면 덮게 되는 그 뒤의 변경. 지운 것이 다시 만들어져 있으면 누가 언제인지는 모른다. */
  laterChange({ kind, recordId, change }: ChangedRecord): Partial<RecordChange> | null {
    if (change.deleted) {
      return this.current(kind, recordId) ? {} : null;
    }
    const names = Object.keys(change.fields ?? {});
    return (
      (this.changes.get(keyOf(kind, recordId)) ?? []).find(
        (later) =>
          later.set !== change.set &&
          isAfter(later.time, change.time) &&
          (later.deleted ? !this.current(kind, recordId) : names.some((name) => later.fields?.[name])),
      ) ?? null
    );
  }

  /** 되돌리거나 되살리는 것이 가리키는데 지금 없는 것 — 지우기 직전의 내용으로 함께 되살린다(그것이 가리키는 것까지). */
  dependenciesOf(targets: readonly Target[]): Target[] {
    const planned = new Set(targets.map(({ kind, id }) => keyOf(kind, id)));
    const dependencies: Target[] = [];
    const queue = [...targets];
    for (let target = queue.shift(); target; target = queue.shift()) {
      for (const { kind, id } of recordReferences(target.kind, target.value)) {
        const key = keyOf(kind, id);
        const value = planned.has(key) || this.current(kind, id) ? null : this.deletedContent(kind, id);
        if (value) {
          planned.add(key);
          dependencies.push({ kind, id, value });
          queue.push({ kind, id, value });
        }
      }
    }
    return dependencies;
  }

  private current(kind: ChangedKind, id: string): Fields | null {
    const { data, secure } = this.vault;
    if (kind !== "secrets" && kind !== "awsProfiles") {
      return vaultRecord(data, kind, id) as Fields | null;
    }
    const sealed = (kind === "secrets" ? secure.managedSecretsByRef : secure.managedAwsProfilesById)[id];
    const raw = sealed ? decodeSecretFromStorage(sealed) : null;
    const content = raw ? (JSON.parse(raw) as Fields) : null;
    return content && kind === "awsProfiles"
      ? (stripAwsProfileKeys(content as unknown as ManagedAwsProfilePayload) as unknown as Fields)
      : content;
  }

  private deletedContent(kind: ChangedKind, id: string): Fields | null {
    return this.changes.get(keyOf(kind, id))?.find((change) => change.deleted)?.deleted ?? null;
  }

  private nameOf(kind: ChangedKind, id: string): string | null {
    return recordLabel(kind, this.current(kind, id) ?? this.deletedContent(kind, id));
  }

  /** 그 변경이 끝난 때의 이름 — 지금 것에서 그 뒤의 변경을 거꾸로 되돌려 본다. */
  private nameAfter({ kind, recordId, change }: ChangedRecord): string | null {
    if (change.deleted) {
      return recordLabel(kind, change.deleted);
    }
    const record = { ...(this.current(kind, recordId) ?? this.deletedContent(kind, recordId)) } as Fields;
    for (const later of this.changes.get(keyOf(kind, recordId)) ?? []) {
      if (isAfter(later.time, change.time)) {
        Object.entries(later.fields ?? {}).forEach(([name, [was]]) => (record[name] = was));
      }
    }
    return recordLabel(kind, kind === "secrets" ? { ...(change.fields?.secret?.[0] as Fields), ...record } : record);
  }

  private itemOf(record: ChangedRecord, options: { withNotes?: boolean }): VaultChangeItem {
    const { kind, recordId, change } = record;
    const label = this.nameAfter(record);
    const current = this.current(kind, recordId);
    const currentLabel = current && recordLabel(kind, current);
    return {
      kind,
      recordId,
      label,
      deleted: Boolean(change.deleted),
      currentLabel: !change.deleted && currentLabel !== label ? currentLabel : null,
      // 자격 증명은 바뀌었다고만 말한다 — 값은 화면으로 보내지 않는다.
      fields:
        kind === "secrets"
          ? change.fields
            ? [{ name: "secret" }]
            : []
          : Object.entries(record.fields).flatMap(([name, [was, now]]) => this.fieldOf(name, was, now, record, options)),
    };
  }

  /** 바뀐 필드를 화면에 보일 모양으로 — 가리키는 것은 이름으로, 비밀이거나 한 줄로 보일 수 없는 것은 값 없이. */
  private fieldOf(
    name: string,
    was: unknown,
    now: unknown,
    { kind, fields }: ChangedRecord,
    options: { withNotes?: boolean },
  ): VaultChangedField[] {
    const shown = (show: (value: unknown) => string | null): VaultChangedField[] => [{ name, was: show(was), now: show(now) }];
    const named = (target: ChangedKind): VaultChangedField[] => {
      const [field] = shown((id) => (typeof id === "string" ? this.nameOf(target, id) : null));
      // 비밀번호를 새로 넣으면 같은 이름의 자격 증명으로 바뀐다 — 이름이 같으면 바뀌었다는 것만 말한다.
      return field.was === field.now ? [{ name }] : [field];
    };
    switch (name) {
      case "notes": {
        const [before, after] = [was, now] as Array<NotesRecord | null>;
        const [textBefore, textAfter] = [before?.text ?? "", after?.text ?? ""];
        const [mayBefore, mayAfter] = [agentsMayEditNotes(before), agentsMayEditNotes(after)];
        return [
          ...(textBefore === textAfter
            ? []
            : [options.withNotes ? { name, was: textBefore, now: textAfter } : { name }]),
          ...(mayBefore === mayAfter ? [] : [{ name: "agentEdit", was: mayBefore, now: mayAfter }]),
        ];
      }
      // 이름은 경로에, 프로필과 점프 호스트는 함께 바뀌는 다른 필드에 나온다.
      case "name":
      case "parentPath":
        return kind === "groups" && fields.path ? [] : shown(textOf);
      case "awsProfileId":
        return fields.awsProfileName ? [] : named("awsProfiles");
      case "jumpHostId":
        return fields.jumpHostIds ? [] : named("hosts");
      case "jumpHostIds":
        return shown((ids) => namesOf(ids, (id) => this.nameOf("hosts", id), " → "));
      case "tags":
        return shown((tags) => namesOf(tags, (tag) => tag, ", "));
      case "secretRef":
        return named("secrets");
      case "tailnetId":
        return named("tailnets");
      case "sshTunnelHostId":
      case "hostId":
        return named("hosts");
      case "portForwardRuleId":
        return named("portForwards");
      case "startupCommand":
        return shown((command) => {
          const { type, command: line, snippetId } = (command ?? {}) as Fields;
          return type === "snippet" ? this.nameOf("snippets", String(snippetId)) : textOf(line);
        });
      default:
        return isPlain(was) && isPlain(now) && !NOT_READABLE.has(name)
          ? [{ name, was: (was ?? null) as VaultChangedField["was"], now: (now ?? null) as VaultChangedField["now"] }]
          : [{ name }];
    }
  }
}

/** 값을 보여도 읽을 수 없는 필드. */
const NOT_READABLE: ReadonlySet<string> = new Set(["publicKeyBase64", "certificateFingerprint"]);

function isPlain(value: unknown): boolean {
  return value === null || value === undefined || typeof value !== "object";
}

function textOf(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

function namesOf(values: unknown, name: (value: string) => string | null, separator: string): string | null {
  return Array.isArray(values) && values.length > 0 ? values.map((value) => name(String(value)) ?? "?").join(separator) : null;
}

/** 레코드가 가리키는 다른 레코드 — 복원할 때 지워져 있으면 함께 되살린다. 그룹은 경로로 이어져 빠진다. */
export function recordReferences(kind: ChangedKind, value: Fields): Array<{ kind: ChangedKind; id: string }> {
  const references: Array<{ kind: ChangedKind; id: string }> = [];
  const add = (target: ChangedKind, id: unknown) => {
    const trimmed = typeof id === "string" ? id.trim() : "";
    if (trimmed) {
      references.push({ kind: target, id: trimmed });
    }
  };
  if (kind === "hosts") {
    const kindOf: Record<VaultReferenceKind, ChangedKind> = {
      jumpHost: "hosts",
      tunnelHost: "hosts",
      tailnet: "tailnets",
      awsProfile: "awsProfiles",
      snippet: "snippets",
      secret: "secrets",
    };
    for (const reference of listHostReferences(value as unknown as HostRecord)) {
      add(kindOf[reference.kind], reference.id);
    }
  } else if (kind === "portForwards") {
    add("hosts", value.hostId);
  } else if (kind === "dnsOverrides" && value.type === "linked") {
    add("portForwards", value.portForwardRuleId);
  } else if (kind === "workspaces") {
    const walk = (node: SavedWorkspaceNode | undefined) => {
      if (node?.kind === "leaf") {
        if (node.target.kind === "host") {
          add("hosts", node.target.hostId);
        }
      } else if (node) {
        walk(node.first);
        walk(node.second);
      }
    };
    walk((value as unknown as SavedWorkspaceRecord).root);
  }
  return references;
}
