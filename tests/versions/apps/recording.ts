// @ts-nocheck — 1.10.1 과 지금의 데스크톱이 함께 쓴다.
/** 접속 하나를 녹화하고, 서버의 녹화를 본다. 세션 서비스가 하는 대로 한다. */
import { mkdirSync } from "node:fs";
import path from "node:path";
import { createInProcessScanHost } from "desktop/replay-scan-host";
import { ReplayEventsWriter } from "desktop/session-replay-events";
import { TeamReplayCache } from "desktop/team-replay-cache";
import { TeamReplayUploads } from "desktop/team-replay-uploads";
import { TeamReplayViewer } from "desktop/team-replay-viewer";

export function createRecordings({ api, limits, uploadAccess, viewAccess, act, sends }) {
  const active = new Set();
  const uploads = new TeamReplayUploads({
    api,
    getHistoryLimits: limits,
    openTeamAccess: uploadAccess,
    scanHost: createInProcessScanHost(),
    isRecordingActive: (recordingId) => active.has(recordingId),
    onTruncated: () => undefined,
  });
  const viewer = new TeamReplayViewer({ api, openTeamAccess: viewAccess, cache: new TeamReplayCache() });

  return {
    uploads,
    viewer,
    /** 접속해 이 글을 찍고 끝낸다. 녹화를 올리는 볼트가 아니면 이 기기에만 남는다. */
    async record(vaultId, hostId, recordingId, text) {
      const folder = path.join(process.env.DATA_DIR, "recordings");
      mkdirSync(folder, { recursive: true });
      const connectedAt = new Date().toISOString();
      const line = (status) => ({
        id: `session:${recordingId}`,
        level: "info",
        category: "session",
        kind: "session-lifecycle",
        message: "SSH 세션",
        messageKey: "core.sessionLog",
        messageParams: { kind: "SSH" },
        metadata: { sessionId: recordingId, hostId, hostLabel: hostId, title: hostId, connectionKind: "ssh", connectedAt, disconnectedAt: status === "closed" ? new Date().toISOString() : null, status, recordingId, hasReplay: true },
        createdAt: connectedAt,
        updatedAt: new Date().toISOString(),
      });
      act(line("connected"));
      const shared = sends(vaultId);
      if (shared) {
        active.add(recordingId);
        const startMeta = { sessionId: recordingId, hostId, hostLabel: hostId, title: hostId, connectionDetails: hostId, connectionKind: "ssh", connectedAt, initialCols: 80, initialRows: 24 };
        uploads.onRecordingStarted({ recordingId, teamId: vaultId, replayDirectoryPath: folder, startMeta });
      }
      const writer = new ReplayEventsWriter(path.join(folder, `${recordingId}.events.jsonl.gz`), path.join(folder, `${recordingId}.index.jsonl`), {
        segmentBytes: 64,
        onSegment: (segment, index, data) => shared && uploads.onSegment(recordingId, index, segment, data),
      });
      [...text].forEach((letter, index) => writer.append(JSON.stringify({ type: "output", atMs: index * 10, dataBase64: Buffer.from(letter).toString("base64") }), index * 10, letter.length));
      await writer.end();
      if (shared) {
        uploads.onRecordingEnded(recordingId, { disconnectedAt: new Date().toISOString(), durationMs: text.length * 10, lastSegment: writer.segments.length - 1 });
        active.delete(recordingId);
      }
      act(line("closed"));
      if (shared) await uploads.pump();
    },
    /** 서버의 녹화를 처음부터 끝까지 본 글. */
    async play(vaultId, recordingId) {
      const { segments } = await viewer.load(vaultId, recordingId);
      const parts = await Promise.all(segments.map((_segment, index) => viewer.readSegment(vaultId, recordingId, index)));
      return parts.map(({ data }) => Buffer.from(data).toString("utf8")).join("");
    },
  };
}

/** 이 기기에서 한 일 하나. */
export function deed(id, hostId) {
  const at = new Date().toISOString();
  return { id, level: "info", category: "audit", message: "호스트를 고침", messageKey: "hostsIpc.hostUpdated", messageParams: {}, metadata: { hostId, label: id }, createdAt: at, updatedAt: at };
}
