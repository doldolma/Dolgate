// RDP 세션 타입. rdp-core(services/rdp-core)의 protocol.rs와 짝을 이룬다.

export interface RdpMonitorRequest {
  width: number;
  height: number;
  left?: number;
  top?: number;
  primary?: boolean;
}

export interface RdpConnectOptions {
  /** 공유할 로컬 폴더들. 비어 있으면 드라이브를 붙이지 않는다. */
  drives?: RdpDriveRequest[];
  host: string;
  port?: number;
  username: string;
  password: string;
  domain?: string | null;
  // 지금은 항목 1개만 허용한다. 멀티모니터가 붙으면 그대로 늘어난다.
  monitors: RdpMonitorRequest[];
  /**
   * 관리 세션으로 붙는다(mstsc 의 `/admin`).
   *
   * RDS 라이선스를 소모하지 않고, 세션 수 제한에 걸렸을 때도 붙는다. 켜지 않으면 일반 세션이다.
   */
  adminSession?: boolean;
  /** 원격 소리를 받는다. 생략하면 켜짐. */
  audio?: boolean;
  /** 마이크를 원격으로 보낸다(AUDIO_INPUT). 생략하면 **꺼짐** — 켠 호스트에서만 연다. */
  microphone?: boolean;
  /** 카메라를 원격으로 보낸다(MS-RDPECAM). 생략하면 **꺼짐** — 켠 호스트에서만 연다. */
  camera?: boolean;
  /** 원격과 클립보드를 주고받는다. 생략하면 켜짐. */
  clipboard?: boolean;
  /** 색 깊이(비트). 생략하면 커넥터 기본값(32). 16 만 특별히 다룬다. */
  colorDepth?: 16;
  /**
   * 실제로 TCP 를 열 주소(`host:port`). 생략하면 `host`/`port` 로 붙는다.
   *
   * tailnet 경유일 때 ssh-core 가 연 로컬 포워드 주소가 온다. **`host` 는 논리 이름으로 그대로
   * 남는다** — TLS 서버 이름과 인증서 지문 핀의 키가 그것이다.
   */
  dialAddress?: string;
}

/**
 * 배치도에 그릴 로컬 디스플레이 하나.
 *
 * 좌표는 모든 디스플레이가 공유하는 하나의 DIP 좌표계다 — 화면별 scaleFactor 를 곱하면 안 된다.
 * 주 디스플레이가 원점이라 다른 화면은 음수 좌표를 가질 수 있다.
 */
export interface RdpLocalMonitor {
  id: number;
  label: string;
  left: number;
  top: number;
  width: number;
  height: number;
  /** OS 가 정한 주 디스플레이. 선택에서 빠지면 고른 것 중 첫 번째가 주가 된다. */
  primary: boolean;
}

