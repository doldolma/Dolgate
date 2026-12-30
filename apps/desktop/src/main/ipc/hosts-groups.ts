import type {
  GroupRemoveMode,
  HostDetectedOs,
  HostDraft,
  HostRecord,
  HostSecretInput,
  NotesInput,
  NotesRecord,
  TerminalThemeId,
  ChangeNotes,
  VaultScope,
} from "@shared";
import {
  editNotes,
  isRdpHostDraft,
  isRdpHostRecord,
  isSshHostDraft,
  isSshHostRecord,
  isVncHostDraft,
  isVncHostRecord,
  newId,
  PERSONAL_VAULT_ID,
} from "@shared";
import { ipcMain, type WebContents } from "electron";
import { ipcChannels } from "../../common/ipc-channels";
import type { MainIpcContext } from "./context";
import { handleSave } from "./handle-save";
import { t } from '../i18n';
import { findCrossVaultReference } from "../vault-references";
import { logMessage } from "../activity-log-message";
import { asOneRestore } from "../vault-history";

/**
 * 비밀번호로 붙는 종류(RDP·VNC)의 자격증명으로 저장할 값.
 *
 * 필드를 하나하나 나열해 넘기던 자리였는데, 그러다 계정(`username`/`domain`)과 종류(`kind`)를
 * 빠뜨려서 **저장해도 목록에 안 나오는** 상태가 됐다(kind 가 없으면 목록 필터에 안 걸린다).
 * 한 곳으로 모아 다시 빠뜨리지 않게 한다.
 *
 * `kind` 는 호출부가 넘긴다 — 종류마다 자격증명 목록이 갈리므로 여기서 'rdp' 로 굳히면 VNC
 * 자격증명이 RDP 목록에 섞인다. VNC 는 계정이 없는 경우가 많지만(VncAuth 는 비밀번호만) 폼이
 * 넘긴 값은 그대로 실어 보낸다 — VeNCrypt 의 Plain 계열은 계정을 쓴다.
 */
function passwordSecrets(
  kind: 'rdp' | 'vnc',
  secrets: HostSecretInput,
): HostSecretInput {
  return {
    kind,
    username: secrets.username,
    domain: secrets.domain,
    password: secrets.password,
  };
}

function normalizeSshDraftForPersistence(
  draft: HostDraft,
  secretRef: string | null,
): HostDraft {
  if (!isSshHostDraft(draft)) {
    return draft;
  }

  return {
    ...draft,
    privateKeyPath: null,
    certificatePath: null,
    secretRef,
  };
}

/**
 * 호스트와 그룹의 저장. 화면(IPC)과 MCP 가 같은 함수를 쓴다 — 같은 검사(볼트를 넘는 참조 등)·같은 비밀값 저장·같은 감사
 * 기록. sender 는 결과를 직접 받은 창이다(그 창에는 바뀌었다고 알리지 않는다). 없으면 모든 창에 알린다.
 */
