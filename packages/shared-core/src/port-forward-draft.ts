import {
  isAwsSsmPortForwardDraft,
  isContainerPortForwardDraft,
  isEcsTaskPortForwardDraft,
  isLoopbackBindAddress,
  type PortForwardDraft,
} from './models';

// 포트포워딩 규칙 입력의 검사와 저장 전 다듬기. 화면(규칙 편집 창)과 MCP 가 같이 쓴다 — 저장하는 쪽(메인)은 입력을
// 검사하지 않으므로, 둘이 따로 검사하면 한쪽으로만 이상한 규칙이 들어간다.

/** 입력의 문제. 화면은 portForward.error.<문제> 문구로 보여 준다. */
export type PortForwardDraftProblem =
  | 'nameRequired'
  | 'hostRequired'
  | 'localPortInvalid'
  | 'serviceRequired'
  | 'containerRequired'
  | 'containerNetworkRequired'
  | 'targetPortRequired'
  | 'targetPortInvalid'
  | 'ssmLoopbackRequired'
  | 'remoteHostRequired'
  | 'targetHostPortInvalid';

const MAX_PORT = 65535;
export const isPort = (value: unknown) =>
  typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= MAX_PORT;
/** 0 은 '빈 포트 아무거나'(ECS·컨테이너). */
const isPortOrAuto = (value: unknown) => value === 0 || isPort(value);

/** 규칙 입력의 첫 문제. 없으면 null. */
export function checkPortForwardDraft(draft: PortForwardDraft): PortForwardDraftProblem | null {
  if (!draft.label?.trim()) {
    return 'nameRequired';
  }
  if (!draft.hostId) {
    return 'hostRequired';
  }
  if (isEcsTaskPortForwardDraft(draft)) {
    if (!isPortOrAuto(draft.bindPort)) return 'localPortInvalid';
    if (!draft.serviceName?.trim()) return 'serviceRequired';
    if (!draft.containerName?.trim()) return 'containerRequired';
    if (!draft.targetPort || draft.targetPort <= 0) return 'targetPortRequired';
    return isPort(draft.targetPort) ? null : 'targetPortInvalid';
  }
  if (isContainerPortForwardDraft(draft)) {
    if (!isPortOrAuto(draft.bindPort)) return 'localPortInvalid';
    if (!draft.containerId) return 'containerRequired';
    if (!draft.networkName) return 'containerNetworkRequired';
    if (!draft.targetPort || draft.targetPort <= 0) return 'targetPortRequired';
    return isPort(draft.targetPort) ? null : 'targetPortInvalid';
  }
  if (!isPort(draft.bindPort)) {
    return 'localPortInvalid';
  }
  if (isAwsSsmPortForwardDraft(draft)) {
    if (!isLoopbackBindAddress(draft.bindAddress)) return 'ssmLoopbackRequired';
    if (!isPort(draft.targetPort)) return 'targetPortInvalid';
    if (draft.targetKind === 'remote-host' && !draft.remoteHost?.trim()) return 'remoteHostRequired';
    return null;
  }
  if (draft.mode !== 'dynamic' && (!draft.targetHost?.trim() || !isPort(draft.targetPort))) {
    return 'targetHostPortInvalid';
  }
  return null;
}

/** 저장할 모양으로 다듬는다 — 이름 앞뒤 공백, 고정 주소, 쓰지 않는 칸 비우기. 검사를 통과한 입력에 쓴다. */
export function tidyPortForwardDraft(draft: PortForwardDraft): PortForwardDraft {
  if (isEcsTaskPortForwardDraft(draft)) {
    return {
      ...draft,
      bindAddress: '127.0.0.1',
      serviceName: draft.serviceName.trim(),
      containerName: draft.containerName.trim(),
    };
  }
  if (isContainerPortForwardDraft(draft)) {
    return { ...draft, bindAddress: '127.0.0.1' };
  }
  if (isAwsSsmPortForwardDraft(draft)) {
    return {
      ...draft,
      bindAddress: draft.bindAddress.trim() || '127.0.0.1',
      remoteHost: draft.targetKind === 'remote-host' ? (draft.remoteHost?.trim() ?? null) : null,
    };
  }
  return {
    ...draft,
    targetHost: draft.mode === 'dynamic' ? null : (draft.targetHost?.trim() ?? null),
    targetPort: draft.mode === 'dynamic' ? null : (draft.targetPort ?? null),
  };
}
