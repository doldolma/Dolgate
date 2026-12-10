import { describe, expect, it } from "vitest";
import { activityFollowHasGap, isTeamReplaySettled, prependNewerActivity } from "@shared";

const seqs = (items: Array<{ seq: number }>) => items.map((item) => item.seq);

describe("team activity follow rules", () => {
  it("puts lines taken after the newest in front, newest first, without one it already has, and keeps a page", () => {
    const held = [{ seq: 5 }, { seq: 4 }, { seq: 3 }];
    expect(seqs(prependNewerActivity(held, [{ seq: 5 }, { seq: 6 }, { seq: 7 }], 4))).toEqual([7, 6, 5, 4]);
    expect(seqs(prependNewerActivity(held, [], 10))).toEqual([5, 4, 3]);
  });

  it("takes a full page after the newest as a gap", () => {
    expect(activityFollowHasGap(100, 100)).toBe(true);
    expect(activityFollowHasGap(99, 100)).toBe(false);
  });

  it("takes a recording that ended or is gone as settled, and a live or missing one as not", () => {
    expect(isTeamReplaySettled({ state: "ended" })).toBe(true);
    expect(isTeamReplaySettled({ state: "deleted" })).toBe(true);
    expect(isTeamReplaySettled({ state: "live" })).toBe(false);
    expect(isTeamReplaySettled(undefined)).toBe(false);
  });
});
