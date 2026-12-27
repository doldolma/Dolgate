// 접속할 때 묻는 창(비밀번호·사용자 이름·AWS SFTP 설정)은 마우스 없이 Enter 로도 보낸다.

import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { t } from "../i18n";
import { AwsSftpConfigRetryDialog } from "./AwsSftpConfigRetryDialog";
import { CredentialRetryDialog } from "./CredentialRetryDialog";
import { MissingUsernameDialog } from "./MissingUsernameDialog";

vi.mock("../controllers/useHostFormController", () => ({ useHostFormController: () => ({}) }));
vi.mock("../services/desktop/settings", () => ({ loadSavedCredential: vi.fn() }));

const type = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
/** 브라우저는 Enter 를 누르면 그 필드가 든 폼의 보내기 버튼을 누른다. jsdom 은 하지 않아 대신 한다. */
const enter = (label: string) =>
  (screen.getByLabelText(label) as HTMLInputElement).form!.querySelector<HTMLButtonElement>("button[type=submit]")!.click();

it("sends the password once, and not again while it is being checked", async () => {
  const onSubmit = vi.fn(() => new Promise<void>(() => {}));
  render(
    <CredentialRetryDialog
      request={{
        hostId: "h", hostLabel: "Box", source: "ssh", authType: "password", message: "", initialUsername: "ubuntu", hasStoredSecret: false,
      }}
      onClose={vi.fn()}
      onSubmit={onSubmit}
    />,
  );
  enter("Password");
  expect(await screen.findByText(t("credentialRetry.passwordRequired"))).toBeInTheDocument();
  expect(onSubmit).not.toHaveBeenCalled();

  type("Password", "typed");
  enter("Password");
  await vi.waitFor(() => expect(screen.getByRole("button", { name: t("credentialRetry.retry") })).toBeDisabled());
  enter("Password");
  expect(onSubmit.mock.calls).toEqual([[expect.objectContaining({ username: "ubuntu", password: "typed" })]]);
});

it("sends the username", async () => {
  const onSubmit = vi.fn().mockResolvedValue(undefined);
  render(<MissingUsernameDialog request={{ hostLabel: "Box", source: "ssh" }} onClose={vi.fn()} onSubmit={onSubmit} />);
  type("SSH Username", "ubuntu");
  enter("SSH Username");
  await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledWith({ username: "ubuntu" }));
});

it("sends the AWS SFTP settings, and says so itself when the port is wrong", async () => {
  const onSubmit = vi.fn().mockResolvedValue(undefined);
  render(
    <AwsSftpConfigRetryDialog
      request={{ hostLabel: "Box", message: "", suggestedUsername: "ubuntu", suggestedPort: 22 }}
      onClose={vi.fn()}
      onSubmit={onSubmit}
    />,
  );
  fireEvent.click(screen.getByText(t("awsSftpRetry.advanced")));
  type("SSH Port", "70000");
  enter("SSH Port");
  expect(await screen.findByText(t("awsSftpRetry.portRequired"))).toBeInTheDocument();
  expect(onSubmit).not.toHaveBeenCalled();

  type("SSH Port", "2222");
  enter("SSH Port");
  await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledWith({ username: "ubuntu", port: 2222 }));
});
