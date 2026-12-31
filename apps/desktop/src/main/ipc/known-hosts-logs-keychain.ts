import type {
  KeychainSecretCloneInput,
  KeychainSecretUpdateInput,
  KnownHostProbeInput,
  KnownHostTrustInput,
  LoadedManagedSecretPayload,
  HostSecretInput,
  VaultScope,
} from "@shared";
import { getHostSecretRef, isSshHostRecord } from "@shared";
import { BrowserWindow, clipboard, ipcMain } from "electron";
import { ipcChannels } from "../../common/ipc-channels";
import type { MainIpcContext } from "./context";
import { handleSave } from "./handle-save";
import { resolveListedVault } from "./listed-vault";
import { t } from '../i18n';
import { logMessage } from "../activity-log-message";

/** 편집 창이 보낸 것. 계정(RDP 는 도메인까지)은 RDP·VNC 에서만 인증 정보에 딸려 온다. */
function normalizeReplacementSecrets(secrets: HostSecretInput, kind: HostSecretInput["kind"]): HostSecretInput {
  const privateKeyPem =
    secrets.privateKeyPem && secrets.privateKeyPem.trim().length > 0
      ? secrets.privateKeyPem
      : undefined;
  const certificateText =
    secrets.certificateText && secrets.certificateText.trim().length > 0
      ? secrets.certificateText
      : undefined;

  return {
    ...(kind === "rdp" || kind === "vnc"
      ? {
          kind,
          username: secrets.username?.trim() || undefined,
          domain: (kind === "rdp" && secrets.domain?.trim()) || undefined,
        }
      : {}),
    password: secrets.password ? secrets.password : undefined,
    passphrase: secrets.passphrase ? secrets.passphrase : undefined,
    privateKeyPem,
    certificateText,
  };
}

function validateReplacementSecrets(secrets: HostSecretInput): string | null {
  if (
    !secrets.password &&
    !secrets.passphrase &&
    !secrets.privateKeyPem &&
    !secrets.certificateText
  ) {
    return t('knownHostsIpc.noSecrets');
  }
  if (secrets.certificateText && !secrets.privateKeyPem) {
    return t('knownHostsIpc.certificateNeedsKey');
  }
  if (secrets.passphrase && !secrets.privateKeyPem) {
    return t('knownHostsIpc.passphraseNeedsKey');
  }
  return null;
}

/**
 * 저장된 자격증명(비밀값)을 지운다 — 화면의 자격증명 삭제와 MCP 의 호스트 삭제 뒤 정리가 같이 쓴다. 그것을 쓰던 호스트에서도 빠진다.
 * 고칠 수 없는 볼트가 하나라도 있으면 아무것도 지우지 않는다. 팀 것을 지우면 멤버 모두에게서 없어진다.
 */
export function removeSavedCredentials(ctx: Pick<MainIpcContext, "vaults" | "activityLogs">, secretRefs: readonly unknown[]): void {
  const refsByScope = new Map<VaultScope, string[]>();
  for (const secretRef of new Set(secretRefs.filter((ref): ref is string => typeof ref === "string"))) {
    const scope = ctx.vaults.scopeOf("secrets", secretRef);
    refsByScope.set(scope, [...(refsByScope.get(scope) ?? []), secretRef]);
  }
  ctx.vaults.assertWritable(refsByScope.keys());
  for (const [scope, refs] of refsByScope) {
    scope.credentials.removeMany(refs);
    for (const secretRef of refs) {
      ctx.activityLogs.append("warn", "audit", logMessage('knownHostsIpc.secretRemoved'), { vaultId: scope.id, secretRef });
    }
  }
}

