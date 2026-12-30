/*
 * 기기 여럿이 아무 순서로나 고치고, 지우고, 끊기고, 껐다 켠다. 끝에 모두 이으면 —
 *
 * - 모든 기기와 서버의 내용이 같다.
 * - 올리지 못한 것이 남지 않는다.
 * - 한 기기만 고친 칸은 그 기기가 마지막에 적은 값이다. 아무도 잃지 않는다.
 * - 이 앱이 모르는 칸은 그대로다.
 */
import { serverContent, TestDevice } from "./device.test-support";
import { FakeSyncServer, type FakeServerOptions } from "./fake-server.test-support";
import { sameJson, type JsonObject } from "./json-merge";

const KINDS = ["hosts", "snippets", "secrets", "mcpHostRules", "changes"];
const FIELDS: Record<string, string[]> = {
  hosts: ["label", "port", "username", "notes", "tags", "env", "groupName"],
  snippets: ["label", "command", "keyword"],
  secrets: ["label", "password"],
  mcpHostRules: ["access"],
};
const MINUTE = 60_000;

/** 씨앗에서 나오는 무작위 — 같은 씨앗이면 늘 같다. */
function randomOf(seed: number) {
  let state = seed * 2654435761;
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
  const below = (limit: number) => Math.floor(next() * limit);
  return { below, chance: (probability: number) => next() < probability, pick: <T>(items: readonly T[]) => items[below(items.length)] };
}

export interface SimulationOptions {
  server?: FakeServerOptions;
  steps?: number;
  /** 여러 기기가 한꺼번에 맞춘다. 나중 것만 남기는 옛 서버에서는 한 대씩만 본다 — 동시에 올리면 하나가 덮인다. */
  together?: boolean;
}