export function hostGroupActions(ctx: MainIpcContext) {
  /** 그 볼트(없으면 개인). 팀 볼트면 비밀값도 그룹도 그 안의 것이다. */
  const scopeOf = (vaultId?: string | null): VaultScope => {
    const scope = ctx.vaults.getScope(vaultId ?? PERSONAL_VAULT_ID);
    if (!scope) {
      throw new Error(t("teams.notOnDevice"));
    }
    return scope;
  };
  /** 다른 볼트를 가리키는 참조(점프·터널 호스트·tailnet·AWS 프로필·시작 스니펫·자격 증명)는 받지 않는다. */
  const assertSameVault = (scope: VaultScope, draft: HostDraft, current?: HostRecord) => {
    const crossReference = findCrossVaultReference(ctx.vaults, scope, draft, current);
    if (crossReference) {
      throw new Error(t(`teams.crossVault.${crossReference.kind}`));
    }
    const secretRef = "secretRef" in draft ? draft.secretRef : null;
    const kept = current && "secretRef" in current ? current.secretRef : null;
    if (scope.id !== PERSONAL_VAULT_ID && secretRef && secretRef !== kept && !scope.credentials.getById(secretRef)) {
      // 저장해 둔 내 자격 증명을 팀 호스트에 걸면 팀원은 못 쓰고, 팀 쪽에 개인 참조가 남는다.
      throw new Error(t("teams.crossVault.secret"));
    }
  };
  /** 그룹을 고친 뒤 화면이 그릴 그 볼트의 것. */
  const groupView = ({ groups, hosts, workspaces }: VaultScope) => ({
    groups: groups.list(),
    hosts: hosts.list(),
    savedWorkspaces: workspaces.list(),
  });

  const createHost = async (
    draft: HostDraft,
    secrets?: HostSecretInput,
    vaultId?: string | null,
    sender?: WebContents,
  ) => {
    const scope = scopeOf(vaultId);
    assertSameVault(scope, draft);
    const persist = (label: string, value: HostSecretInput) => ctx.persistSecret(label, value, scope);
    const hostId = newId();
    // RDP 도 비밀번호를 시크릿 저장소에 둔다. SSH 처럼 키/인증서까지 다루지는 않으므로
    // 관리형 키 해석 없이 비밀번호만 넣는다.
    // RDP·VNC 는 비밀번호를 자격증명으로 저장한다. 한쪽만 보면 다른 쪽 비밀번호가 조용히
    // 사라진다(RDP 에서 한 번 겪었고, VNC 를 추가할 때 같은 자리에서 또 새어 나왔다).
    // boolean 별칭을 따로 둔다 — 종류 문자열로는 draft 유니온이 좁혀지지 않아서 아래에서
    // draft.secretRef 를 읽을 수 없다(TS 의 aliased condition 은 boolean 에만 적용된다).
    const isRdpDraft = isRdpHostDraft(draft);
    const isVncDraft = isVncHostDraft(draft);
    const passwordKind = isRdpDraft ? ('rdp' as const) : isVncDraft ? ('vnc' as const) : null;
    const existingSecretRef =
      isSshHostDraft(draft) || isRdpDraft || isVncDraft
        ? (draft.secretRef ?? null)
        : null;
    const resolvedSecrets: HostSecretInput = isSshHostDraft(draft)
      ? {
          ...secrets,
          privateKeyPem: await ctx.resolveManagedPrivateKeyPem(draft, secrets, null),
          certificateText: await ctx.resolveManagedCertificateText(draft, secrets, null),
        }
      : {};
    const createdSecretRef = isSshHostDraft(draft)
      ? await persist(ctx.describeHostLabel(draft), resolvedSecrets)
      : passwordKind && secrets?.password
        ? await persist(
            ctx.describeHostLabel(draft),
            passwordSecrets(passwordKind, secrets),
          )
        : null;
    const secretRef = createdSecretRef ?? existingSecretRef;
    if (secretRef) {
      // 이름도 남긴다 — 호스트를 지운 뒤에도 최근 로그가 id 대신 이름을 보인다.
      ctx.activityLogs.append("info", "audit", logMessage('hostsIpc.secretSaved'), {
        hostId,
        label: draft.label,
        secretRef,
      });
    }
    const persistedDraft = normalizeSshDraftForPersistence(draft, secretRef);
    const record = scope.hosts.create(hostId, persistedDraft, secretRef);
    ctx.activityLogs.append("info", "audit", logMessage('hostsIpc.hostCreated'), {
      hostId: record.id,
      label: record.label,
      kind: record.kind,
      target: ctx.describeHostTarget(record),
      groupName: record.groupName ?? null,
    });
    ctx.emitWorkspaceChanged?.(sender);
    return record;
  };
  const updateHost = async (
    id: string,
    draft: HostDraft,
    secrets?: HostSecretInput,
    /** 폼을 열었을 때의 입력. 그 사이 다른 기기가 고친 칸을 남긴다. */
    opened?: HostDraft,
    sender?: WebContents,
  ) => {
    const current = ctx.vaults.getHost(id);
    if (!current) {
      throw new Error("Host not found");
    }
    const scope = ctx.vaults.scopeOfHost(id);
    assertSameVault(scope, draft, current);
    const persist = (label: string, value: HostSecretInput) => ctx.persistSecret(label, value, scope);
    const isRdpUpdate = isRdpHostDraft(draft) && isRdpHostRecord(current);
    const isVncUpdate = isVncHostDraft(draft) && isVncHostRecord(current);
    const passwordUpdateKind = isRdpUpdate
      ? ('rdp' as const)
      : isVncUpdate
        ? ('vnc' as const)
        : null;
    let secretRef =
      (isSshHostDraft(draft) && isSshHostRecord(current)) || isRdpUpdate || isVncUpdate
        ? draft.secretRef !== undefined
          ? draft.secretRef
          : (current.secretRef ?? null)
        : null;
    const shouldReuseCurrentSecretMaterial =
      Boolean(
        secrets &&
          (secrets.password !== undefined ||
            secrets.passphrase !== undefined ||
            secrets.privateKeyPem !== undefined ||
            secrets.certificateText !== undefined),
      );
    const resolvedSecrets: HostSecretInput = isSshHostDraft(draft)
      ? {
          ...secrets,
          privateKeyPem: await ctx.resolveManagedPrivateKeyPem(
            draft,
            secrets,
            shouldReuseCurrentSecretMaterial && isSshHostRecord(current)
              ? (current.secretRef ?? null)
              : null,
          ),
          certificateText: await ctx.resolveManagedCertificateText(
            draft,
            secrets,
            shouldReuseCurrentSecretMaterial && isSshHostRecord(current)
              ? (current.secretRef ?? null)
              : null,
          ),
        }
      : {};
    if (
      isSshHostDraft(draft) &&
      (resolvedSecrets.password ||
        resolvedSecrets.passphrase ||
        resolvedSecrets.privateKeyPem ||
        resolvedSecrets.certificateText)
    ) {
      secretRef = await persist(ctx.describeHostLabel(draft), resolvedSecrets);
      ctx.activityLogs.append("info", "audit", logMessage('hostsIpc.secretUpdated'), {
        hostId: id,
        label: draft.label,
        secretRef,
      });
    } else if (isSshHostDraft(draft) && secrets) {
      secretRef = isSshHostRecord(current) ? (current.secretRef ?? null) : null;
    } else if (passwordUpdateKind && secrets?.password) {
      // 새 비밀번호를 받은 경우에만 다시 저장한다. 비워 두면 기존 ref 를 그대로 유지한다.
      secretRef = await persist(
        ctx.describeHostLabel(draft),
        passwordSecrets(passwordUpdateKind, secrets),
      );
      ctx.activityLogs.append("info", "audit", logMessage('hostsIpc.secretUpdated'), {
        hostId: id,
        label: draft.label,
        secretRef,
      });
    }
    const persistedDraft = normalizeSshDraftForPersistence(draft, secretRef);
    const record = scope.hosts.update(id, persistedDraft, secretRef, opened);
    ctx.activityLogs.append("info", "audit", logMessage('hostsIpc.hostUpdated'), {
      hostId: record.id,
      label: record.label,
      kind: record.kind,
      target: ctx.describeHostTarget(record),
      groupName: record.groupName ?? null,
    });
    ctx.emitWorkspaceChanged?.(sender);
    return record;
  };
  const createGroup = async (
    name: string,
    parentPath?: string | null,
    vaultId?: string | null,
    sender?: WebContents,
  ) => {
    const group = scopeOf(vaultId).groups.create(newId(), name, parentPath);
    ctx.activityLogs.append("info", "audit", logMessage('hostsIpc.groupCreated'), {
      vaultId: vaultId ?? null,
      groupId: group.id,
      name: group.name,
      path: group.path,
      parentPath: group.parentPath ?? null,
    });
    ctx.emitWorkspaceChanged?.(sender);
    return group;
  };
  const moveGroup = async (
    path: string,
    targetParentPath: string | null,
    vaultId?: string | null,
    sender?: WebContents,
  ) => {
    const scope = scopeOf(vaultId);
    const nextPath = scope.groups.move(path, targetParentPath);
    ctx.activityLogs.append("info", "audit", logMessage('hostsIpc.groupMoved'), {
      vaultId: vaultId ?? null,
      path,
      targetParentPath: targetParentPath ?? null,
      nextPath,
    });
    ctx.emitWorkspaceChanged?.(sender);
    return { ...groupView(scope), nextPath };
  };
  const renameGroup = async (
    path: string,
    name: string,
    vaultId?: string | null,
    sender?: WebContents,
  ) => {
    const scope = scopeOf(vaultId);
    const nextPath = scope.groups.rename(path, name);
    ctx.activityLogs.append("info", "audit", logMessage('hostsIpc.groupRenamed'), {
      vaultId: vaultId ?? null,
      path,
      nextPath,
      name,
    });
    ctx.emitWorkspaceChanged?.(sender);
    return { ...groupView(scope), nextPath };
  };
  // 여러 개를 한 번에 받는다. 하나씩 부르면 지울 때마다 상태 파일 쓰기·동기화·창 알림이 한 바퀴씩 돌아서, 호스트
  // 169개를 지우는 데 1분이 걸렸다. 기록은 호스트마다 남긴다. 고칠 수 없는 볼트가 섞이면 아무것도 지우지 않는다.
  const removeHosts = (ids: readonly unknown[], sender?: WebContents) => {
    const removed = ctx.vaults.removeHosts(ids.filter((id): id is string => typeof id === "string"));
    for (const { host, vaultId } of removed) {
      // 지운 뒤에는 볼트를 찾을 수 없다 — 기록에 실어 팀 기록이 가른다.
      ctx.activityLogs.append("warn", "audit", logMessage('hostsIpc.hostDeleted'), {
        vaultId,
        hostId: host.id,
        label: host.label,
        kind: host.kind,
        target: ctx.describeHostTarget(host),
      });
    }
    ctx.emitWorkspaceChanged?.(sender);
    return removed;
  };
  // 그룹을 지운다 — 안의 것을 한 단계 위로 올리거나(reparent-descendants) 함께 지운다(delete-subtree).
  const removeGroup = (
    path: string,
    mode: GroupRemoveMode,
    vaultId?: string | null,
    sender?: WebContents,
  ) => {
    const scope = scopeOf(vaultId);
    const removed = scope.groups.removeAt(path, mode);
    ctx.activityLogs.append("warn", "audit", logMessage('hostsIpc.groupDeleted'), {
      vaultId: vaultId ?? null,
      path,
      mode,
      removedGroupCount: removed.groupIds.length,
      removedHostCount: removed.hostIds.length,
      removedWorkspaceCount: removed.workspaceIds.length,
    });
    ctx.emitWorkspaceChanged?.(sender);
    return { ...groupView(scope), removed };
  };
  // 메모(Notes). 화면과 MCP 가 같은 함수로 쓴다 — 무엇을 어떻게 바꿀지는 change 가 정한다.
  const updateHostNotes = (id: string, change: ChangeNotes, sender?: WebContents) => {
    const record = ctx.vaults.scopeOfHost(id).hosts.updateNotes(id, change);
    ctx.emitWorkspaceChanged?.(sender);
    return record;
  };
  const updateGroupNotes = (
    path: string,
    change: ChangeNotes,
    vaultId?: string | null,
    sender?: WebContents,
  ) => {
    const record = scopeOf(vaultId).groups.updateNotes(path, change);
    ctx.emitWorkspaceChanged?.(sender);
    return record;
  };
  return {
    createHost,
    updateHost,
    removeHosts,
    scopeOf,
    createGroup,
    moveGroup,
    renameGroup,
    removeGroup,
    updateHostNotes,
    updateGroupNotes,
  };
}

