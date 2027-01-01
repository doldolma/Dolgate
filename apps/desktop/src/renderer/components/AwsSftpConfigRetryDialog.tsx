import { useLayoutEffect, useState } from 'react';
import { DialogBackdrop } from './DialogBackdrop';
import { Button, FieldGroup, Input, ModalBody, ModalFooter, ModalHeader, ModalShell, NumberInput, SectionLabel } from '../ui';
import { useTranslation } from 'react-i18next';

export interface AwsSftpConfigRetryDialogRequest {
  hostLabel: string;
  message: string;
  suggestedUsername: string;
  suggestedPort: number;
}

interface AwsSftpConfigRetryDialogProps {
  request: AwsSftpConfigRetryDialogRequest | null;
  onClose: () => void;
  onSubmit: (input: { username: string; port: number }) => Promise<void>;
}

export function AwsSftpConfigRetryDialog({ request, onClose, onSubmit }: AwsSftpConfigRetryDialogProps) {
  const { t: translate } = useTranslation();
  const [username, setUsername] = useState('');
  const [port, setPort] = useState(22);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // 화면에 그리기 전에 되돌린다 — 그린 뒤에 하면 그사이 친 것이 지워진다.
  useLayoutEffect(() => {
    setUsername(request?.suggestedUsername ?? '');
    setPort(request?.suggestedPort ?? 22);
    setShowAdvanced(false);
    setSubmitting(false);
    setError(null);
  }, [request]);

  if (!request) {
    return null;
  }

  const submit = async () => {
    const trimmedUsername = username.trim();
    if (!trimmedUsername) {
      setError(translate('awsSftpRetry.usernameRequired'));
      return;
    }
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      setError(translate('awsSftpRetry.portRequired'));
      return;
    }
    setSubmitting(true);
    try {
      await onSubmit({ username: trimmedUsername, port });
    } catch (submitError) {
      setError(submitError instanceof Error ? submitError.message : translate('awsSftpRetry.retryFailed'));
      setSubmitting(false);
    }
  };

  return (
    <DialogBackdrop dismissOnBackdrop={false} dismissDisabled={submitting} onDismiss={onClose}>
      <ModalShell role="dialog" aria-modal="true" aria-labelledby="aws-sftp-config-retry-title">
        <ModalHeader>
          <div>
            <SectionLabel>AWS SFTP</SectionLabel>
            <h3 id="aws-sftp-config-retry-title">{translate('awsSftpRetry.title', { label: request.hostLabel })}</h3>
          </div>
        </ModalHeader>
        {/* 틀린 포트는 아래 문구로 알린다. noValidate 가 없으면 브라우저가 제 말풍선을 띄우고 보내지 않는다. */}
        <form
          className="flex min-h-0 flex-1 flex-col"
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <ModalBody className="grid gap-4">
            <p className="text-[0.9rem] leading-[1.6] text-[var(--text-soft)]">{request.message}</p>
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
            <button
              type="button"
              className="self-start border-0 bg-transparent p-0 text-[0.9rem] font-semibold text-[var(--accent-strong)]"
              onClick={() => setShowAdvanced((current) => !current)}
            >
              {translate(showAdvanced ? 'awsSftpRetry.hideAdvanced' : 'awsSftpRetry.advanced')}
            </button>
            {showAdvanced ? (
              <FieldGroup label="SSH Port">
                <NumberInput
                  min={1}
                  max={65535}
                  value={port}
                  onValueChange={(next) => {
                    setPort(next);
                    setError(null);
                  }}
                />
              </FieldGroup>
            ) : null}
            {error ? <p className="text-[0.9rem] text-[var(--danger-text)]">{error}</p> : null}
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
              {translate('awsSftpRetry.retry')}
            </Button>
          </ModalFooter>
        </form>
      </ModalShell>
    </DialogBackdrop>
  );
}
