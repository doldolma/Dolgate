import { describe, it } from "vitest";
import { simulate } from "./simulation.test-support";

/** 보는 횟수. 더 넓게 보려면 VAULT_RUNS·VAULT_SEED 를 준다. */
const RUNS = Number(process.env.VAULT_RUNS ?? 300);
const FIRST_SEED = Number(process.env.VAULT_SEED ?? 1);

describe("볼트 — 기기 여럿이 아무 순서로나 쓴다", () => {
  it.each([
    ["새 서버", {}],
    ["1.10.1 까지의 서버, 한 대씩", { server: { lastWriteWins: true }, together: false }],
    ["바뀐 것만 주기를 모르는 옛 서버, 한 대씩", { server: { old: true }, together: false }],
  ])("%s", async (_name, options) => {
    for (let seed = FIRST_SEED; seed < FIRST_SEED + RUNS; seed += 1) {
      await simulate(seed, options);
    }
  }, 600_000);
});
