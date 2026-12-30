import { utf8ByteLength, VaultLogs, type ActivityLogRecord, type OwnLog } from '@dolssh/shared-core';
import { LOG_QUEUE_BYTES, LogStorage } from '../src/store/log-storage';
import type { PlainStorage } from '../src/store/vault-storage';
import { forgetVaults, loadVaults, logs, vaults } from '../src/store/vaults';
import '../test-support/app-vaults';
import { asyncStorageModule, savedApp } from '../test-support/storage';

/* 아직 안 올린 로그를 폰에 두기 — 껐다 켜기, 옛 앱의 것 옮기기, 안드로이드가 읽는 크기. */

const TEAM = 'team-acme';
const plain = asyncStorageModule as unknown as PlainStorage;
const act = (id: string, over: Partial<ActivityLogRecord> = {}): ActivityLogRecord => ({
  id,
  level: 'info',
  category: 'audit',
  message: id,
  metadata: null,
  createdAt: '2026-12-30T00:00:00.000Z',
  ...over,
});
const line = (id: string): OwnLog['queue'][number] => ({ id, createdAt: '2026-12-30T00:00:00.000Z', body: { v: 1, record: act(id) } });
const own = (...ids: string[]): OwnLog => ({ queue: ids.map(line), shared: null, clearedAt: null });
const saved = (vaultId: string) => (JSON.parse(savedApp.get(`dolgate-log:${vaultId}`) ?? '{"queue":[]}') as OwnLog).queue.map(({ body }) => body.record.id);
const reopen = async () => {
  const storage = new LogStorage(plain);
  await storage.read();
  return storage;
};

it('볼트마다 한 값에 두고, 다시 켜면 있다. 다 올라가면 지운다', async () => {
  const storage = await reopen();
  storage.save(TEAM, 'own', own('가', '나'));
  storage.save('team-beta', 'own', own('다'));
  await storage.flush();
  const again = await reopen();
  expect(again.list().sort()).toEqual([TEAM, 'team-beta']);
  expect(again.load(TEAM)).toEqual({ own: own('가', '나') });
  again.save(TEAM, 'own', own());
  again.remove('team-beta');
  await again.flush();
  expect([...savedApp.keys()].filter(key => key.startsWith('dolgate-log:'))).toEqual([]);
});

it('잇따라 쓰면 마지막 것이 남는다 — 저장소가 늦어도', async () => {
  const storage = await reopen();
  let delay = 30;
  asyncStorageModule.setMany.mockImplementation(async (entries: Record<string, string>) => {
    await new Promise<void>(resolve => setTimeout(resolve, (delay -= 10)));
    Object.entries(entries).forEach(([key, value]) => savedApp.set(key, value));
  });
  storage.save(TEAM, 'own', own('하나'));
  storage.save(TEAM, 'own', own('하나', '둘'));
  await storage.flush();
  expect(saved(TEAM)).toEqual(['하나', '둘']);
});

it('쓰지 못해도 던지지 않고, 다음 것은 쓴다', async () => {
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  const storage = await reopen();
  asyncStorageModule.setMany.mockRejectedValueOnce(new Error('가득 참'));
  storage.save(TEAM, 'own', own('하나'));
  storage.save(TEAM, 'own', own('하나', '둘'));
  await storage.flush();
  expect(saved(TEAM)).toEqual(['하나', '둘']);
  expect(warn).toHaveBeenCalledTimes(1);
  warn.mockRestore();
});

it('1.10.1 이 한 값에 두던 줄을 팀마다 옮기고 그 값을 지운다', async () => {
  const former = (id: string) => ({ eventId: `줄-${id}`, createdAt: '2026-12-20T00:00:00.000Z', queuedAt: 1, body: { v: 1, phase: 'end', client: 'mobile', record: act(id) } });
  savedApp.set('dolgate-mobile-team-history', JSON.stringify({ version: 1, teams: { [TEAM]: [former('가'), former('나')], 'team-beta': [former('다')] } }));
  const storage = await reopen();
  await storage.flush();
  expect([saved(TEAM), saved('team-beta')]).toEqual([['가', '나'], ['다']]);
  expect(storage.load(TEAM)!.own!.queue[0]).toEqual({ id: '줄-가', createdAt: '2026-12-20T00:00:00.000Z', body: { v: 1, phase: 'end', client: 'mobile', record: act('가') } });
  expect(savedApp.has('dolgate-mobile-team-history')).toBe(false);
});

it('깨진 값은 없는 것으로 본다', async () => {
  savedApp.set('dolgate-mobile-team-history', '{깨짐');
  savedApp.set(`dolgate-log:${TEAM}`, '{깨짐');
  expect((await reopen()).list()).toEqual([]);
});

it('오래 끊겨 쌓여도 안드로이드가 읽는 크기(2MB)를 넘지 않고, 넘치면 오래된 것부터 버린다', async () => {
  const storage = await reopen();
  const long = new VaultLogs({ vaults, client: 'mobile', queueBytes: LOG_QUEUE_BYTES });
  long.open(storage);
  for (let index = 0; index < 400; index += 1) {
    long.note(act(`일 ${index}`, { message: '가'.repeat(2_000) }), TEAM);
  }
  long.close();
  await storage.flush();
  const text = savedApp.get(`dolgate-log:${TEAM}`)!;
  expect(utf8ByteLength(text)).toBeLessThan(1024 * 1024);
  expect(utf8ByteLength(text)).toBeGreaterThan(500 * 1024);
  expect(saved(TEAM).at(-1)).toBe('일 399');
});

it('다른 계정이 되면 남은 로그를 지우고, 그 뒤의 일은 남긴다', async () => {
  await loadVaults();
  logs.note(act('앞 계정의 일'), TEAM);
  await new Promise<void>(resolve => setImmediate(resolve));
  await forgetVaults();
  expect([logs.hasQueued, savedApp.has(`dolgate-log:${TEAM}`)]).toEqual([false, false]);
  logs.note(act('새 계정의 일'), TEAM);
  await new Promise<void>(resolve => setTimeout(resolve, 5));
  expect(saved(TEAM)).toEqual(['새 계정의 일']);
});
