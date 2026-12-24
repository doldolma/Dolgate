import type { AuthType, HostDraft, HostRecord } from './models';

// 저장된 호스트와 수정용 입력(draft) 사이의 변환과 입력 검사. 화면(호스트 폼·복제·그룹 이동·AWS 새로고침)과 MCP 가
// 같이 쓴다.

/** 호스트 인증 방식 전부. 읽을 때 이 밖의 값만 기본값(password)으로 돌린다. */
export const HOST_AUTH_TYPES: readonly AuthType[] = [
  'password',
  'privateKey',
  'keyboardInteractive',
  'certificate',
  'agent',
];

export function isHostAuthType(value: unknown): value is AuthType {
  return typeof value === 'string' && (HOST_AUTH_TYPES as readonly string[]).includes(value);
}

/** 레코드에만 있는 값 — 입력이 아니다(id·시각, 전용 설정 함수로만 바뀌는 즐겨찾기·감지한 OS·메모). */
const RECORD_ONLY_KEYS = ['id', 'createdAt', 'updatedAt', 'favorite', 'detectedOs', 'notes'] as const;

/**
 * 저장된 호스트를 수정용 입력으로 바꾼다. 레코드에만 있는 값만 빼고 나머지는 그대로 옮긴다.
 *
 * 필드를 하나하나 나열해 옮기던 때는 새 필드가 생길 때마다 빠뜨려서, 복제·그룹 이동·AWS 정보 새로고침이 그 설정을
 * 조용히 지웠다(EC2·Warpgate 의 시작 명령, RDP 의 마이크·카메라, EC2 의 에이전트 포워딩). 저장하는 쪽(메인)은 종류마다
 * 아는 필드만 골라 쓰므로, 여기서 더 넘기는 것은 해가 없다.
 *
 * SSH 키·인증서 파일 경로는 비운다 — 저장할 때 그 내용은 비밀값으로 옮겨 가고 경로는 남기지 않는다.
 */
export function hostRecordToDraft(record: HostRecord, label: string = record.label): HostDraft {
  const fields: Record<string, unknown> = { ...record };
  for (const key of RECORD_ONLY_KEYS) {
    delete fields[key];
  }
  const draft: Record<string, unknown> = {
    ...fields,
    label,
    groupName: record.groupName ?? null,
    tags: record.tags ?? [],
    terminalThemeId: record.terminalThemeId ?? null,
  };
  if (record.kind === 'ssh') {
    draft.privateKeyPath = null;
    draft.certificatePath = null;
  }
  return draft as unknown as HostDraft;
}

/** 이름을 비워 두었을 때 쓸 이름(주소·장치 경로·인스턴스 이름 등). */
export function deriveDefaultHostLabel(draft: HostDraft): string {
  if (draft.kind === 'ssh') {
    return draft.hostname.trim();
  }
  if (draft.kind === 'serial') {
    if (draft.transport === 'local') {
      return draft.devicePath?.trim() || '';
    }
    const host = draft.host?.trim() ?? '';
    if (!host) {
      return '';
    }
    return draft.port ? `${host}:${draft.port}` : host;
  }
  if (draft.kind === 'rdp' || draft.kind === 'vnc') {
    return draft.hostname.trim();
  }
  if (draft.kind === 'aws-ec2') {
    return draft.awsInstanceName?.trim() || draft.awsInstanceId.trim();
  }
  if (draft.kind === 'aws-ecs') {
    return draft.awsEcsClusterName.trim();
  }
  return draft.label.trim();
}

const isPort = (value: unknown) =>
  typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 65535;

/** 호스트 폼이 저장을 허락하는 입력인가(자격증명 검사는 폼이 따로 한다). */
export function isHostDraftValid(draft: HostDraft): boolean {
  if (!(draft.label.trim() || deriveDefaultHostLabel(draft))) {
    return false;
  }
  if (draft.kind === 'aws-ec2' || draft.kind === 'aws-ecs') {
    return true;
  }
  if (draft.kind === 'ssh') {
    return Boolean(draft.hostname.trim()) && isPort(draft.port);
  }
  if (draft.kind === 'serial') {
    if (draft.transport === 'local') {
      return Boolean((draft.devicePath ?? '').trim());
    }
    return Boolean((draft.host ?? '').trim()) && isPort(draft.port);
  }
  if (draft.kind === 'rdp' || draft.kind === 'vnc') {
    // 계정·비밀번호는 자격증명이 갖는다(VNC 는 비밀번호가 없는 서버도 흔하다).
    return Boolean(draft.hostname.trim()) && isPort(draft.port);
  }
  if (draft.kind === 'warpgate-ssh') {
    return Boolean(draft.warpgateUsername.trim());
  }
  return true;
}
