/**
 * 메인이 던진 오류 앞에 일렉트론이 붙이는 말(`Error invoking remote method 'groups:create': Error: `)을 뗀다. 남는 것이 메인이 쓴
 * 문구다.
 */
export function normalizeRemoteInvokeErrorMessage(message: string): string {
  return message
    .replace(/^Error invoking remote method '[^']+':\s*/u, "")
    .replace(/^Error:\s*/u, "")
    .trim();
}
