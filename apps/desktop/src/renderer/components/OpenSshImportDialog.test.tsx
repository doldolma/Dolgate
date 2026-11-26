import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DesktopApi, OpenSshHostPreview, OpenSshProbeResult } from "@shared";
import {
  OpenSshImportDialog,
  filterOpenSshImportHosts,
} from "./OpenSshImportDialog";

const initialProbeResult: OpenSshProbeResult = {
  snapshotId: "snapshot-1",
  sources: [
    {
      id: "source:default",
      filePath: "C:/Users/tester/.ssh/config",
      origin: "default-ssh-dir",
      label: "~/.ssh/config",
    },
  ],
  warnings: [
    {
      code: "unsupported-host-pattern",
      message: "구체적인 별칭이 없는 Host 블록은 가져오지 않았습니다.",
    },
  ],
  hosts: [
    {
      key: "host-1",
      alias: "web",
      hostname: "web.example.com",
      port: 22,
      username: "ubuntu",
      authType: "privateKey",
      identityFilePath: "C:/Users/tester/.ssh/id_ed25519",
      sourceFilePath: "C:/Users/tester/.ssh/config",
      sourceLine: 4,
    },
  ],
  skippedExistingHostCount: 1,
  skippedDuplicateHostCount: 0,
};

const appendedProbeResult: OpenSshProbeResult = {
  ...initialProbeResult,
  sources: [
    ...initialProbeResult.sources,
    {
      id: "source:file",
      filePath: "D:/shared/team.conf",
      origin: "manual-file",
      label: "team.conf",
    },
  ],
  hosts: [
    ...initialProbeResult.hosts,
    {
      key: "host-2",
      alias: "db",
      hostname: "db.example.com",
      port: 2200,
      username: "postgres",
      authType: "password",
      identityFilePath: null,
      sourceFilePath: "D:/shared/team.conf",
      sourceLine: 9,
    },
  ],
  skippedExistingHostCount: 1,
  skippedDuplicateHostCount: 1,
};

const emptyProbeResult: OpenSshProbeResult = {
  snapshotId: "snapshot-empty",
  sources: [],
  hosts: [],
  warnings: [],
  skippedExistingHostCount: 0,
  skippedDuplicateHostCount: 0,
};

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((nextResolve) => {
    resolve = nextResolve;
  });
  return { promise, resolve };
}

function installMockApi() {
  const api = {
    openssh: {
      probeDefault: vi.fn().mockResolvedValue(initialProbeResult),
      addFileToSnapshot: vi.fn().mockResolvedValue(appendedProbeResult),
      importSelection: vi.fn().mockResolvedValue({
        createdHostCount: 2,
        createdSecretCount: 1,
        skippedHostCount: 0,
        warnings: [],
      }),
      discardSnapshot: vi.fn().mockResolvedValue(undefined),
    },
    shell: {
      pickOpenSshConfig: vi.fn().mockResolvedValue("D:/shared/team.conf"),
    },
  };

  Object.defineProperty(window, "dolssh", {
    configurable: true,
    value: api as unknown as DesktopApi,
  });

  return api;
}