export async function simulate(seed: number, { server: serverOptions = {}, steps = 40, together = true }: SimulationOptions = {}): Promise<void> {
  const random = randomOf(seed);
  const server = new FakeSyncServer({ holdMs: 1, ...serverOptions });
  server.addUser("나");
  let clock = Date.UTC(2026, 0, 1);
  let values = 0;
  const trace: string[] = [];
  const devices = Array.from({ length: 2 + random.below(3) }, (_unused, index) => {
    const skew = random.chance(0.3) ? (random.below(181) - 90) * MINUTE : 0;
    return new TestDevice(server, { name: `기기${index}`, now: () => clock + skew });
  });
  const forms = new Map<string, JsonObject>();
  /** 칸마다 고친 기기와 마지막 값. */
  const written = new Map<string, { by: Set<TestDevice>; value: unknown }>();
  const everDeleted = new Set<string>();
  const known: Array<[kind: string, id: string]> = [];

  const valueOf = (field: string, before: unknown): unknown => {
    values += 1;
    if (random.chance(0.15)) return null;
    if (field === "notes") return { text: `글${values}`, 모름: "안쪽" };
    if (field === "tags") return [`태그${values}`];
    if (field === "env") return [...((before as unknown[] | null) ?? []).slice(random.below(2)), { key: `K${values}`, value: "v" }];
    return field === "port" ? values : `값${values}`;
  };
  const write = (device: TestDevice, kind: string, id: string, field: string, value: unknown) => {
    const key = `${kind}/${id}/${field}`;
    const entry = written.get(key) ?? { by: new Set(), value: null };
    entry.by.add(device);
    written.set(key, { by: entry.by, value });
  };
  const edit = (device: TestDevice) => {
    const [kind, id] = random.pick(known);
    const name = devices.indexOf(device);
    const formKey = `${name}/${kind}/${id}`;
    const current = device.vault.get(kind, id);
    if (!current) return;
    if (random.chance(0.1)) {
      forms.set(formKey, current); // 폼을 열어 둔다.
      return;
    }
    const opened = forms.get(formKey) ?? current;
    forms.delete(formKey);
    const next = { ...opened };
    for (let count = 1 + random.below(2); count > 0; count -= 1) {
      const field = random.pick(FIELDS[kind]);
      next[field] = valueOf(field, opened[field]);
    }
    device.vault.merge(kind, id, opened, next);
    const saved = device.vault.get(kind, id)!;
    for (const field of FIELDS[kind]) {
      if (!sameJson(saved[field], current[field])) write(device, kind, id, field, saved[field]);
    }
    trace.push(`${name} 고침 ${kind}/${id} ${JSON.stringify(next)}`);
  };
  const create = (device: TestDevice) => {
    const kind = random.pick(Object.keys(FIELDS));
    const id = kind === "mcpHostRules" ? `host:${random.below(3)}` : `${kind}-${known.length}`;
    if (device.vault.get(kind, id)) return;
    const record: JsonObject = { id, 모름: { 원래: id }, createdAt: new Date(clock).toISOString() };
    if (kind === "secrets") record.secretRef = id;
    for (const field of FIELDS[kind]) {
      record[field] = random.chance(0.5) ? valueOf(field, null) : null;
      write(device, kind, id, field, record[field]);
    }
    device.vault.put(kind, id, record);
    known.push([kind, id]);
    trace.push(`${devices.indexOf(device)} 만듦 ${kind}/${id} ${JSON.stringify(record)}`);
  };
  const flaky = (device: TestDevice) => {
    let cuts = random.below(3);
    device.intercept = async (request, send) => {
      const cut = cuts > 0 && !request.path.startsWith("/sync/watch") ? random.below(4) : 3;
      if (cut < 2) cuts -= 1;
      if (cut === 0) throw new Error("보내기 전에 끊김");
      const answer = await send();
      if (cut === 1) throw new Error("답이 끊김");
      return answer;
    };
  };
  const sync = async (group: readonly TestDevice[]) => {
    trace.push(`맞춤 ${group.map((device) => devices.indexOf(device)).join(",")}`);
    if (together) {
      await Promise.all(group.map((device) => device.syncOnce()));
      return;
    }
    for (const device of group) await device.syncOnce();
  };

  for (let step = 0; step < steps; step += 1) {
    clock += random.below(10) * MINUTE + random.below(3);
    const device = random.pick(devices);
    const dice = random.below(100);
    if (known.length === 0 || dice < 15) create(device);
    else if (dice < 60) edit(device);
    else if (dice < 65) {
      const [kind, id] = random.pick(known);
      if (device.vault.get(kind, id)) {
        device.vault.put(kind, id, null);
        everDeleted.add(`${kind}/${id}`);
        trace.push(`${devices.indexOf(device)} 지움 ${kind}/${id}`);
      }
    } else if (dice < 70) {
      device.restart();
      trace.push(`${devices.indexOf(device)} 껐다 켬`);
    } else {
      const group = devices.filter(() => random.chance(0.5));
      group.forEach((each) => (random.chance(0.3) ? flaky(each) : (each.intercept = null)));
      await sync(group);
    }
  }
  devices.forEach((device) => (device.intercept = null));
  for (let round = 0; round < 3; round += 1) {
    clock += MINUTE;
    for (const device of devices) await device.syncOnce();
  }

  const fail = (what: string, ...seen: unknown[]): never => {
    throw new Error(`씨앗 ${seed}: ${what}\n${seen.map((value) => JSON.stringify(value)).join("\n")}\n--\n${trace.join("\n")}`);
  };
  const want = serverContent(server, "나", KINDS);
  devices.forEach((device, index) => {
    const pending = device.vault.pending();
    if (pending.length > 0) fail(`기기${index}에 못 올린 것이 남았다`, pending);
    const content = device.content(KINDS);
    if (!sameJson(content, want)) fail(`기기${index}의 내용이 서버와 다르다`, content, want);
  });
  for (const [kind, id] of known) {
    const record = (want[kind] as Record<string, JsonObject>)[id];
    if (!record) {
      if (!everDeleted.has(`${kind}/${id}`)) fail(`${kind}/${id} 가 사라졌다`);
      continue;
    }
    if (!sameJson(record.모름, { 원래: id })) fail(`${kind}/${id} 의 모르는 칸이 바뀌었다`, record);
    if (kind === "mcpHostRules" || everDeleted.has(`${kind}/${id}`)) continue;
    for (const field of FIELDS[kind]) {
      const { by, value } = written.get(`${kind}/${id}/${field}`)!;
      if (by.size === 1 && !sameJson(record[field], value)) fail(`${kind}/${id} 의 ${field} 을 잃었다`, value, record[field]);
    }
  }
}
