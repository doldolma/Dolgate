import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { it } from "node:test";
import { readFileSync } from "node:fs";
import { RELEASES } from "./releases.ts";

it("the latest release is in the list", () => {
  const { version } = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
  const [latest] = execFileSync("git", ["tag", "--list", "v*", "--sort=-v:refname"], { encoding: "utf8", cwd: import.meta.dirname }).split("\n");
  const known = [...RELEASES.map((release) => release.version), version];
  assert.ok(known.includes(latest.slice(1)), `${latest} was released; add it to tests/versions/releases.ts`);
});