describe("OpenSSH import dialog", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("filters hosts by alias, username, and key path metadata", () => {
    expect(filterOpenSshImportHosts(appendedProbeResult.hosts, "web")).toEqual([
      appendedProbeResult.hosts[0],
    ]);
    expect(
      filterOpenSshImportHosts(appendedProbeResult.hosts, "postgres"),
    ).toEqual([appendedProbeResult.hosts[1]]);
    expect(
      filterOpenSshImportHosts(appendedProbeResult.hosts, "id_ed25519"),
    ).toEqual([appendedProbeResult.hosts[0]]);
  });

  it("loads the default snapshot, appends manual files, and imports selected hosts into the current group", async () => {
    const api = installMockApi();
    const onClose = vi.fn();
    const onImported = vi.fn().mockResolvedValue(undefined);

    const { container } = render(
      <OpenSshImportDialog
        open
        currentGroupPath="Servers/Prod"
        onClose={onClose}
        onImported={onImported}
      />,
    );

    await waitFor(() => expect(api.openssh.probeDefault).toHaveBeenCalled());

    expect(screen.getByText("Import OpenSSH")).toBeInTheDocument();
    expect(await screen.findByText("web")).toBeInTheDocument();
    expect(screen.getByText("Servers/Prod")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "파일 불러오기" }));

    await waitFor(() =>
      expect(api.shell.pickOpenSshConfig).toHaveBeenCalled(),
    );
    await waitFor(() =>
      expect(api.openssh.addFileToSnapshot).toHaveBeenCalledWith({
        snapshotId: initialProbeResult.snapshotId,
        filePath: "D:/shared/team.conf",
      }),
    );

    expect(await screen.findByText("db")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "보이는 항목 모두 선택" }));
    fireEvent.click(screen.getByRole("button", { name: "가져오기" }));

    // onImported/onClose 는 importSelection 이 resolve 된 뒤에 불린다.
    await waitFor(() =>
      expect(onImported).toHaveBeenCalledWith({
        createdHostCount: 2,
        createdSecretCount: 1,
        skippedHostCount: 0,
        warnings: [],
      }),
    );
    expect(api.openssh.importSelection).toHaveBeenCalledWith({
      snapshotId: appendedProbeResult.snapshotId,
      selectedHostKeys: ["host-1", "host-2"],
      groupPath: "Servers/Prod",
    });
    expect(onClose).toHaveBeenCalled();
  });

  it("keeps the dialog usable when the default probe returns no hosts", async () => {
    const api = installMockApi();
    api.openssh.probeDefault.mockResolvedValueOnce(emptyProbeResult);

    const { container } = render(
      <OpenSshImportDialog
        open
        currentGroupPath={null}
        onClose={vi.fn()}
        onImported={vi.fn()}
      />,
    );

    await waitFor(() => expect(api.openssh.probeDefault).toHaveBeenCalled());

    expect(
      screen.getByText("가져올 수 있는 OpenSSH 호스트가 없습니다."),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "파일 불러오기" }),
    ).toBeInTheDocument();
  });

  it("closes when the backdrop is clicked while idle", async () => {
    const api = installMockApi();
    const onClose = vi.fn();
    const { container } = render(
      <OpenSshImportDialog
        open
        currentGroupPath={null}
        onClose={onClose}
        onImported={vi.fn()}
      />,
    );

    await waitFor(() => expect(api.openssh.probeDefault).toHaveBeenCalled());

    const backdrop = container.querySelector(".modal-backdrop") as HTMLElement;
    fireEvent.pointerDown(backdrop);
    fireEvent.click(backdrop);

    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("ignores backdrop clicks while a file is being appended", async () => {
    const api = installMockApi();
    const pendingAdd = createDeferred<OpenSshProbeResult>();
    api.openssh.addFileToSnapshot.mockReturnValueOnce(pendingAdd.promise);
    const onClose = vi.fn();

    const { container } = render(
      <OpenSshImportDialog
        open
        currentGroupPath={null}
        onClose={onClose}
        onImported={vi.fn()}
      />,
    );

    // 버튼은 첫 스냅샷이 도착한 뒤에 그려진다.
    fireEvent.click(await screen.findByRole("button", { name: "파일 불러오기" }));

    await waitFor(() =>
      expect(api.openssh.addFileToSnapshot).toHaveBeenCalled(),
    );

    const backdrop = container.querySelector(".modal-backdrop") as HTMLElement;
    fireEvent.pointerDown(backdrop);
    fireEvent.click(backdrop);

    expect(onClose).not.toHaveBeenCalled();

    pendingAdd.resolve(appendedProbeResult);
    await waitFor(() => expect(screen.getByText("db")).toBeInTheDocument());
  });
});

// 가져오기는 개인으로만 한다(팀에는 가져온 뒤 공유) — 2026-11-25 사용자 결정. Vault 칸도, 팀으로 보낼 때의 공유 스위치도 없다.
describe("OpenSSH import dialog — 개인으로만", () => {
  function previewHost(key: string, identityFilePath: string | null): OpenSshHostPreview {
    return {
      key,
      alias: key,
      hostname: `${key}.example.test`,
      port: 22,
      username: "deploy",
      authType: identityFilePath ? "privateKey" : "password",
      identityFilePath,
      sourceFilePath: "/conf/config",
      sourceLine: 1,
    };
  }

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("has no Vault field or sharing switch, and imports into your own vault with the group it was given", async () => {
    const api = installMockApi();
    api.openssh.probeDefault.mockResolvedValue({
      ...emptyProbeResult,
      snapshotId: "snapshot-v",
      hosts: [previewHost("web-1", "/keys/id_deploy"), previewHost("db", null)],
    });
    const onClose = vi.fn();
    render(<OpenSshImportDialog open currentGroupPath="Servers" onClose={onClose} onImported={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: "보이는 항목 모두 선택" }));

    expect(screen.queryByRole("button", { name: "Vault" })).toBeNull();
    expect(screen.queryByRole("switch")).toBeNull();
    expect(screen.getByText("대상 그룹").parentElement!).toHaveTextContent("Servers");
    fireEvent.click(screen.getByRole("button", { name: "가져오기" }));

    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(api.openssh.importSelection).toHaveBeenCalledWith({
      snapshotId: "snapshot-v",
      selectedHostKeys: ["web-1", "db"],
      groupPath: "Servers",
    });
  });
});
