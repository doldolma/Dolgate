import {
  errorCodes,
  isErrorWithCode,
  keepLocalCopy,
  pick,
  types,
} from '@react-native-documents/picker';

export const documentPickerTypes = types;

export interface LocalPickedDocument {
  uri: string;
  name: string;
  size: number | null;
}

interface PickDocumentOptions {
  type: string[];
  fallbackName: string;
}

/** 파일을 고르게 한다. 돌려주는 uri 는 지금 이 앱만, 앱이 떠 있는 동안만 열 수 있다. */
export async function pickDocument({
  type,
  fallbackName,
}: PickDocumentOptions): Promise<LocalPickedDocument | null> {
  try {
    const [pickedFile] = await pick({ type });
    if (pickedFile.error) {
      throw new Error(pickedFile.error);
    }
    return {
      uri: pickedFile.uri,
      name: pickedFile.name ?? fallbackName,
      size: pickedFile.size,
    };
  } catch (error) {
    if (
      isErrorWithCode(error) &&
      error.code === errorCodes.OPERATION_CANCELED
    ) {
      return null;
    }
    throw error;
  }
}

/** 파일을 고르게 하고 앱 안에 복사해 둔다. */
export async function pickLocalDocument(
  options: PickDocumentOptions,
): Promise<LocalPickedDocument | null> {
  const picked = await pickDocument(options);
  if (!picked) {
    return null;
  }
  const [copyResult] = await keepLocalCopy({
    destination: 'cachesDirectory',
    files: [{ uri: picked.uri, fileName: picked.name }],
  });
  if (copyResult.status === 'error') {
    throw new Error(copyResult.copyError);
  }
  return { ...picked, uri: copyResult.localUri };
}
