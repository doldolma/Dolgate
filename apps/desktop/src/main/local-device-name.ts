import { hostname } from "node:os";

/** 이 컴퓨터의 이름(호스트명, macOS 의 ".local" 은 뗀다). 로컬 터미널 기록과 개인 기록의 기기 이름에 쓴다. */
export function localDeviceName(): string {
  return hostname().replace(/\.local$/i, "").trim() || "Unknown";
}
