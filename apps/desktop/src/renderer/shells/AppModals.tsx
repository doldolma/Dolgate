import { useMemo } from 'react';
import type { HostRecord } from '@shared';
import { AwsSftpConfigRetryDialog } from '../components/AwsSftpConfigRetryDialog';
import { CredentialRetryDialog } from '../components/CredentialRetryDialog';
import { KnownHostPromptDialog } from '../components/KnownHostPromptDialog';
import { MissingUsernameDialog } from '../components/MissingUsernameDialog';
import { PortForwardEditorHost } from '../components/PortForwardEditorHost';
import { SnippetVariablesDialog } from '../components/terminal-workspace/SnippetVariablesDialog';
import {
  SecretEditDialog,
  type SecretEditDialogRequest,
} from '../components/SecretEditDialog';
import { TransferConflictDialog } from '../components/TransferConflictDialog';
import { UpdateInstallConfirmDialog } from '../components/UpdateInstallConfirmDialog';
import { JoinTeamDialogHost } from '../components/teams/JoinTeamDialogHost';
import type { useAppModalViewModel, useAppSettingsViewModel } from '../view-models/appViewModels';
import { credentialRetryDialogRequest, findHost } from './appShellUtils';
import { useTranslation } from 'react-i18next';

/**
 * 내용이 그대로면 앞서 준 요청을 그대로 준다.
 *
 * 요청 창들은 새 요청을 받으면 칸을 비운다. 그릴 때마다 요청을 새로 만들어 넘기면, 로그가 한 줄 늘거나 동기화가 한 번 돌 때마다
 * 치던 비밀번호가 지워진다.
 */
function useSameRequest<T extends object | null>(request: T): T {
  const content = JSON.stringify(request);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(() => request, [content]);
}

interface AppModalsProps {
  hosts: HostRecord[];
  modalViewModel: ReturnType<typeof useAppModalViewModel>;
  settingsViewModel: ReturnType<typeof useAppSettingsViewModel>;
  secretEditRequest: SecretEditDialogRequest | null;
  onCloseSecretEditor: () => void;
  onSubmitSecretEditor: (input: {
    mode: 'update-shared' | 'clone-for-host';
    secretRef: string;
    hostId: string | null;
    secrets: {
      password?: string;
      passphrase?: string;
      privateKeyPem?: string;
      certificateText?: string;
    };
    label?: string;
  }) => Promise<void>;
  isUpdateInstallConfirmOpen: boolean;
  onCloseUpdateInstallConfirm: () => void;
  onConfirmInstallUpdate: () => Promise<void>;
  /** 계정 없이 쓰는 사람이 초대 링크를 열었을 때 로그인 창을 연다. */
  onRequestLogin: () => void;
}

export function AppModals({
  hosts,
  modalViewModel,
  settingsViewModel,
  secretEditRequest,
  onCloseSecretEditor,
  onSubmitSecretEditor,
  isUpdateInstallConfirmOpen,
  onCloseUpdateInstallConfirm,
  onConfirmInstallUpdate,
  onRequestLogin,
}: AppModalsProps) {
  const { t: translate } = useTranslation();
  const { pendingAwsSftpConfigRetry, pendingMissingUsernamePrompt } =
    modalViewModel;
  const credentialRetry = useSameRequest(
    credentialRetryDialogRequest(hosts, modalViewModel.pendingCredentialRetry),
  );
  const awsSftpConfigRetry = useSameRequest(
    pendingAwsSftpConfigRetry && {
      hostLabel:
        findHost(hosts, pendingAwsSftpConfigRetry.hostId)?.label ?? 'AWS Host',
      message: pendingAwsSftpConfigRetry.message,
      suggestedUsername: pendingAwsSftpConfigRetry.suggestedUsername,
      suggestedPort: pendingAwsSftpConfigRetry.suggestedPort,
    },
  );
  const missingUsername = useSameRequest(
    pendingMissingUsernamePrompt && {
      hostLabel:
        findHost(hosts, pendingMissingUsernamePrompt.hostId)?.label ?? 'SSH Host',
      source: pendingMissingUsernamePrompt.source,
      teamHost: modalViewModel.pendingMissingUsernameTeamHost,
    },
  );
  return (
    <>
      {/* 포트 포워딩 편집기. 포트 화면과 세션 패널이 같은 한 벌을 여기서 나눠 쓴다. */}
      <PortForwardEditorHost />
      <TransferConflictDialog />
      <KnownHostPromptDialog
        pending={modalViewModel.unownedHostKeyPrompt}
        onAccept={modalViewModel.acceptPendingHostKeyPrompt}
        onCancel={modalViewModel.dismissPendingHostKeyPrompt}
        onOpenSecuritySettings={() => {
          modalViewModel.dismissPendingHostKeyPrompt();
          settingsViewModel.openSettingsSection('security');
        }}
      />

      <CredentialRetryDialog
        request={credentialRetry}
        onClose={modalViewModel.dismissPendingCredentialRetry}
        onSubmit={modalViewModel.submitCredentialRetry}
      />

      <AwsSftpConfigRetryDialog
        request={awsSftpConfigRetry}
        onClose={modalViewModel.dismissPendingAwsSftpConfigRetry}
        onSubmit={modalViewModel.submitAwsSftpConfigRetry}
      />

      <MissingUsernameDialog
        request={missingUsername}
        onClose={modalViewModel.dismissPendingMissingUsernamePrompt}
        onSubmit={modalViewModel.submitMissingUsernamePrompt}
      />

      <SnippetVariablesDialog
        pending={modalViewModel.pendingStartupCommandPrompt}
        title={translate('appModals.startupVarsTitle')}
        confirmLabel={translate('appModals.startupVarsConfirm')}
        onConfirm={(values) => {
          void modalViewModel.confirmStartupCommandPrompt(values);
        }}
        onCancel={modalViewModel.cancelStartupCommandPrompt}
      />

      <SecretEditDialog
        request={secretEditRequest}
        onClose={onCloseSecretEditor}
        onSubmit={onSubmitSecretEditor}
      />

      <UpdateInstallConfirmDialog
        open={isUpdateInstallConfirmOpen}
        onClose={onCloseUpdateInstallConfirm}
        onConfirm={onConfirmInstallUpdate}
      />

      {/* 초대 링크의 참여 카드. 링크 페이지에서 넘어왔거나 Teams 탭에 붙여 넣은 링크다. */}
      <JoinTeamDialogHost onRequestLogin={onRequestLogin} />
    </>
  );
}
