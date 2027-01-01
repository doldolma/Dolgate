import { Alert, NativeModules } from 'react-native';
import { t } from '../i18n';
import { documentPickerTypes, pickDocument } from './document-picker';

// 기기의 파일을 앱으로 들이고 내보내는 길이다. 서버와는 앱 안의 임시 폴더를 사이에 두고 주고받는다 — 사용자가 고른 파일은 경로가
// 아니라 URI 로만 열려서 엔진이 바로 읽고 쓸 수 없다. 임시 폴더는 받은 쪽이 다 쓰고 지운다(deleteTransferFolder).

/** 올리려고 고른 파일을 임시 폴더에 복사해 둔 것. */
export interface StagedUpload {
  folder: string;
  path: string;
  name: string;
  size: number;
}

/** 받은 것을 저장할 자리. */
export interface DownloadPlace {
  name: string;
  /** 없으면 다 받은 뒤 저장할 때 고른다(iOS). */
  uri?: string;
}

interface NativeFileTransferModule {
  createTransferFolder(): Promise<string>;
  deleteTransferFolder(path: string): Promise<void>;
  stageUpload(
    sourceUri: string,
  ): Promise<{ folder: string; path: string; size: number }>;
  pickDownloadFile(fileName: string): Promise<DownloadPlace>;
  pickDownloadFolder(folderName: string): Promise<DownloadPlace>;
  saveDownload(path: string, destinationUri: string | null): Promise<string>;
  discardDownload(destinationUri: string): Promise<void>;
  createLocalFolder(path: string): Promise<void>;
  writeLocalChunk(
    path: string,
    offset: number,
    base64Chunk: string,
  ): Promise<void>;
  readLocalChunk(
    path: string,
    offset: number,
    length: number,
  ): Promise<{ base64: string; bytesRead: number }>;
}

function native(): NativeFileTransferModule {
  const module = NativeModules.DolsshFileTransferModule as
    | NativeFileTransferModule
    | undefined;
  if (!module) {
    throw new Error(t('fileTransfer.nativeModuleMissing'));
  }
  return module;
}

export async function pickUploadFile(): Promise<StagedUpload | null> {
  const picked = await pickDocument({
    type: [documentPickerTypes.allFiles],
    fallbackName: 'upload',
  });
  if (!picked) {
    return null;
  }
  return {
    ...(await native().stageUpload(picked.uri)),
    // 아이폰은 한글 이름을 자모로 풀어서 준다. 그대로 올리면 서버와 윈도우에서 "ㅅㅏㅈㅣㄴ" 으로 보인다.
    name: picked.name.normalize('NFC'),
  };
}

/** 올릴 자리에 같은 이름의 파일이 있을 때 어떻게 할지 묻는다. 그만두면 null. */
export function askUploadClash(
  name: string,
): Promise<'overwrite' | 'keepBoth' | null> {
  return new Promise(resolve => {
    Alert.alert(t('sftp.clashTitle'), name, [
      {
        text: t('common.cancel'),
        style: 'cancel',
        onPress: () => resolve(null),
      },
      { text: t('sftp.clashKeepBoth'), onPress: () => resolve('keepBoth') },
      {
        text: t('sftp.clashOverwrite'),
        style: 'destructive',
        onPress: () => resolve('overwrite'),
      },
    ]);
  });
}

export async function createTransferFolder(): Promise<string> {
  return native().createTransferFolder();
}

export async function deleteTransferFolder(path: string): Promise<void> {
  await native().deleteTransferFolder(path);
}

/** 파일 하나를 저장할 자리를 고르게 한다. 그만두면 null. */
export async function pickDownloadFile(
  fileName: string,
): Promise<DownloadPlace | null> {
  return orNullWhenCancelled(native().pickDownloadFile(fileName));
}

/** 여러 개나 폴더를 넣을 폴더를 고르게 한다. 그만두면 null. */
export async function pickDownloadFolder(
  folderName: string,
): Promise<DownloadPlace | null> {
  return orNullWhenCancelled(native().pickDownloadFolder(folderName));
}

/** 임시 폴더에 받아 둔 파일이나 폴더를 고른 자리에 저장하고, 저장된 이름을 돌려준다. */
export async function saveDownload(
  path: string,
  place: DownloadPlace,
): Promise<string> {
  try {
    return await native().saveDownload(path, place.uri ?? null);
  } catch (error) {
    if (isNativeCancelError(error)) {
      throw new Error(t('fileTransfer.saveCancelled'));
    }
    throw error;
  }
}

/** 저장하지 않기로 했을 때, 자리를 고르면서 생긴 빈 파일을 치운다. */
export async function discardDownload(place: DownloadPlace): Promise<void> {
  if (place.uri) {
    await native().discardDownload(place.uri);
  }
}

// 아래 셋은 조각으로 주고받는 길(aws-sftp-transfer)만 쓴다.

export async function createLocalFolder(path: string): Promise<void> {
  await native().createLocalFolder(path);
}

export async function writeLocalChunk(
  path: string,
  offset: number,
  base64Chunk: string,
): Promise<void> {
  await native().writeLocalChunk(path, offset, base64Chunk);
}

export async function readLocalChunk(
  path: string,
  offset: number,
  length: number,
): Promise<{ base64: string; bytesRead: number }> {
  return native().readLocalChunk(path, offset, length);
}

async function orNullWhenCancelled(
  picking: Promise<DownloadPlace>,
): Promise<DownloadPlace | null> {
  try {
    return await picking;
  } catch (error) {
    if (isNativeCancelError(error)) {
      return null;
    }
    throw error;
  }
}

function isNativeCancelError(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false;
  }
  const code = 'code' in error ? String(error.code) : '';
  const message = 'message' in error ? String(error.message) : '';
  return (
    code === 'DOCUMENT_PICKER_CANCELED' ||
    code === 'download_destination_busy' ||
    /cancel/i.test(message)
  );
}
