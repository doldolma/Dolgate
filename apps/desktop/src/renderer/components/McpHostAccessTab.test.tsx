import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { GroupRecord, HostRecord, McpHostRuleRecord } from "@shared";
import type { McpSummary } from "../../common/external-mcp";
import { McpHostAccessTab, type McpHostVault } from "./McpHostAccessTab";

const api = vi.hoisted(() => ({
  rules: [] as unknown[],
  summary: null as unknown,
  set: vi.fn(),
  answer: vi.fn(),
  listeners: new Set<() => void>(),
}));
vi.mock("../services/desktop/external-mcp", () => ({
  readMcpHostRules: async () => api.rules,
  setMcpHostRule: api.set,
  answerMcpConfirm: api.answer,
  readMcpSummary: async () => api.summary,
  subscribeMcp: (fn: () => void) => {
    api.listeners.add(fn);
    return () => api.listeners.delete(fn);
  },
}));

const at = "2026-12-01T00:00:00.000Z";
const host = (id: string, groupName: string | null) =>
  ({ id, kind: "ssh", label: id, groupName, tags: [], createdAt: at, updatedAt: at }) as unknown as HostRecord;
const group = (id: string, path: string) =>
  ({ id, name: path, path, parentPath: null, createdAt: at, updatedAt: at }) as GroupRecord;
const rule = (target: "host" | "group", targetId: string, access: string) =>
  ({ id: `${target}:${targetId}`, target, targetId, access, updatedAt: at }) as McpHostRuleRecord;

const personal: McpHostVault = {
  id: "personal",
  name: "개인",
  groups: [group("g-prod", "prod"), group("g-dev", "dev")],
  hosts: [host("prod-web", "prod"), host("prod-db", "prod"), host("dev-box", "dev"), host("loose", null)],
};

function summary(overrides: Partial<McpSummary> = {}): McpSummary {
  return {
    enabled: true,
    running: 0,
    waiting: [],
    pending: [],
    agents: 0,
    connections: [],
    commands: {},
    ...overrides,
  };
}

// 그 이름의 줄(트리의 한 줄).
const row = (name: string) => screen.getByRole("radiogroup", { name }).parentElement!;
const pill = (name: string, level: string) =>
  within(screen.getByRole("radiogroup", { name })).getByRole("radio", { name: level });

beforeEach(() => {
  api.rules = [rule("group", "g-prod", "block"), rule("host", "prod-db", "ask")];
  api.summary = summary();
  api.set.mockReset().mockImplementation(async () => api.rules);
  api.answer.mockReset();
  api.listeners.clear();
});