export function registerHostsGroupsIpcHandlers(ctx: MainIpcContext): void {
  const actions = hostGroupActions(ctx);
  ipcMain.handle(ipcChannels.hosts.list, async () => ctx.vaults.listHosts());

  handleSave(
    ipcChannels.hosts.create,
    (event, draft: HostDraft, secrets?: HostSecretInput, vaultId?: string | null) =>
      actions.createHost(draft, secrets, vaultId, event?.sender),
  );

  handleSave(
    ipcChannels.hosts.update,
    (event, id: string, draft: HostDraft, secrets?: HostSecretInput, opened?: HostDraft) =>
      actions.updateHost(id, draft, secrets, opened, event?.sender),
  );

  handleSave(ipcChannels.hosts.remove, async (event, ids: string[]) => {
    actions.removeHosts(Array.isArray(ids) ? ids : [], event?.sender);
  });

  handleSave(
    ipcChannels.hosts.setFavorite,
    async (event, id: string, favorite: boolean) => {
      const record = ctx.vaults.scopeOfHost(id).hosts.setFavorite(id, favorite);
      ctx.emitWorkspaceChanged?.(event?.sender);
      return record;
    },
  );

  handleSave(
    ipcChannels.hosts.setLoginUsername,
    async (event, id: string, username: string) => {
      const record = ctx.vaults.scopeOfHost(id).hosts.setLoginUsername(id, username);
      ctx.emitWorkspaceChanged?.(event?.sender);
      return record;
    },
  );

  handleSave(
    ipcChannels.hosts.setTerminalTheme,
    async (event, id: string, terminalThemeId: TerminalThemeId | null) => {
      const record = ctx.vaults.scopeOfHost(id).hosts.setTerminalTheme(id, terminalThemeId);
      ctx.emitWorkspaceChanged?.(event?.sender);
      return record;
    },
  );

  handleSave(
    ipcChannels.hosts.setDetectedOs,
    async (event, id: string, detectedOs: HostDetectedOs | null) => {
      const record = ctx.vaults.scopeOfHost(id).hosts.setDetectedOs(id, detectedOs);
      ctx.emitWorkspaceChanged?.(event?.sender);
      return record;
    },
  );

  // 화면에서 고친 메모.
  const notesFromUser =
    (input: NotesInput): ChangeNotes =>
    (notes: NotesRecord | null) => {
      const edited = input.text === undefined ? notes : editNotes(notes, input.text);
      return input.agentEdit === undefined
        ? edited
        : { ...(edited ?? { text: "" }), agentEdit: input.agentEdit };
    };

  const saveNotes = <T>(input: NotesInput, save: () => T): T =>
    input.restore ? asOneRestore(save) : save();

  handleSave(ipcChannels.hosts.saveNotes, async (event, id: string, input: NotesInput) =>
    saveNotes(input, () => actions.updateHostNotes(id, notesFromUser(input), event?.sender)),
  );

  handleSave(
    ipcChannels.groups.saveNotes,
    async (event, path: string, input: NotesInput, vaultId?: string | null) =>
      saveNotes(input, () => actions.updateGroupNotes(path, notesFromUser(input), vaultId, event?.sender)),
  );

  ipcMain.handle(ipcChannels.groups.list, async () => ctx.vaults.personal.groups.list());

  handleSave(
    ipcChannels.groups.create,
    (event, name: string, parentPath?: string | null, vaultId?: string | null) =>
      actions.createGroup(name, parentPath, vaultId, event?.sender),
  );

  handleSave(
    ipcChannels.groups.remove,
    async (event, path: string, mode: GroupRemoveMode, vaultId?: string | null) => {
      const { removed: _counted, ...view } = actions.removeGroup(path, mode, vaultId, event?.sender);
      return view;
    },
  );

  handleSave(
    ipcChannels.groups.move,
    (event, path: string, targetParentPath: string | null, vaultId?: string | null) =>
      actions.moveGroup(path, targetParentPath, vaultId, event?.sender),
  );

  handleSave(
    ipcChannels.groups.setOrder,
    async (event, assignments: Array<{ id: string; sortRank: number }>, vaultId?: string | null) => {
      const groups = actions.scopeOf(vaultId).groups.setSortRanks(assignments);
      ctx.emitWorkspaceChanged?.(event?.sender);
      return groups;
    },
  );

  handleSave(
    ipcChannels.groups.rename,
    (event, path: string, name: string, vaultId?: string | null) =>
      actions.renameGroup(path, name, vaultId, event?.sender),
  );
}
