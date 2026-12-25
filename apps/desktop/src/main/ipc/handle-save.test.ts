import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";

const { handlers } = vi.hoisted(() => ({ handlers: new Map<string, (...args: unknown[]) => unknown>() }));
vi.mock("electron", () => ({
  ipcMain: { handle: (channel: string, handler: (...args: unknown[]) => unknown) => handlers.set(channel, handler) },
}));

import { handleSave } from "./handle-save";

const ipcDir = path.dirname(fileURLToPath(import.meta.url));

/** ipcMain.handle(…) 호출 하나하나의 글(괄호가 닫히는 데까지). */
function directRegistrations(source: string): string[] {
  return [...source.matchAll(/ipcMain\.handle\(/g)].map((match) => {
    let open = 0;
    let end = match.index + match[0].length - 1;
    do {
      open += source[end] === "(" ? 1 : source[end] === ")" ? -1 : 0;
      end += 1;
    } while (open > 0 && end < source.length);
    return source.slice(match.index, end);
  });
}

// 기록은 통째로 올린다. 못 받은 것이 있는 채로 저장하면 다른 기기가 고친 것을 옛 내용으로 덮는다(2026-12-24).
describe("handleSave", () => {
  it("못 받은 것을 받은 뒤에 저장하고, 결과를 돌려준다", async () => {
    let received: () => void = () => undefined;
    const save = vi.fn((_event: unknown, id: string, favorite: boolean) => ({ id, favorite }));
    handleSave({ pullFirst: () => new Promise((resolve) => (received = resolve)) }, "hosts:set-favorite", save);

    const saving = handlers.get("hosts:set-favorite")!({ sender: "window" }, "h1", true);
    await Promise.resolve();
    expect(save).not.toHaveBeenCalled();
    received();

    await expect(saving).resolves.toEqual({ id: "h1", favorite: true });
    expect(save).toHaveBeenCalledWith({ sender: "window" }, "h1", true);
  });

  // 새 창구를 만들며 빠뜨리면 그 저장만 옛 내용을 올린다.
  it("동기화를 부르는 창구는 모두 handleSave 로 등록한다", () => {
    const offenders: string[] = [];
    for (const entry of fs.readdirSync(ipcDir)) {
      if (!entry.endsWith(".ts") || entry.endsWith(".test.ts") || entry === "handle-save.ts") {
        continue;
      }
      for (const call of directRegistrations(fs.readFileSync(path.join(ipcDir, entry), "utf8"))) {
        if (/\bqueueSync\(\)/.test(call)) {
          offenders.push(`${entry}: ${/ipcChannels\.[\w.]+/.exec(call)?.[0]}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});
