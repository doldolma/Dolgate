import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { McpTabs } from "./McpTabs";
const answer = vi.hoisted(() => vi.fn());
const jobs = vi.hoisted(() => vi.fn());
vi.mock("../services/desktop/external-mcp", () => ({
  answerMcpPrompt: answer,
  subscribeMcp: () => undefined,
  mcpJobApi: () => jobs,
}));
it("groups commands in one read-only tab, keeps transfers separate and cancels only the selected operation", async () => {
  const row = {
    host: "h",
    label: "prod",
    name: "run_command",
    program: "team/codex",
    start: Date.now(),
    state: "running",
  };
  jobs.mockResolvedValue([
    { ...row, id: "1", command: "first", done: true, output: "stdout" },
    { ...row, id: "2", command: "second" },
    { ...row, id: "3", name: "upload_file" },
  ]);
  render(<McpTabs />);
  fireEvent.click(await screen.findByText(/MCP · prod/));
  expect(await screen.findByText("$ first")).toBeTruthy();
  expect(screen.getByText("$ second")).toBeTruthy();
  expect(screen.queryByText(/upload_file/)).toBeNull();
  fireEvent.click(screen.getByText(/^(Stop|중지)$/));
  await waitFor(() =>
    expect(jobs).toHaveBeenCalledWith({ type: "stop", id: "2" }),
  );
});

it("sends an interactive reply only to the local SSH challenge", async () => {
  jobs.mockResolvedValue([
    {
      id: "file",
      host: "one",
      label: "server",
      name: "list_files",
      state: "waiting_auth",
      start: Date.now(),
      prompt: { endpointId: "ep", challengeId: "otp", labels: ["Code"] },
    },
  ]);
  render(<McpTabs files />);
  const input = await screen.findByLabelText("Code");
  fireEvent.change(input, { target: { value: "123456" } });
  fireEvent.click(screen.getByText(/인증 응답 보내기|Submit authentication/));
  expect(answer).toHaveBeenCalledWith(
    expect.objectContaining({
      endpointId: "ep",
      challengeId: "otp",
      responses: ["123456"],
    }),
  );
  expect((input as HTMLInputElement).value).toBe("");
});