// 프레임버퍼 안에서 각 모니터가 차지하는 위치(0 기준).
export interface RdpMonitorPlacement {
  index: number;
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface RdpConnectedPayload {
  desktopWidth: number;
  desktopHeight: number;
  monitors: RdpMonitorPlacement[];
  /**
   * 접속한 계정의 표시용 이름(도메인이 있으면 `DOMAIN\user`). 코어가 보내는 값이 아니라
   * 메인 IPC 가 자격증명에서 채워 렌더러로 넘긴다 — 계정은 호스트 레코드에 없어서
   * 렌더러가 달리 알 방법이 없다.
   */
  username?: string;
}

// 갱신된 사각형 하나. pixels는 width * height * 4 바이트 RGBA이고 이미 촘촘히 packed 되어
// 있어서 렌더러가 texSubImage2D/putImageData 로 바로 넘길 수 있다.
export interface RdpFramePayload {
  sessionId: string;
  x: number;
  y: number;
  width: number;
  height: number;
  pixels: Uint8Array;
}

// 렌더러 -> rdp-core 입력. 좌표는 이미 원격 데스크톱 픽셀로 환산해서 보낸다 —
// 캔버스 표시 배율은 렌더러 사정이고, 코어는 원격 해상도만 안다.
// 원격 오디오 한 조각. pcm 은 인터리브된 리틀엔디언 정수 샘플이다.
export interface RdpAudioPayload {
  sessionId: string;
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
  timestamp: number;
  pcm: Uint8Array;
}

/**
 * 코어로 보내는 공유 폴더 하나.
 *
 * 호스트 레코드의 `RdpDriveShare`(shared-core)와 다르다 — 이쪽은 원격에 보일 `label` 을 이미
 * 확정해 실어 보낸다. 이름 규칙은 `describeRdpDrives` 한 곳에만 두기 때문이다.
 */
export interface RdpDriveRequest {
  label: string;
  path: string;
  /** 원격이 이 폴더를 수정하지 못하게 한다. */
  readOnly: boolean;
}

export type RdpInputEvent =
  | { kind: 'mouseMove'; x: number; y: number }
  /**
   * OS 화면 좌표로 표현한 이동. 메인 프로세스가 데스크톱 좌표로 옮겨 mouseMove 로 바꿔 보낸다.
   *
   * 모니터마다 창을 펼쳤을 때 쓴다. 버튼을 누른 채 드래그하면 OS 가 이후 이벤트를 처음 누른
   * 창에만 보내므로, 그 창이 자기 캔버스 기준으로 환산하면 옆 모니터를 표현할 수 없다.
   * 화면 좌표는 어느 창이 받았든 같아서 그 문제가 없다.
   */
  | { kind: 'mouseMoveScreen'; screenX: number; screenY: number }
  | { kind: 'mouseButton'; button: number; pressed: boolean }
  | { kind: 'wheel'; vertical: boolean; delta: number }
  // scancode 는 확장 키를 0xE000 비트로 표현한 u16.
  | { kind: 'key'; scancode: number; pressed: boolean }
  | { kind: 'unicode'; character: string; pressed: boolean }
  /** 이 컴퓨터의 잠금 키 상태. 원격을 여기에 맞춘다. */
  | { kind: 'locks'; caps: boolean; num: boolean; scroll: boolean };

// 서버가 제시한 인증서. 사용자가 눈으로 대조할 수 있게 지문 외 식별 정보도 함께 준다.
export interface RdpCertificateInfo {
  fingerprint: string;
  subject: string;
  issuer: string;
  notAfter: string;
}

// 저장된 핀과 대조한 결과.
export type RdpCertificateStatus =
  // 처음 보는 서버 — 신뢰하면 지문을 저장한다.
  | 'unknown'
  // 저장된 지문과 다르다. 정상 재설치일 수도, 다른 기계일 수도 있다.
  | 'changed';

export interface RdpCertificatePrompt {
  sessionId: string;
  hostId: string;
  hostLabel: string;
  status: RdpCertificateStatus;
  certificate: RdpCertificateInfo;
  /** status가 'changed'일 때 이전에 신뢰했던 지문. */
  previousFingerprint?: string | null;
}

/**
 * 계정·비밀번호를 넣으면 풀리는 RDP 로그온 실패(rdp-core 의 `crate::failure`). 붙는 중에 이것으로 끝나면 메인은 실패 대신
 * "넣어야 붙는다"(credentialsNeeded)로 돌려주고, 화면이 요청 창을 띄운다. 잠김·만료·원격 로그인 금지는 다시 넣어도 풀리지
 * 않으므로 여기 없다 — 실패 카드에 그 까닭을 보인다.
 */
export const RDP_CREDENTIAL_FAILURES = ['password-required', 'auth-rejected'] as const;

export type RdpCredentialFailure = (typeof RDP_CREDENTIAL_FAILURES)[number];

export function isRdpCredentialFailure(code: string | null | undefined): code is RdpCredentialFailure {
  return (RDP_CREDENTIAL_FAILURES as readonly string[]).includes(code ?? '');
}

export type RdpSessionEvent =
  | { type: 'connected'; sessionId: string; payload: RdpConnectedPayload }
  | {
      type: 'error';
      sessionId: string;
      message: string;
      /**
       * 코어가 판정한 실패 원인 코드(`ErrorPayload.failure`).
       *
       * 문구를 다시 뜯지 않기 위해 함께 싣는다 — 소켓 원인은 errno 로(core_framing::neterr),
       * 인증 실패는 프로토콜에서(rdp-core 의 src/failure.rs) 코어가 이미 판정했다. 원인을
       * 모르면 없다.
       */
      failure?: string | null;
    }
  /**
   * 세션이 끝났다.
   *
   * `graceful` 이면 원격에서 로그오프했거나 서버가 세션을 끊은 것이다 — 자동 재연결을 하면
   * 사용자가 끝낸 세션을 되살린다. 네트워크가 끊긴 경우는 `error` 로 오고 여기는 거짓이다.
   */
  | {
      type: 'closed';
      sessionId: string;
      graceful?: boolean;
      reason?: string | null;
      /**
       * 앱이 닫았다면 그 까닭(팀에서 빠짐 등). 있으면 화면은 탭을 지우지 않고 다시 시도 없이 이 문구를 보인다.
       */
      notice?: string;
    }
  // 해상도가 실제로 바뀌었다. 캔버스와 누적 버퍼를 새 크기로 다시 만들어야 한다.
  | {
      type: 'resized';
      sessionId: string;
      desktopWidth: number;
      desktopHeight: number;
      /**
       * 새 크기에서 각 모니터가 차지하는 사각형.
       *
       * 크기만 알리면 배치를 나눠 그리는 창들이 옛 사각형으로 잘라 그린다.
       */
      monitors: RdpMonitorPlacement[];
    }
  | { type: 'certificatePrompt'; sessionId: string; prompt: RdpCertificatePrompt }
  /**
   * 이 창이 맡을 화면 영역이 정해졌다. 모니터별로 창을 펼치거나 접을 때 온다.
   *
   * region 이 null 이면 데스크톱 전체를 그린다(평소 상태).
   */
  | {
      type: 'monitorRegion';
      sessionId: string;
      region: RdpMonitorPlacement | null;
    }
  /**
   * 마이크 캡처 사양이 정해졌다(AUDIO_INPUT 협상 완료).
   *
   * **서버가 자기 형식 목록에서 고른 값이다.** 이 사양대로 캡처해야 원격에서 소리가 빠르거나
   * 느리게 들리지 않는다. 이 이벤트가 오기 전에는 마이크를 열지 않는다 — 미리 열면 사용자에게
   * 권한을 묻고도 쓰지 못한 채 다시 열어야 한다.
   */
  /**
   * 마이크를 쓸 수 없다.
   *
   * 지금은 이유가 하나다 — 우리는 요청했는데 서버가 AUDIO_INPUT 채널을 열지 않았다(윈도우가
   * 오디오 녹음 리디렉션을 막아 둔 구성). **이 알림이 없으면 사용자는 마이크가 켜진 줄 알고
   * 원격에서 말한다.**
   */
  | {
      type: 'microphoneUnavailable';
      sessionId: string;
      payload: { reason: 'serverRefused' };
    }
  /**
   * 카메라 캡처를 시작하라. **서버가 사양을 정한다** — 우리가 광고한 것과 다를 수 있고, 다른
   * 사양으로 캡처하면 원격에서 찌그러진 화면이 된다.
   */
  | {
      type: 'cameraStart';
      sessionId: string;
      payload: { width: number; height: number; fps: number };
    }
  | { type: 'cameraStop'; sessionId: string; payload: Record<string, never> }
  /**
   * 프레임 한 장을 더 보낼 수 있다(credit).
   *
   * 서버가 한 장씩 허락하고, H.264 는 인코딩된 프레임을 버릴 수 없다(참조 사슬이 끊긴다).
   * 그래서 렌더러는 이 알림이 있을 때만 인코딩한다 — 버리는 것은 인코딩 전에 한다.
   */
  | {
      type: 'cameraCredit';
      sessionId: string;
      payload: { credit: number };
    }
  | {
      type: 'microphoneFormat';
      sessionId: string;
      payload: {
        sampleRate: number;
        channels: number;
        bitsPerSample: number;
        /** 서버가 한 번에 받고 싶어 하는 프레임 수. 0 이면 이전 값을 유지하라는 뜻이다. */
        framesPerPacket: number;
      };
    };
