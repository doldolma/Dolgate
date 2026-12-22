import path from "node:path";
import { describe, expect, it } from "vitest";
import { termiusHelperArgs } from "./termius-helper-args";

const probe =
  "/Applications/Dolgate.app/Contents/Resources/assets/termius/termius-probe.html";

describe("Termius 도우미 인자", () => {
  it("결과 파일과 앱에 든 탐색 페이지만 넘긴다", () => {
    const argv = ["--out", "/tmp/x/termius-export.json", "--probe-file", probe];
    expect(termiusHelperArgs(argv, probe)).toEqual(argv);
    expect(
      termiusHelperArgs(["--out=/tmp/x.json", `--probe-file=${probe}`], probe),
    ).toEqual(["--out=/tmp/x.json", `--probe-file=${probe}`]);
    // 같은 파일을 다른 모양의 경로로 적어도 된다.
    expect(
      termiusHelperArgs(
        [
          "--out",
          "o.json",
          "--probe-file",
          path.join(path.dirname(probe), ".", "termius-probe.html"),
        ],
        probe,
      ),
    ).toHaveLength(4);
    expect(termiusHelperArgs(["--out", "o.json"], probe)).toEqual([
      "--out",
      "o.json",
    ]);
  });

  it("다른 탐색 페이지, native-decrypt 모드, 모르는 인자는 거절한다", () => {
    for (const argv of [
      ["--out", "o.json", "--probe-file", "/tmp/evil.html"],
      ["--out", "o.json", "--probe-file=/tmp/evil.html"],
      ["--native-decrypt", "--input", "/tmp/evil.json", "--out", "o.json"],
      ["--out", "o.json", "--input=/tmp/evil.json"],
      ["--out", "o.json", "--probe-file"],
      ["--out"],
      ["--something"],
    ])
      expect(() => termiusHelperArgs(argv, probe)).toThrow(
        /Unsupported Termius helper argument/,
      );
  });
});
