const pane = (id: string) => ({ id, kind: "leaf", target: { kind: "local", label: id } });

/** 종류마다 꼭 있어야 하는 칸. 시험이 준 칸을 여기에 얹어 만든다. */
const SAMPLES: Record<string, (id: string) => object> = {
  hosts: (id) => ({ kind: "ssh", label: id, hostname: `${id}.example.com`, port: 22, username: "ubuntu", authType: "password", groupName: null, tags: [] }),
  groups: (id) => ({ name: id, parentPath: null }),
  snippets: (id) => ({ label: id, command: "uptime", keyword: null }),
  portForwards: (id) => ({ label: id, hostId: "h", transport: "ssh", mode: "local", bindAddress: "127.0.0.1", bindPort: 0, targetHost: "db.internal", targetPort: 5432 }),
  dnsOverrides: (id) => ({ type: "static", hostname: `${id}.internal`, address: "10.0.0.1" }),
  knownHosts: (id) => ({ host: `${id}.example.com`, port: 22, algorithm: "ssh-ed25519", publicKeyBase64: "AAAA", fingerprintSha256: "SHA256:first" }),
  workspaces: (id) => ({ name: id, groupName: null, root: { id: "split", kind: "split", axis: "horizontal", ratio: 0.5, first: pane("left"), second: pane("right") } }),
  secrets: (id) => ({ label: id, password: "first" }),
  awsProfiles: (id) => ({ name: id, kind: "static", region: "ap-northeast-2", accessKeyId: "AKIAEXAMPLE", secretAccessKey: "example" }),
  tailnets: (id) => ({ label: id, controlUrl: "https://control.example.com" }),
};

export function withSample<T = any>(kind: string, id: string, fields: object): T {
  return { ...SAMPLES[kind]?.(id), ...fields } as T;
}