export function registerKnownHostsLogsKeychainIpcHandlers(
  ctx: MainIpcContext,
): void {
  // 설정 화면이 볼트를 골라 본다. 고르지 않았으면 개인 볼트다(지금까지와 같다).
  ipcMain.handle(
    ipcChannels.knownHosts.list,
    async (_event, vaultId?: string | null) => resolveListedVault(ctx.vaults, vaultId)?.knownHosts.list() ?? [],
  );

  ipcMain.handle(
    ipcChannels.knownHosts.probeHost,
    async (_event, input: KnownHostProbeInput) => {
      const emitProgress =
        input.endpointId?.startsWith("containers:")
          ? ctx.emitContainersConnectionProgress
          : ctx.emitSftpConnectionProgress;
      // 베스천 뒤의(직접 닿지 않는) 타깃이면 점프 호스트를 해석해 그 경유로 키를 읽는다.
      // 점프 호스트 자신을 probe할 땐 jumpHostId가 없어 jump는 undefined → 직접 probe된다.
      const host = ctx.vaults.getHost(input.hostId);
      const jump =
        host && isSshHostRecord(host)
          ? await ctx.resolveJumpHostTarget(host)
          : undefined;
      try {
        return await ctx.buildHostKeyProbeResult(emitProgress, input, jump);
      } catch (error) {
        // 호스트 키 probe는 실제 연결 직전(세션 lifecycle 생성 전) 단계라, 도달 불가 호스트
        // 등으로 여기서 실패하면 core-manager의 세션 로그 경로를 타지 못한다. 따라서 연결
        // 실패를 활동 로그에 직접 남겨 Logs/최근 로그에 보이게 한다(ssh/sftp/containers 공통).
        const reason = error instanceof Error ? error.message : String(error);
        ctx.activityLogs.append(
          "error",
          "session",
          logMessage('knownHostsIpc.connectFailed'),
          {
            hostId: input.hostId,
            hostLabel: host?.label ?? null,
            endpointId: input.endpointId ?? null,
            reason,
          },
        );
        for (const window of BrowserWindow.getAllWindows()) {
          if (!window.isDestroyed()) {
            window.webContents.send(ipcChannels.logs.changed);
          }
        }
        // 실패한 호스트를 라벨+주소로 식별해 다시 던진다(다단 ProxyJump에서 어느 호스트
        // 에서 끊겼는지 UI가 raw IP 대신 이름으로 보여줄 수 있게). 원본 메시지(reset/timeout
        // 등)는 뒤에 보존해 렌더러의 실패 분류가 그대로 동작한다. jump가 있으면 타깃을 점프
        // 경유로 probe한 것이라, 실제 끊긴 지점(베스천 등)은 메시지 내부 주소로 구분된다.
        if (host && isSshHostRecord(host)) {
          throw new Error(
            `host-key probe failed for "${host.label}" [${host.hostname}:${host.port}]${
              jump ? " via-jump" : ""
            }: ${reason}`,
          );
        }
        throw error;
      }
    },
  );

  /**
   * 신뢰를 어느 tailnet 범위에 저장할지는 호스트 레코드가 정한다.
   *
   * 렌더러가 보낸 값을 쓰지 않는 이유는, 그 값이 곧 "이 키를 어디서 신뢰하는가"를 결정하는
   * 보안 경계이기 때문이다. 렌더러가 틀리거나 조작되면 tailnet 밖에서 신뢰한 키가 tailnet
   * 안에서 통하게 된다.
   */
  /**
   * 신뢰를 저장할 tailnet 범위.
   *
   * **렌더러가 주장하는 범위는 쓰지 않는다** — 그것이 곧 우회 경로다(tailnet 밖에서 신뢰한 키를
   * 안에서 통하게 만들 수 있다). 범위는 `hostId` 가 가리키는 호스트 레코드가 정한다.
   *
   * 그러니 **부르는 쪽이 hostId 를 제대로 넘기는 것**이 이 규칙의 전제다. 실기기에서 저장해도
   * 매번 다시 묻던 건이 그 전제가 깨진 경우였다: 연결 중 뜨는 신뢰 물음이 hostId 를 홉 주소로
   * 찾아 채우다 빈 값("")을 넘겼고, 그러면 여기서 호스트를 못 찾아 범위 없이 저장됐다. 정작
   * 연결은 그 호스트의 tailnet 범위로 조회하니 영원히 못 찾는다. 고친 곳은 hostId 를 채우는
   * 쪽이다(runtimeEventSlice: 탭의 호스트를 먼저 본다).
   */
  const resolveTrustScope = (input: KnownHostTrustInput): KnownHostTrustInput => {
    const host = ctx.vaults.getHost(input.hostId);
    // 어느 볼트에도 없는 호스트의 키는 받지 않는다(마지막 안전장치). 붙는 사이 팀에서 빠진 팀 호스트의 남은 물음에서
    // 신뢰하면, scopeOfHost 가 모르는 호스트를 개인으로 봐서 팀 호스트의 키가 개인 볼트(개인 동기화)로 갔다.
    // 호스트 id 가 빈 것(볼트에 없는 홉)은 그대로 둔다.
    if (input.hostId && !host) {
      throw new Error("Host not found");
    }
    const tailnetId =
      host && isSshHostRecord(host) ? (host.tailnetId ?? undefined) : undefined;
    return { ...input, tailnetId };
  };

  handleSave(
    ipcChannels.knownHosts.trust,
    async (_event, rawInput: KnownHostTrustInput) => {
      const input = resolveTrustScope(rawInput);
      // 신뢰는 그 호스트의 볼트에 둔다 — 팀 호스트의 키는 팀원 모두가 믿는다.
      const record = ctx.vaults.scopeOfHost(input.hostId).knownHosts.trust(input);
      ctx.activityLogs.append(
        "info",
        "audit",
        logMessage('knownHostsIpc.hostKeyTrusted'),
        {
          hostId: input.hostId,
          host: input.host,
          port: input.port,
          fingerprintSha256: input.fingerprintSha256,
        },
      );
      return record;
    },
  );

  handleSave(
    ipcChannels.knownHosts.replace,
    async (_event, rawInput: KnownHostTrustInput) => {
      const input = resolveTrustScope(rawInput);
      const record = ctx.vaults.scopeOfHost(input.hostId).knownHosts.trust(input);
      ctx.activityLogs.append("warn", "audit", logMessage('knownHostsIpc.hostKeyReplaced'), {
        host: input.host,
        port: input.port,
        fingerprintSha256: input.fingerprintSha256,
      });
      return record;
    },
  );

  handleSave(ipcChannels.knownHosts.remove, async (_event, id: string) => {
    // 그 기록이 든 볼트에서 지운다 — 팀 것은 멤버 모두가 다음 접속에서 다시 확인한다.
    ctx.vaults.scopeOf("knownHosts", id).knownHosts.remove(id);
    ctx.activityLogs.append(
      "info",
      "audit",
      logMessage('knownHostsIpc.hostKeyRemoved'),
      {
        knownHostId: id,
      },
    );
  });

  ipcMain.handle(ipcChannels.logs.list, async () => ctx.listActivityLogs());

  ipcMain.handle(ipcChannels.logs.clear, async () => {
    ctx.activityLogs.clear();
    // 받아 둔 다른 기기 줄도 지운다(그 전의 줄은 다시 받지 않는다). 서버의 기록은 그대로다.
    ctx.logs.clearPersonal();
  });

  ipcMain.handle(
    ipcChannels.sessionReplays.open,
    async (event, recordingId: string, teamId?: string | null) => {
      await ctx.sessionReplayService.openReplayWindow(
        recordingId,
        ctx.resolveWindowFromSender(event.sender),
        teamId ?? null,
      );
    },
  );

  ipcMain.handle(
    ipcChannels.sessionReplays.load,
    async (_event, recordingId: string, teamId?: string | null) =>
      ctx.sessionReplayService.load(recordingId, teamId ?? null),
  );

  ipcMain.handle(
    ipcChannels.sessionReplays.readSegment,
    async (_event, recordingId: string, segmentIndex: number, teamId?: string | null) =>
      ctx.sessionReplayService.readSegment(recordingId, segmentIndex, teamId ?? null),
  );

  ipcMain.handle(
    ipcChannels.sessionReplays.readSnapshot,
    async (_event, recordingId: string, segmentIndex: number, teamId: string) =>
      ctx.sessionReplayService.readSnapshot(recordingId, segmentIndex, teamId),
  );

  ipcMain.handle(ipcChannels.sessionReplays.storageUsage, async () =>
    ctx.sessionReplayService.getStorageUsage(),
  );

  ipcMain.handle(
    ipcChannels.keychain.list,
    async (_event, vaultId?: string | null) => resolveListedVault(ctx.vaults, vaultId)?.credentials.listMetadata() ?? [],
  );

  ipcMain.handle(ipcChannels.keychain.load, async (_event, secretRef: string): Promise<LoadedManagedSecretPayload | null> => {
    const secret = ctx.vaults.getCredential(secretRef);
    if (!secret?.certificateText?.trim()) {
      return secret;
    }
    return { ...secret, certificateInfo: await ctx.inspectCertificate(secret.certificateText) };
  });

  ipcMain.handle(ipcChannels.keychain.copyPassword, async (_event, secretRef: string) => {
    const secret = ctx.vaults.getCredential(secretRef);
    if (!secret) {
      throw new Error(t('knownHostsIpc.secretNotFound'));
    }
    if (!secret.password) {
      throw new Error(t('knownHostsIpc.noStoredPassword'));
    }
    await clipboard.writeText(secret.password);
  });

  // 여러 개를 한 번에 받는다(호스트를 지우며 안 쓰게 된 것, 안 쓰는 것 정리). 하나씩 부르면 지울 때마다 상태 쓰기·동기화·
  // 화면 새로 읽기가 한 바퀴씩 돌고, 그러다 화면이 죽으면 반쯤 지운 채 남았다. 볼트마다 모아 지운다.
  handleSave(ipcChannels.keychain.remove, (_event, secretRefs: string[]) =>
    removeSavedCredentials(ctx, Array.isArray(secretRefs) ? secretRefs : []),
  );

  handleSave(
    ipcChannels.keychain.update,
    async (_event, input: KeychainSecretUpdateInput) => {
      const { credentials } = ctx.vaults.scopeOf("secrets", input.secretRef);
      const current = credentials.getById(input.secretRef);
      if (!current) {
        throw new Error("Keychain secret not found");
      }
      const { kind, username, domain } = current;
      const replacementSecrets = normalizeReplacementSecrets(input.secrets, kind);
      const validationError = validateReplacementSecrets(replacementSecrets);
      if (validationError) {
        throw new Error(validationError);
      }
      // 키가 그대로면 키에서 읽어 둔 것(지문 등)도 그대로다. 다른 키면 옛 키의 것이라 비운다.
      const keepsKey = Boolean(current.privateKeyPem) && current.privateKeyPem === replacementSecrets.privateKeyPem;
      credentials.save({
        ...(keepsKey ? current : { kind, username, domain }),
        ...replacementSecrets,
        secretRef: input.secretRef,
        // 빈 이름은 "그대로" 로 본다 — 이름 없는 자격증명은 고를 수 없다.
        label: input.label?.trim() || current.label,
      });
      ctx.activityLogs.append("info", "audit", logMessage('knownHostsIpc.sharedSecretUpdated'), {
        secretRef: input.secretRef,
      });
    },
  );

  handleSave(
    ipcChannels.keychain.cloneForHost,
    async (_event, input: KeychainSecretCloneInput) => {
      const host = ctx.vaults.getHost(input.hostId);
      if (!host || !input.sourceSecretRef || getHostSecretRef(host) !== input.sourceSecretRef) {
        throw new Error("Host is not linked to the selected keychain secret");
      }

      const replacementSecrets = normalizeReplacementSecrets(input.secrets, ctx.vaults.getCredential(input.sourceSecretRef)?.kind);
      const validationError = validateReplacementSecrets(replacementSecrets);
      if (validationError) {
        throw new Error(validationError);
      }

      // 새 비밀값은 그 호스트의 볼트에 둔다(팀 호스트면 그 팀).
      const scope = ctx.vaults.scopeOfHost(host.id);
      const label = input.label?.trim() ? input.label.trim() : ctx.describeHostLabel(host);
      const nextSecretRef = await ctx.persistSecret(label, replacementSecrets, scope);
      if (!nextSecretRef) {
        throw new Error(t('knownHostsIpc.secretCreateFailed'));
      }

      scope.hosts.setSecretRef(host.id, nextSecretRef);
      ctx.activityLogs.append(
        "info",
        "audit",
        logMessage('knownHostsIpc.hostSecretCreated'),
        {
          hostId: host.id,
          sourceSecretRef: input.sourceSecretRef,
          nextSecretRef,
        },
      );
    },
  );
}
