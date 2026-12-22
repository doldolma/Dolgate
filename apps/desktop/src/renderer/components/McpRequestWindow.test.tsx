import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import type { McpRequestItem } from "../../common/external-mcp";
import { McpRequestWindow } from "./McpRequestWindow";

const m = vi.hoisted(() => ({
  current: null as McpRequestItem | null,
  answer: vi.fn(),
  fit: vi.fn(),
  changed: undefined as undefined | (() => void),
}));
vi.mock("../services/desktop/external-mcp", () => ({
  readMcpRequest: async () => m.current,
  answerMcpRequest: m.answer,
  fitMcpRequestWindow: m.fit,
  subscribeMcpRequest: (fn: () => void) => {
    m.changed = fn;
    return () => undefined;
  },
}));
vi.mock("../services/desktop/settings", () => ({
  getDesktopSettings: async () => ({ theme: "dark" }),
}));

beforeEach(() => {
  m.current = null;
  m.answer.mockReset();
  m.fit.mockReset();
});

it("shows the same facts as the MCP screen before allowing a program and answers with the choice", async () => {
  m.current = {
    kind: "approval",
    id: "a1",
    key: "linux:/usr/bin/python3.12",
    path: "/usr/bin/python3.12",
    writable: true,
  };
  render(<McpRequestWindow />);
  expect(
    await screen.findByRole("heading", { name: "외부 에이전트 접근 요청" }),
  ).toBeInTheDocument();
  expect(screen.getByText("/usr/bin/python3.12")).toBeInTheDocument();
  expect(screen.getByText(/범용 실행기/)).toBeInTheDocument();
  expect(screen.getByText(/다른 사용자도 이 실행 파일/)).toBeInTheDocument();
  await waitFor(() =>
    expect(document.documentElement.dataset.theme).toBe("dark"),
  );
  // 다른 곳에서 치던 Enter 로 허용되지 않게 '허용' 에는 처음부터 초점을 두지 않는다.
  expect(screen.getByRole("button", { name: "허용" })).not.toHaveFocus();
  fireEvent.click(screen.getByRole("button", { name: "허용" }));
  expect(m.answer).toHaveBeenCalledWith("a1", {
    kind: "approval",
    decision: "allow",
  });
  fireEvent.click(screen.getByRole("button", { name: "차단" }));
  expect(m.answer).toHaveBeenLastCalledWith("a1", {
    kind: "approval",
    decision: "block",
  });
  fireEvent.click(screen.getByRole("button", { name: "나중에" }));
  expect(m.answer).toHaveBeenLastCalledWith("a1", {
    kind: "approval",
    decision: "later",
  });
});

it.each([
  ["linux:/home/u/bin/agent", true],
  ["unsigned:/opt/homebrew/Cellar/node/*/bin/node", true],
  ["ABCDE12345/com.example.agent", false],
])(
  "says a program without a signature is told apart by its location (%s: %s)",
  async (key, shown) => {
    m.current = { kind: "approval", id: "a2", key, path: "/x/agent" };
    render(<McpRequestWindow />);
    await screen.findByRole("heading", { name: "외부 에이전트 접근 요청" });
    expect(screen.queryByText(/실행 파일 위치로 구분합니다/) !== null).toBe(
      shown,
    );
  },
);

it("asks for the sudo password with the command it will run and sends only what was typed", async () => {
  m.current = {
    kind: "sudo",
    id: "s1",
    host: "nas",
    program: "Q6L2SF6YDW/claude",
    command: "systemctl restart nginx",
    message: "sudo: a password is required",
    retry: false,
  };
  render(<McpRequestWindow />);
  expect(
    await screen.findByRole("heading", { name: "sudo 비밀번호를 입력하세요" }),
  ).toBeInTheDocument();
  expect(screen.getByText("systemctl restart nginx")).toBeInTheDocument();
  expect(screen.getByText("sudo: a password is required")).toBeInTheDocument();
  const submit = screen.getByRole("button", { name: "확인" });
  expect(submit).toBeDisabled();
  fireEvent.change(screen.getByLabelText("sudo 비밀번호"), {
    target: { value: "pw" },
  });
  fireEvent.click(submit);
  expect(m.answer).toHaveBeenCalledWith("s1", { kind: "sudo", password: "pw" });

  // 틀렸다고 다시 물으면 그렇게 알리고 입력칸은 비어 있다.
  m.current = { ...m.current, id: "s2", retry: true };
  await act(async () => m.changed?.());
  expect(
    await screen.findByText("비밀번호가 맞지 않습니다. 다시 입력하세요."),
  ).toBeInTheDocument();
  expect(
    (screen.getByLabelText("sudo 비밀번호") as HTMLInputElement).value,
  ).toBe("");
  fireEvent.click(screen.getByRole("button", { name: "취소" }));
  expect(m.answer).toHaveBeenLastCalledWith("s2", null);
});

it("asks whether an agent may connect to an ask-each-time host and answers allow or deny", async () => {
  m.current = { kind: "connect", id: "c1", host: "prod-db", program: "2DC432GLL2/codex" };
  render(<McpRequestWindow />);
  expect(
    await screen.findByRole("heading", { name: "prod-db에 연결할까요?" }),
  ).toBeInTheDocument();
  expect(screen.getByText("Codex가 prod-db에 연결하려고 합니다.")).toBeInTheDocument();
  expect(screen.getByText(/연결이 끊길 때까지/)).toBeInTheDocument();
  // 다른 곳에서 치던 Enter 로 허용되지 않게 '허용' 에는 처음부터 초점을 두지 않는다.
  expect(screen.getByRole("button", { name: "허용" })).not.toHaveFocus();
  fireEvent.click(screen.getByRole("button", { name: "거부" }));
  expect(m.answer).toHaveBeenCalledWith("c1", { kind: "connect", decision: "deny" });
  fireEvent.click(screen.getByRole("button", { name: "허용" }));
  expect(m.answer).toHaveBeenCalledWith("c1", { kind: "connect", decision: "allow" });
  // Escape 는 답하지 않고 닫는다(MCP 화면에서 답할 수 있게 남는다).
  fireEvent.keyDown(screen.getByRole("button", { name: "허용" }), { key: "Escape" });
  expect(m.answer).toHaveBeenLastCalledWith("c1", null);
});
