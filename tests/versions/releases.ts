/** 함께 돌려 볼, 이미 나간 버전. 출시할 때마다 한 줄 더한다. */
export interface Release {
  version: string;
  /** 그 버전의 코드에 붙여 앱처럼 돌리는 것(apps/). */
  desktop: string;
  phone: string;
  /** 이 버전의 서버도 띄워 보는가. */
  server?: boolean;
}

export const RELEASES: readonly Release[] = [
  { version: "1.9.6", desktop: "desktop-1.9", phone: "phone-1.9" },
  { version: "1.9.15", desktop: "desktop-1.9", phone: "phone-1.9", server: true },
  { version: "1.10.1", desktop: "desktop-1.10", phone: "phone-1.10", server: true },
];

/** 지금 코드와, 거기에 새 종류를 하나 더한 시험용 다음 버전. 이미 나간 것보다 커야 한다. */
export const NEW_VERSION = "1.90.0";
export const NEXT_VERSION = "1.91.0";
