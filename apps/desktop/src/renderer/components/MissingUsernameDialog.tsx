import { useLayoutEffect, useState } from "react";
import { DialogBackdrop } from "./DialogBackdrop";
import { Button, FieldGroup, Input, ModalBody, ModalFooter, ModalHeader, ModalShell, SectionLabel } from '../ui';
import { useTranslation } from "react-i18next";
import { t } from '../i18n';

export interface MissingUsernameDialogRequest {
  hostLabel: string;
  source: "ssh" | "sftp" | "containers" | "containerShell" | "portForward";
  /** 팀 호스트 — 입력한 이름은 팀 레코드가 아니라 내 자격 증명에 들어간다(F4). */
  teamHost?: boolean;
}

interface MissingUsernameDialogProps {
  request: MissingUsernameDialogRequest | null;
  onClose: () => void;
  onSubmit: (input: { username: string }) => Promise<void>;
}

function resolveMessage(source: MissingUsernameDialogRequest["source"], teamHost = false): string {
  if (teamHost) {
    return t(`missingUsername.team.${source}`);
  }
  switch (source) {
    case "sftp":
      return t('missingUsername.sftp');
    case "containers":
      return t('missingUsername.containers');
    case "containerShell":
      return t('missingUsername.containerShell');
    case "portForward":
      return t('missingUsername.portForward');
    default:
      return t('missingUsername.ssh');
  }
}

export function MissingUsernameDialog({
  request,
  onClose,
  onSubmit,
}: MissingUsernameDialogProps) {
  const { t: translate } = useTranslation();
  const [username, setUsername] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // 화면에 그리기 전에 되돌린다 — 그린 뒤에 하면 그사이 친 것이 지워진다.
  useLayoutEffect(() => {
    setUsername("");
    setSubmitting(false);
    setError(null);
  }, [request]);

  if (!request) {
    return null;
  }

  const submit = async () => {
    if (!username.trim()) {
      setError(translate('sessionStore.usernameRequired'));
      return;
    }
    setSubmitting(true);
    try {
      await onSubmit({ username: username.trim() });
    } catch (submitError) {
      setError(
        submitError instanceof Error
          ? submitError.message
          : translate('missingUsername.saveFailed'),
      );
      setSubmitting(false);
    }
  };

  return (
    <DialogBackdrop dismissOnBackdrop={false} dismissDisabled={submitting} onDismiss={onClose}>
      <ModalShell
        role="dialog"
        aria-modal="true"
        aria-labelledby="missing-username-title"
      >
        <ModalHeader>
          <div>
            <SectionLabel>SSH Username</SectionLabel>
            <h3 id="missing-username-title">
              {translate('missingUsername.prompt', { label: request.hostLabel })}
            </h3>
          </div>
        </ModalHeader>
        <form
          className="flex min-h-0 flex-1 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <ModalBody className="grid gap-4">
            <p className="text-[0.9rem] leading-[1.6] text-[var(--text-soft)]">
              {resolveMessage(request.source, request.teamHost)}
            </p>
            <FieldGroup label="SSH Username">
              <Input
                type="text"
                autoFocus
                value={username}
                onChange={(event) => {
                  setUsername(event.target.value);
                  setError(null);
                }}
                placeholder="ubuntu"
              />
            </FieldGroup>
            {error ? (
              <p className="text-[0.9rem] text-[var(--danger-text)]">{error}</p>
            ) : null}
          </ModalBody>
          <ModalFooter>
            <Button variant="secondary" onClick={onClose} disabled={submitting}>
              {translate('common.cancel')}
            </Button>
            <Button
              type="submit"
              variant="primary"
              disabled={submitting}
            >
              {translate('missingUsername.submit')}
            </Button>
          </ModalFooter>
        </form>
      </ModalShell>
    </DialogBackdrop>
  );
}
