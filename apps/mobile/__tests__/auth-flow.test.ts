import {
  getAuthCallbackStateErrorMessage,
} from "../src/lib/auth-flow";

describe("mobile auth flow helpers", () => {
  test("rejects auth callbacks when the pending state is missing", () => {
    expect(getAuthCallbackStateErrorMessage(null, "state-token")).toContain(
      "로그인 요청을 찾을 수 없습니다",
    );
  });

  test("rejects auth callbacks when the callback state is missing", () => {
    expect(getAuthCallbackStateErrorMessage("expected-state", null)).toContain(
      "누락",
    );
  });

  test("accepts auth callbacks when the state matches exactly", () => {
    expect(
      getAuthCallbackStateErrorMessage("expected-state", "expected-state"),
    ).toBeNull();
  });
});
