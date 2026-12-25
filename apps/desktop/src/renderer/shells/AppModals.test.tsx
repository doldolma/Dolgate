import { fireEvent, render, screen } from "@testing-library/react";
import type { ComponentProps } from "react";
import { describe, expect, it, vi } from "vitest";
import type { HostRecord } from "@shared";
import { AppModals } from "./AppModals";

vi.mock("../components/PortForwardEditorHost", () => ({
  PortForwardEditorHost: () => null,
}));
vi.mock("../components/teams/JoinTeamDialogHost", () => ({
  JoinTeamDialogHost: () => null,
}));

type Props = ComponentProps<typeof AppModals>;

const host = {
  id: "host-1",
  kind: "ssh",
  label: "Prod",
  hostname: "prod.example.com",
  port: 22,
  username: "ubuntu",
  authType: "password",
  secretRef: null,
} as unknown as HostRecord;

const credential = {
  requestId: "request-1",
  sessionId: "pending-1",
  hostId: "host-1",
  source: "ssh",
  authType: "password",
  message: "Prod 비밀번호를 넣어 주세요.",
  initialUsername: "ubuntu",
};

function modals(pending: Record<string, unknown>, hosts: HostRecord[] = [host]) {
  const noop = () => undefined;
  return (
    <AppModals
      hosts={hosts}
      modalViewModel={
        {
          unownedHostKeyPrompt: null,
          pendingCredentialRetry: null,
          pendingAwsSftpConfigRetry: null,
          pendingMissingUsernamePrompt: null,
          pendingMissingUsernameTeamHost: false,
          pendingStartupCommandPrompt: null,
          ...pending,
        } as unknown as Props["modalViewModel"]
      }
      settingsViewModel={{} as Props["settingsViewModel"]}
      secretEditRequest={null}
      onCloseSecretEditor={noop}
      onSubmitSecretEditor={async () => undefined}
      isUpdateInstallConfirmOpen={false}
      onCloseUpdateInstallConfirm={noop}
      onConfirmInstallUpdate={async () => undefined}
      onRequestLogin={noop}
    />
  );
}

// 이 창들은 새 요청을 받으면 칸을 비운다. 그릴 때마다 요청을 새로 만들어 넘겨서, 로그가 한 줄 늘거나 동기화가 한 번 돌 때마다 치던
// 비밀번호가 지워졌다.
describe("typing into a request dialog while the app goes on", () => {
  it.each([
    ["the password", { pendingCredentialRetry: credential }, "Password", "half-typ"],
    [
      "the missing username",
      { pendingMissingUsernamePrompt: { hostId: "host-1", source: "ssh" } },
      "SSH Username",
      "ubun",
    ],
    [
      "the AWS SFTP username",
      {
        pendingAwsSftpConfigRetry: {
          hostId: "host-1",
          paneId: "left",
          message: "로그인하지 못했습니다.",
          suggestedUsername: "ubuntu",
          suggestedPort: 22,
        },
      },
      "SSH Username",
      "ec2-us",
    ],
  ])("keeps %s", (_what, pending, label, typed) => {
    const { rerender } = render(modals(pending));
    const field = screen.getByLabelText<HTMLInputElement>(label);
    fireEvent.change(field, { target: { value: typed } });

    // 로그가 한 줄 늘었다 — 같은 값으로 다시 그린다.
    rerender(modals(pending));
    expect(field.value).toBe(typed);
    // 동기화로 호스트 목록을 새로 받았다.
    rerender(modals(pending, [{ ...host }, { ...host, id: "host-2" }]));
    expect(field.value).toBe(typed);
    expect(screen.getByLabelText(label)).toBe(field);
  });

  it("keeps the password when the request moves to the session's final id", () => {
    const { rerender } = render(modals({ pendingCredentialRetry: credential }));
    const field = screen.getByLabelText<HTMLInputElement>("Password");
    fireEvent.change(field, { target: { value: "half-typ" } });
    rerender(
      modals({
        pendingCredentialRetry: { ...credential, sessionId: "session-1" },
      }),
    );
    expect(field.value).toBe("half-typ");
  });

  it("starts over when another request comes up", () => {
    const { rerender } = render(modals({ pendingCredentialRetry: credential }));
    const field = screen.getByLabelText<HTMLInputElement>("Password");
    fireEvent.change(field, { target: { value: "wrong" } });
    rerender(
      modals({
        pendingCredentialRetry: { ...credential, requestId: "request-2" },
      }),
    );
    expect(field.value).toBe("");
  });
});
