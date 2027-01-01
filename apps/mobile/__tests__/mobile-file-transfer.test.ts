import { Alert, NativeModules } from 'react-native';
import {
  askUploadClash,
  pickDownloadFile,
  pickUploadFile,
  saveDownload,
} from '../src/lib/mobile-file-transfer';

const mockPick = jest.fn();
jest.mock('@react-native-documents/picker', () => ({
  pick: (...args: unknown[]) => mockPick(...args),
  isErrorWithCode: (error: unknown) =>
    typeof error === 'object' && error !== null && 'code' in error,
  errorCodes: { OPERATION_CANCELED: 'OPERATION_CANCELED' },
  types: { allFiles: '*/*' },
}));

const native = {
  stageUpload: jest.fn(),
  pickDownloadFile: jest.fn(),
  saveDownload: jest.fn(),
};
(NativeModules as Record<string, unknown>).DolsshFileTransferModule = native;

const cancelled = Object.assign(new Error('취소'), {
  code: 'DOCUMENT_PICKER_CANCELED',
});

beforeEach(() => jest.resetAllMocks());

describe('choosing a file to upload', () => {
  // 아이폰은 이름을 자모로 풀어서 준다. 서버에는 합쳐진 이름으로 올라가야 한다.
  it('copies it into the app and puts a decomposed Korean name back together', async () => {
    mockPick.mockResolvedValue([
      { uri: 'file:///picked', name: '사진 (1).jpg'.normalize('NFD'), size: 3 },
    ]);
    native.stageUpload.mockResolvedValue({
      folder: '/tmp/up',
      path: '/tmp/up/upload',
      size: 3,
    });
    const picked = await pickUploadFile();
    expect(native.stageUpload).toHaveBeenCalledWith('file:///picked');
    expect(picked).toEqual({
      folder: '/tmp/up',
      path: '/tmp/up/upload',
      name: '사진 (1).jpg'.normalize('NFC'),
      size: 3,
    });
  });

  it('is nothing when the person backs out', async () => {
    mockPick.mockRejectedValue({ code: 'OPERATION_CANCELED' });
    expect(await pickUploadFile()).toBeNull();
    expect(native.stageUpload).not.toHaveBeenCalled();
  });
});

describe('asking what to do with a file of the same name', () => {
  it.each([
    ['취소', null],
    ['이름 바꿔 저장', 'keepBoth'],
    ['덮어쓰기', 'overwrite'],
  ])('%s answers %s', async (label, answer) => {
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    const asked = askUploadClash('a.txt');
    const [title, name, buttons] = alert.mock.calls[0];
    expect([title, name]).toEqual([
      '같은 이름의 파일이 이미 존재합니다',
      'a.txt',
    ]);
    buttons?.find(button => button.text === label)?.onPress?.();
    await expect(asked).resolves.toBe(answer);
  });
});

describe('saving a download', () => {
  it('is nothing when the person backs out of choosing the place', async () => {
    native.pickDownloadFile.mockRejectedValue(cancelled);
    expect(await pickDownloadFile('a.txt')).toBeNull();
  });

  // iOS 는 저장할 때 고른다. 그때 그만두면 받은 것을 버리게 되므로 말해 준다.
  it('says so when the person backs out while saving', async () => {
    native.saveDownload.mockRejectedValue(cancelled);
    await expect(
      saveDownload('/tmp/stage/a.txt', { name: 'a.txt' }),
    ).rejects.toThrow('저장이 취소되었습니다.');
    expect(native.saveDownload).toHaveBeenCalledWith('/tmp/stage/a.txt', null);
  });
});
