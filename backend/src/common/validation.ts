// 리플렉션 없이 하는 엄격한 요청 검증: 정의되지 않은 키는 거부한다.
import { invalid } from "./http.js";

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const JOB_STATES = ["QUEUED", "RUNNING", "RETRY_WAIT", "SUCCEEDED", "FAILED"] as const;
export const DECISIONS = ["NORMAL", "REVIEW"] as const;
export type JobStateName = (typeof JOB_STATES)[number];

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export function onlyKeys(v: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (!isObj(v)) throw invalid();
  const extra = Object.keys(v).filter((k) => !allowed.includes(k));
  if (extra.length) throw invalid(`허용되지 않은 필드: ${extra.join(", ")}`);
  return v;
}

export function parseUuidParam(v: string): string {
  if (!UUID_RE.test(v)) throw invalid("id 형식이 올바르지 않습니다.");
  return v.toLowerCase();
}

export function parseLogin(body: unknown): { email: string; password: string } {
  const b = onlyKeys(body, ["email", "password"]);
  if (typeof b.email !== "string" || typeof b.password !== "string") throw invalid();
  if (b.email.length < 3 || b.email.length > 254 || b.password.length < 1 || b.password.length > 256) throw invalid();
  return { email: b.email.trim().toLowerCase(), password: b.password };
}

export function parseRetry(body: unknown): { expectedCycle: number } {
  const b = onlyKeys(body, ["expectedCycle"]);
  const c = b.expectedCycle;
  if (typeof c !== "number" || !Number.isInteger(c) || c < 1 || c > 1_000_000) throw invalid("expectedCycle은 1 이상의 정수입니다.");
  return { expectedCycle: c };
}

const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
function parseInstant(name: string, v: unknown): Date {
  if (typeof v !== "string" || !ISO_UTC.test(v)) throw invalid(`${name}는 ISO 8601 UTC 시각이어야 합니다.`);
  const t = Date.parse(v);
  if (!Number.isFinite(t) || new Date(t).toISOString().slice(0, 19) !== v.slice(0, 19)) throw invalid(`${name} 시각이 유효하지 않습니다.`);
  return new Date(t);
}

export interface Cursor {
  receivedAt: Date;
  id: string;
}

export const encodeCursor = (receivedAt: Date, id: string) =>
  Buffer.from(JSON.stringify([receivedAt.toISOString(), id]), "utf8").toString("base64url");

export function decodeCursor(raw: string): Cursor {
  try {
    if (!/^[A-Za-z0-9_-]{1,200}$/.test(raw)) throw new Error();
    const v = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
    if (!Array.isArray(v) || v.length !== 2 || typeof v[1] !== "string" || !UUID_RE.test(v[1])) throw new Error();
    return { receivedAt: parseInstant("cursor", v[0]), id: v[1].toLowerCase() };
  } catch {
    throw invalid("cursor가 올바르지 않습니다.");
  }
}

export interface ListQuery {
  deviceId?: string;
  state?: JobStateName;
  decision?: (typeof DECISIONS)[number];
  from?: Date;
  to?: Date;
  cursor?: Cursor;
  limit: number;
}

export function parseListQuery(q: unknown): ListQuery {
  const o = onlyKeys(q, ["deviceId", "state", "decision", "from", "to", "cursor", "limit"]);
  for (const [k, v] of Object.entries(o)) if (typeof v !== "string") throw invalid(`${k}는 한 번만 지정할 수 있습니다.`);
  const s = o as Record<string, string | undefined>;
  const out: ListQuery = { limit: 20 };
  if (s.deviceId !== undefined) {
    if (!/^[a-z0-9-]{1,40}$/.test(s.deviceId)) throw invalid("deviceId가 올바르지 않습니다.");
    out.deviceId = s.deviceId;
  }
  if (s.state !== undefined) {
    if (!(JOB_STATES as readonly string[]).includes(s.state)) throw invalid("state가 올바르지 않습니다.");
    out.state = s.state as JobStateName;
  }
  if (s.decision !== undefined) {
    if (!(DECISIONS as readonly string[]).includes(s.decision)) throw invalid("decision이 올바르지 않습니다.");
    out.decision = s.decision as ListQuery["decision"];
  }
  if (s.from !== undefined) out.from = parseInstant("from", s.from);
  if (s.to !== undefined) out.to = parseInstant("to", s.to);
  if (out.from && out.to && out.from >= out.to) throw invalid("from은 to보다 앞서야 합니다.");
  if (s.limit !== undefined) {
    if (!/^\d{1,3}$/.test(s.limit) || Number(s.limit) < 1 || Number(s.limit) > 100) throw invalid("limit은 1~100입니다.");
    out.limit = Number(s.limit);
  }
  if (s.cursor !== undefined) out.cursor = decodeCursor(s.cursor);
  return out;
}
