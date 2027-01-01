// 옮길 자리에 같은 이름이 있을 때 묻는 창. SFTP 화면과 터미널(파일 끌어다 놓기)이 함께 쓰므로 앱 전체에 하나만 둔다.

import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useAppStore } from '../store/appStore';
import { Button, ModalBody, ModalFooter, ModalHeader, ModalShell, SectionLabel } from '../ui';
import { DialogBackdrop } from './DialogBackdrop';

export function TransferConflictDialog() {
  const names = useAppStore((state) => state.sftp.pendingConflictDialog?.names);
  // 물을 때마다 새로 그린다. 앞서 켠 "이 선택 기억"이 남아 있으면 다음 답까지 말없이 기억한다.
  return names ? <ConflictQuestion names={names} /> : null;
}

function ConflictQuestion({ names }: { names: string[] }) {
  const { t: translate } = useTranslation();
  const resolveConflict = useAppStore((state) => state.resolveSftpConflict);
  const dismissConflict = useAppStore((state) => state.dismissSftpConflict);
  const [rememberChoice, setRememberChoice] = useState(false);

  return (
    <DialogBackdrop dismissOnBackdrop={false} onDismiss={dismissConflict}>
      <ModalShell size="md">
        <ModalHeader>
          <div>
            <SectionLabel>Conflict</SectionLabel>
            <h3 className="m-0">{translate('sftp.conflict.title')}</h3>
          </div>
        </ModalHeader>
        <ModalBody>
          <p>{names.join(', ')}</p>
          <label className="mt-3 inline-flex items-center gap-2 text-[0.82rem] text-[var(--text-soft)]">
            <input
              type="checkbox"
              checked={rememberChoice}
              onChange={(event) => setRememberChoice(event.target.checked)}
            />
            {translate('sftp.conflict.remember')}
          </label>
        </ModalBody>
        <ModalFooter>
          <Button variant="secondary" onClick={dismissConflict}>
            {translate('common.cancel')}
          </Button>
          <Button variant="secondary" onClick={() => void resolveConflict('skip', rememberChoice)}>
            {translate('sftp.conflict.skip')}
          </Button>
          <Button variant="secondary" onClick={() => void resolveConflict('keepBoth', rememberChoice)}>
            {translate('sftp.conflict.rename')}
          </Button>
          <Button variant="primary" onClick={() => void resolveConflict('overwrite', rememberChoice)}>
            {translate('sftp.conflict.overwrite')}
          </Button>
        </ModalFooter>
      </ModalShell>
    </DialogBackdrop>
  );
}
