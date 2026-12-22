import { describe, expect, it } from "vitest";
import { LiveOutput } from "./live-output";
import { Fault } from "./operations";

const bytes = (text: string) => Buffer.from(text, "utf8");

describe("실행 중 출력", () => {
  it("완성된 줄까지만 내놓고, 이어 받을 위치부터 새 출력만 준다", () => {
    const live = new LiveOutput();
    live.push(0, bytes("first\nsec"));
    let read = live.read();
    expect(read).toEqual({ stdout: "first\n", stderr: "", cursor: "6.0" });
    live.push(0, bytes("ond\n"));
    live.push(1, bytes("oops\n"));
    read = live.read(read.cursor);
    expect(read).toEqual({
      stdout: "second\n",
      stderr: "oops\n",
      cursor: "13.5",
    });
    // 줄이 끝나지 않은 채 명령이 끝나면 남은 것을 다 내놓는다.
    live.push(0, bytes("tail"));
    expect(live.read(read.cursor).stdout).toBe("");
    live.finish();
    expect(live.read(read.cursor).stdout).toBe("tail");
    // 끝난 뒤에 온 조각은 버린다.
    live.push(0, bytes("late\n"));
    expect(live.text(0)).toBe("first\nsecond\ntail");
  });

  it("조각 사이에서 갈린 글자와 비밀값을 이어 붙여 읽고 가린다", () => {
    const live = new LiveOutput();
    const korean = bytes("한글\n");
    live.push(0, korean.subarray(0, 2));
    live.push(0, korean.subarray(2));
    live.push(0, bytes("DB_PASSWORD=hun"));
    expect(live.read().stdout).toBe("한글\n");
    live.push(0, bytes("ter22\nghp_" + "a".repeat(30) + "\n"));
    expect(live.read().stdout).toBe("한글\nDB_PASSWORD=***\nghp_***\n");
  });

  it("개인 키 블록은 END 줄이 올 때까지 붙잡았다가 통째로 가린다", () => {
    const live = new LiveOutput();
    live.push(
      0,
      bytes(
        "before\n-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA\n",
      ),
    );
    expect(live.read().stdout).toBe("before\n");
    live.push(0, bytes("-----END OPENSSH PRIVATE KEY-----\nafter\n"));
    expect(live.read().stdout).toBe("before\n[REDACTED PRIVATE KEY]\nafter\n");
    // 닫히지 않고 끝난 블록(출력이 잘렸다)도 보여 주지 않는다.
    const cut = new LiveOutput();
    cut.push(0, bytes("-----BEGIN RSA PRIVATE KEY-----\nMIIEow\n"));
    cut.finish();
    expect(cut.read().stdout).toBe("[REDACTED PRIVATE KEY]");
  });

  it("코어가 너무 많아 보내지 않은 양과, 에이전트가 늦어 놓친 양을 알린다", () => {
    const live = new LiveOutput();
    live.push(0, bytes("half a line"));
    live.push(0, bytes("next\n"), 4096);
    expect(live.read().stdout).toBe(
      "\n... [4096 bytes skipped: the command printed faster than Dolgate streams] ...\nnext\n",
    );
    // 1MiB 를 넘게 쌓이면 오래된 것부터 잊는다. 처음부터 읽으면 잊은 만큼 건너뛰었다고 한다.
    const busy = new LiveOutput();
    const line = "x".repeat(1023) + "\n";
    for (let i = 0; i < 1100; i++) busy.push(0, bytes(line));
    const first = busy.read();
    expect(first.skipped).toBe(1100 * 1024 - 1024 * 1024);
    expect(first.stdout.length).toBe(32 * 1024);
    expect(first.more).toBe(true);
    expect(() => busy.read("x")).toThrow(Fault);
  });

  it("터미널 출력은 줄마다 제어 문자를 걷고, 덮어쓴 진행 표시는 마지막 것만 남긴다", () => {
    const live = new LiveOutput(true);
    live.pushText("\u001b[32mok\u001b[0m\n10%\r");
    expect(live.read().stdout).toBe("ok\n");
    live.pushText("100%\n");
    expect(live.read().stdout).toBe("ok\n100%\n");
  });
});
