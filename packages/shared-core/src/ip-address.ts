/** IPv4·IPv6 주소인가. Node 의 net.isIP 와 같은 답을 준다 — 폰에는 그 모듈이 없다. */
export function isIpAddress(text: string): boolean {
  return isIpv4(text) || isIpv6(text);
}

function isIpv4(text: string): boolean {
  const parts = text.split(".");
  return parts.length === 4 && parts.every((part) => /^(0|[1-9]\d{0,2})$/.test(part) && Number(part) <= 255);
}

function isIpv6(text: string): boolean {
  const [address, zone, ...rest] = text.split("%");
  if (rest.length > 0 || (zone !== undefined && !/^[0-9a-zA-Z.:_~-]+$/.test(zone))) {
    return false;
  }
  const halves = address.split("::");
  if (halves.length > 2) {
    return false;
  }
  const groupsOf = (half: string) => (half === "" ? [] : half.split(":"));
  const groups = halves.flatMap(groupsOf);
  // 끝의 두 묶음은 IPv4 로 적을 수 있다.
  const last = groupsOf(halves[halves.length - 1]).pop() ?? "";
  const embedded = last.includes(".");
  const count = groups.length + (embedded ? 1 : 0);
  const hex = embedded ? groups.slice(0, -1) : groups;
  // 줄임표(::)는 0 하나 이상을 대신한다.
  const fits = halves.length === 2 ? count <= 7 : count === 8;
  return fits && hex.every((group) => /^[0-9a-fA-F]{1,4}$/.test(group)) && (!embedded || isIpv4(last));
}
