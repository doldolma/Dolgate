// 원격 화면 뜨기 — 두 코어(rdp-core·vnc-core)에 부탁하고 답을 받는다. 모양은 services/core-framing 의 snapshot.rs 와 같다.
// 에이전트가 원격 화면을 보고 조작할 때만 쓴다(external-mcp/desktop).

/** 원격 화면 안의 사각형(픽셀). */
export interface ScreenArea {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** 견주기(since)가 먼저고 적기(mark)가 나중이라, 같은 번호로 둘 다 부탁해도 된다. */
export interface SnapshotRequest {
  /** 화면의 이 부분만 본다. 없으면 전체다. */
  region?: ScreenArea;
  /** 이 번호에 적어 둔 화면과 견줘 달라진 칸을 센다. */
  since?: number;
  /** 지금 화면을 이 번호에 적어 둔다. */
  mark?: number;
  /** 그림도 받는다. 한 변(side)과 28x28 칸 수(patches)가 한도를 넘으면 줄여서 온다. */
  image?: { side: number; patches: number };
}

export interface Snapshot {
  desktopWidth: number;
  desktopHeight: number;
  /** 연결이나 크기 변경 뒤 무언가 보이기 시작했는가. 그 전에는 온통 검은 화면이고 그림도 주지 않는다. */
  painted: boolean;
  /** 원격 클립보드에 글을 실을 수 있는가(RDP). 호스트 설정이나 서버의 정책으로 막혀 있으면 false 다. */
  clipboard?: boolean;
  changedTiles?: number;
  /** since 번호에 적어 둔 것이 없다(화면 크기가 바뀌었거나 다시 붙었다). */
  baselineMissing?: boolean;
  image?: { area: ScreenArea; width: number; height: number; png: Uint8Array };
}

/** 코어가 stream 프레임의 메타데이터로 보내는 답. 그림(PNG)은 뒤따르는 바이트다. */
export interface SnapshotMetadata {
  type: string;
  requestId: string;
  sessionId: string;
  desktopWidth: number;
  desktopHeight: number;
  painted: boolean;
  clipboard?: boolean;
  changedTiles?: number;
  baselineMissing?: boolean;
  image?: { area: ScreenArea; width: number; height: number };
}

/** 화면에서 일어난 일. changed 는 '무언가 그려졌다'는 신호일 뿐, 정말 달라졌는지는 견줘 봐야 안다. */
export type RemoteScreenEvent = {
  type: "connected" | "changed" | "resized" | "closed";
  sessionId: string;
};

/** 화면을 뜨려는데 세션이 없거나 그사이 끝났다. */
export class ScreenClosedError extends Error {
  constructor() {
    super("The remote desktop session is closed.");
  }
}

/** 답을 기다리는 한도. 코어는 보통 0.1초 안에 답한다. */
const SNAPSHOT_LIMIT_MS = 15_000;

/** 답을 기다리는 화면 뜨기들. 관리자마다 하나다. */
export class PendingSnapshots {
  private readonly waiting = new Map<
    string,
    {
      sessionId: string;
      resolve: (snapshot: Snapshot) => void;
      reject: (error: Error) => void;
      timer: NodeJS.Timeout;
    }
  >();

  wait(requestId: string, sessionId: string): Promise<Snapshot> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => this.fail(requestId, "The remote desktop core did not answer in time."),
        SNAPSHOT_LIMIT_MS,
      );
      this.waiting.set(requestId, { sessionId, resolve, reject, timer });
    });
  }

  resolve(metadata: SnapshotMetadata, png: Uint8Array): void {
    const { image, desktopWidth, desktopHeight, painted, clipboard, changedTiles, baselineMissing } = metadata;
    this.take(metadata.requestId)?.resolve({
      desktopWidth,
      desktopHeight,
      painted,
      clipboard,
      changedTiles,
      baselineMissing,
      ...(image ? { image: { ...image, png } } : {}),
    });
  }

  fail(requestId: string, message: string): void {
    this.take(requestId)?.reject(new Error(message));
  }

  /** 세션이 끝났다. 번호가 없으면 코어가 끝난 것이라 모두다. */
  close(sessionId?: string): void {
    for (const [requestId, entry] of [...this.waiting])
      if (sessionId === undefined || entry.sessionId === sessionId)
        this.take(requestId)?.reject(new ScreenClosedError());
  }

  private take(requestId: string) {
    const entry = this.waiting.get(requestId);
    if (entry) {
      this.waiting.delete(requestId);
      clearTimeout(entry.timer);
    }
    return entry;
  }
}
