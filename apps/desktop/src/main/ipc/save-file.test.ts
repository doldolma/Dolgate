import { describe, expect, it } from "vitest";
import { ensureExtension } from "./save-file";

describe("ensureExtension", () => {
  it.each([
    ["/a/hosts", "/a/hosts.ssh-config"],
    ["/a/hosts.SSH-CONFIG", "/a/hosts.SSH-CONFIG"],
    // 저장 창에서 고를 수 있는 확장자인데 my.conf.ssh-config 로 저장됐다.
    ["/a/my.conf", "/a/my.conf"],
    ["/a/my.txt", "/a/my.txt.ssh-config"],
  ])("%s → %s", (chosen, saved) => {
    expect(ensureExtension(chosen, ".ssh-config", ".conf")).toBe(saved);
  });
});