describe("호스트 권한 탭", () => {
  it("직접 정한 값은 떠 있는 칸, 위 그룹을 따르는 값은 점선 칸으로 보이고, 줄마다 되돌리는 길을 준다", async () => {
    render(<McpHostAccessTab vaults={[personal]} />);
    await waitFor(() => expect(pill("prod", "막음")).toHaveAttribute("data-set", "true"));
    expect(pill("prod", "막음")).toHaveAttribute("aria-checked", "true");
    // 막은 그룹 안의 호스트는 물려받는다(점선).
    expect(pill("prod-web", "막음")).toHaveAttribute("aria-checked", "true");
    expect(pill("prod-web", "막음")).not.toHaveAttribute("data-set");
    expect(within(row("prod-web")).getByText("위 그룹 따름")).toBeInTheDocument();
    // 호스트에 따로 정한 것이 먼저다.
    expect(pill("prod-db", "매번 확인")).toHaveAttribute("data-set", "true");
    expect(within(row("prod-db")).getByRole("button", { name: "↺ 따르기" })).toBeInTheDocument();
    expect(within(row("prod")).getByRole("button", { name: "↺ 기본값으로" })).toBeInTheDocument();
    // 아무도 정하지 않은 것은 허용(맨 위는 기본값).
    expect(pill("dev", "허용")).toHaveAttribute("aria-checked", "true");
    expect(within(row("dev")).getByText("기본값")).toBeInTheDocument();
    expect(pill("loose", "허용")).toHaveAttribute("aria-checked", "true");
  });

  it("누르면 바로 정하고, 되돌리면 지운다 — 그룹은 볼트와 경로, 호스트는 id 로", async () => {
    render(<McpHostAccessTab vaults={[personal]} />);
    await waitFor(() => expect(pill("prod", "막음")).toHaveAttribute("data-set", "true"));
    fireEvent.click(pill("dev", "매번 확인"));
    expect(api.set).toHaveBeenCalledWith({ target: "group", vaultId: "personal", path: "dev", access: "ask" });
    fireEvent.click(pill("dev-box", "막음"));
    expect(api.set).toHaveBeenCalledWith({ target: "host", hostId: "dev-box", access: "block" });
    fireEvent.click(within(row("prod-db")).getByRole("button", { name: "↺ 따르기" }));
    expect(api.set).toHaveBeenCalledWith({ target: "host", hostId: "prod-db", access: null });
    // 정한 뒤의 목록을 그대로 그린다.
    api.set.mockResolvedValueOnce([rule("host", "loose", "block")]);
    await act(async () => {
      fireEvent.click(pill("loose", "막음"));
    });
    expect(pill("loose", "막음")).toHaveAttribute("data-set", "true");
    expect(pill("prod", "허용")).toHaveAttribute("aria-checked", "true");
  });

  it("찾기·접기로 줄을 거른다", async () => {
    render(<McpHostAccessTab vaults={[personal]} />);
    await waitFor(() => expect(pill("prod", "막음")).toHaveAttribute("data-set", "true"));
    const names = () => screen.getAllByRole("radiogroup").map((el) => el.getAttribute("aria-label"));
    fireEvent.change(screen.getByRole("textbox", { name: "호스트나 그룹 검색" }), { target: { value: "db" } });
    expect(names()).toEqual(["prod", "prod-db"]);
    fireEvent.change(screen.getByRole("textbox", { name: "호스트나 그룹 검색" }), { target: { value: "" } });
    expect(screen.queryByRole("button", { name: "직접 정한 것만" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "prod" }));
    // 그룹은 이름순, 그룹 없는 호스트는 끝에. 접은 prod 의 호스트는 숨는다.
    expect(names()).toEqual(["dev", "dev-box", "prod", "loose"]);
    fireEvent.click(screen.getByRole("button", { name: "모두 펼치기" }));
    expect(names()).toHaveLength(6);
    fireEvent.change(screen.getByRole("textbox", { name: "호스트나 그룹 검색" }), { target: { value: "zzz" } });
    expect(screen.getByText("맞는 호스트가 없습니다.")).toBeInTheDocument();
  });

  it("매번 확인으로 기다리는 연결을 맨 위에 띄우고 거기서 허용·거부한다", async () => {
    api.summary = summary({
      confirming: [{ id: "c1", hostId: "prod-db", host: "prod-db", program: "2DC432GLL2/codex", since: at }],
    });
    render(<McpHostAccessTab vaults={[personal]} />);
    expect(await screen.findByText("Codex가 연결하려고 합니다")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "허용" }));
    expect(api.answer).toHaveBeenCalledWith("c1", "allow");
    fireEvent.click(screen.getByRole("button", { name: "거부" }));
    expect(api.answer).toHaveBeenCalledWith("c1", "deny");
  });

  it("팀이 있으면 볼트마다 나눠 보이고, 같은 경로라도 볼트끼리 섞지 않는다", async () => {
    const team: McpHostVault = {
      id: "team-1",
      name: "운영팀",
      groups: [group("t-prod", "prod")],
      hosts: [host("team-db", "prod")],
    };
    render(<McpHostAccessTab vaults={[personal, team]} />);
    expect(await screen.findByRole("group", { name: "운영팀" })).toBeInTheDocument();
    await waitFor(() => expect(pill("prod-web", "막음")).toHaveAttribute("aria-checked", "true"));
    expect(pill("team-db", "허용")).toHaveAttribute("aria-checked", "true");
    const teamProd = within(screen.getByRole("group", { name: "운영팀" })).getByRole("radiogroup", {
      name: "prod",
    });
    fireEvent.click(within(teamProd).getByRole("radio", { name: "매번 확인" }));
    expect(api.set).toHaveBeenCalledWith({ target: "group", vaultId: "team-1", path: "prod", access: "ask" });
  });

  it("호스트가 없으면 그렇다고만 알린다", async () => {
    render(<McpHostAccessTab vaults={[{ ...personal, hosts: [], groups: [] }]} />);
    expect(await screen.findByText("호스트가 없습니다.")).toBeInTheDocument();
    expect(screen.queryByRole("textbox")).toBeNull();
  });
});
