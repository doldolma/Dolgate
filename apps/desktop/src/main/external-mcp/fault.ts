/** 에이전트에게 돌려줄 실패. message 는 이유 코드(reason)다. */
export class Fault extends Error {
  constructor(
    reason: string,
    /** 응답에 함께 실을 값(원문 message, source, nextStep 등). state·reason 은 넣지 않는다. */
    readonly detail?: Record<string, unknown>,
    /** 실행됐는지 알 수 없다 — state 를 unknown 으로 둔다(자동 재시도 금지). */
    readonly uncertain = false,
  ) {
    super(reason);
  }
}

/** 인자가 틀렸다 — 무엇이 왜 틀렸는지 함께 알린다. 작업을 만들기 전이라 요청 번호는 쓰지 않은 것이다. */
export const badArgument = (message: string, field?: string) =>
  new Fault("invalid_arguments", {
    ...(field ? { field } : {}),
    message,
    nextStep: "Nothing was done. Correct the arguments and call again.",
  });
