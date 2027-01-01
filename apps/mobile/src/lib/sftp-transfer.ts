import type {
  EngineSftpConnection,
  EngineSftpTransferRequest,
  EngineSftpTransferState,
} from '../engine';
import { t } from '../i18n';
import { createLocalId } from './mobile';
import {
  deleteRemoteEntryRecursive,
  parentRemotePath,
  remoteBasename,
} from './remote-files';

/** 옮길 것 하나. 폴더면 그 안의 것까지 통째로다. localPath 는 앱 안의 임시 폴더에 있다(mobile-file-transfer). */
export type SftpTransferRequest =
  | {
      kind: 'upload';
      localPath: string;
      remotePath: string;
      /** 같은 이름의 파일을 두고 옆에 다른 이름으로 올린다. 없으면 덮어쓴다. */
      keepBoth?: boolean;
    }
  | {
      kind: 'download';
      remotePath: string;
      localPath: string;
      isDirectory: boolean;
    }
  | {
      kind: 'copy';
      sourcePath: string;
      targetPath: string;
      isDirectory: boolean;
    };

export interface SftpTransferListener {
  onProgress: (bytesTransferred: number) => void;
  /** 서버에 쓰고 있는 임시 파일. 다 옮겼거나 치웠으면 null — 끝난 뒤에도 이름이 남아 있으면 끊겨서 치우지 못한 것이다. */
  onPartialFile: (remotePath: string | null) => void;
}

/** 돌고 있는 전송 하나. */
export interface SftpTransfer {
  /** 다 옮기면 옮긴 바이트 수로 풀린다. 취소하면 SftpTransferCancelledError 로 끝난다. */
  done: Promise<number>;
  cancel: () => void;
  /** 취소한 전송이 서버에 만들던 것을 다 치우면 풀린다. 치운 것이 있으면 true. */
  cleaned: Promise<boolean>;
}

/** 사용자가 전송을 취소했다. */
export class SftpTransferCancelledError extends Error {}

/** 이 연결로는 더 할 수 없다. 끊겼거나, 서버가 답을 멈췄다 — 다시 붙어야 한다. */
export class SftpConnectionLostError extends Error {}

const connectionLost = (engineMessage: string) =>
  new SftpConnectionLostError(
    /stopped answering/.test(engineMessage)
      ? t('store.sftpNotAnswering')
      : t('store.sftpConnectionLost'),
  );

/** 엔진이 알린 SFTP 실패. 연결이 없어진 것만 읽을 수 있는 문구로 바꾼다 — 나머지는 원문이 유일한 단서라 그대로 둔다. */
export function readableSftpError(error: unknown): unknown {
  const message = error instanceof Error ? error.message : '';
  return /stopped answering|connection lost|sftp session is closed/.test(
    message,
  )
    ? connectionLost(message)
    : error;
}

/**
 * 데스크톱과 같은 엔진으로 옮긴다. 앱은 시키고, 진행률을 보이고, 그만두게 할 뿐이다 — 덮어쓰기·빈 파일·폴더·멈춘 서버는 모두 엔진이
 * 맡는다(services/ssh-core/internal/sftp).
 */
export function startEngineTransfer(
  sftp: EngineSftpConnection,
  request: SftpTransferRequest,
  listener: SftpTransferListener,
): SftpTransfer {
  const transferId = createLocalId('transfer');
  const writesToServer = request.kind !== 'download';
  let cancelled = false;

  const run = async (): Promise<number> => {
    let state: EngineSftpTransferState;
    try {
      state = await sftp.transfer(
        transferId,
        toEngineRequest(request),
        progress => {
          listener.onProgress(progress.bytesCompleted);
          if (writesToServer && progress.partialPath) {
            listener.onPartialFile(progress.partialPath);
          }
        },
      );
    } catch (error) {
      // 시작도 하지 못했다. 취소하면서 탭을 닫아도 이리로 온다.
      throw cancelled
        ? new SftpTransferCancelledError()
        : readableSftpError(error);
    }
    if (writesToServer) {
      listener.onPartialFile(state.partialPath || null);
    }
    if (state.status === 'cancelled') {
      // 취소하지 않았는데 취소됐으면, 끊긴 연결을 닫으면서 멈춘 것이다.
      throw cancelled ? new SftpTransferCancelledError() : connectionLost('');
    }
    if (state.status !== 'completed') {
      throw failureOf(request, state);
    }
    return state.bytesCompleted;
  };

  const done = run();
  return {
    done,
    cancel: () => {
      cancelled = true;
      sftp.cancelTransfer(transferId).catch(() => undefined);
    },
    cleaned: done.then(
      () => false,
      async error => {
        // 옮기던 파일은 엔진이 치운다. 폴더를 복사하다 말았으면 그때까지 만든 폴더가 남는다 — 새로 지은 이름이라 지워도 된다.
        if (
          !(error instanceof SftpTransferCancelledError) ||
          request.kind !== 'copy' ||
          !request.isDirectory
        ) {
          return false;
        }
        return deleteRemoteEntryRecursive(
          {
            listDirectory: path => sftp.list(path),
            delete: path => sftp.remove(path),
          },
          { path: request.targetPath, isDirectory: true },
        ).then(
          () => true,
          () => false,
        );
      },
    ),
  };
}

function toEngineRequest(
  request: SftpTransferRequest,
): EngineSftpTransferRequest {
  const [from, to] =
    request.kind === 'upload'
      ? [request.localPath, request.remotePath]
      : request.kind === 'download'
      ? [request.remotePath, request.localPath]
      : [request.sourcePath, request.targetPath];
  return {
    source: {
      kind: request.kind === 'upload' ? 'local' : 'remote',
      path: parentRemotePath(from),
    },
    target: {
      kind: request.kind === 'download' ? 'local' : 'remote',
      path: parentRemotePath(to),
    },
    items: [
      {
        name: remoteBasename(to),
        path: from,
        isDirectory: request.kind !== 'upload' && request.isDirectory,
        size: 0,
      },
    ],
    // 올리기는 겹치면 먼저 물었다(askUploadClash). 받기와 복사는 이미 겹치지 않는 자리를 골랐다.
    conflictResolution:
      request.kind === 'upload' && !request.keepBoth ? 'overwrite' : 'keepBoth',
    preserveMetadata: { mtime: false },
  };
}

/** 실패로 끝난 까닭. 앱이 아는 것만 우리말로 옮긴다. 나머지는 서버가 한 말이 유일한 단서라 그대로 둔다. */
function failureOf(
  request: SftpTransferRequest,
  state: EngineSftpTransferState,
): Error {
  const message = state.message ?? '';
  if (state.errorCode === 'connection_lost') {
    return connectionLost(message);
  }
  if (state.errorCode === 'into_itself') {
    return new Error(t('store.copyIntoItself'));
  }
  if (state.errorCode === 'is_a_directory' && request.kind === 'upload') {
    return new Error(t('store.folderInTheWay'));
  }
  return new Error(message);
}
