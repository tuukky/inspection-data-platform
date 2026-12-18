// 통합 테스트 도우미: 시험용 Compose 프로젝트의 전용 PostgreSQL(마이그레이션 완료)과 분석기를 사용.
import bcrypt from "bcryptjs";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { loadConfig, type AppConfig } from "../../src/config.js";
import { Db } from "../../src/db.js";
import { buildRuntime, type Runtime, type RuntimeOptions } from "../../src/app.js";
import { LineClient } from "./tcp-client.js";

process.env.LOG_SILENT ??= "1";

export function testConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return { ...loadConfig(process.env), httpPort: 0, tcpPort: 0, ...overrides };
}

export function openDb(): Db {
  return new Db(testConfig().databaseUrl, 20);
}

export async function startRuntime(overrides: Partial<AppConfig> = {}, opts: RuntimeOptions = {}): Promise<Runtime> {
  return buildRuntime(testConfig(overrides), { httpHost: "127.0.0.1", tcpHost: "127.0.0.1", ...opts });
}

export interface TestTenant {
  tenantId: string;
  deviceId: string; // 외부 ID
  deviceUuid: string;
  key: string;
  viewer: { email: string; password: string; id: string };
  operator: { email: string; password: string; id: string };
}

/** 스위트마다 새 고객사를 만들어 테스트 사이의 장비·메시지 ID·사용자를 격리한다. */
export async function createTenant(db: Db, label = "t"): Promise<TestTenant> {
  const tag = randomBytes(4).toString("hex");
  const tenantId = randomUUID();
  const key = randomBytes(32).toString("hex");
  const deviceId = `${label}-${tag}`;
  await db.pool.query("INSERT INTO tenants (id, name) VALUES ($1, $2)", [tenantId, `test ${deviceId}`]);
  const dev = await db.pool.query<{ id: string }>(
    "INSERT INTO devices (tenant_id, external_id, key_hash) VALUES ($1, $2, $3) RETURNING id",
    [tenantId, deviceId, createHash("sha256").update(key).digest("hex")],
  );
  const user = async (role: "VIEWER" | "OPERATOR") => {
    const email = `${role.toLowerCase()}-${tag}@${label}.test`;
    const password = randomBytes(12).toString("hex");
    const r = await db.pool.query<{ id: string }>(
      "INSERT INTO users (tenant_id, email, password_hash, role) VALUES ($1, $2, $3, $4) RETURNING id",
      [tenantId, email, await bcrypt.hash(password, 4), role],
    );
    return { email, password, id: r.rows[0].id };
  };
  return { tenantId, deviceId, deviceUuid: dev.rows[0].id, key, viewer: await user("VIEWER"), operator: await user("OPERATOR") };
}

export async function device(port: number, t: Pick<TestTenant, "deviceId" | "key">): Promise<LineClient> {
  const c = await LineClient.connect(port);
  c.send({ type: "hello", version: 1, deviceId: t.deviceId, key: t.key });
  const r = await c.next(1);
  if (r.type !== "ready") throw new Error(`hello 실패: ${JSON.stringify(r)}`);
  return c;
}

export function frame(samples: number[] = [0, 1, -1, 0, 1, 0, 0, 12], messageId = randomUUID()) {
  return {
    type: "inspection", version: 1, messageId, assetCode: "PUMP-01", observedAt: "2026-12-16T06:00:00.000Z",
    sampleRateHz: 1000, samples,
  };
}

export async function login(httpPort: number, u: { email: string; password: string }): Promise<string> {
  const r = await fetch(`http://127.0.0.1:${httpPort}/api/v1/auth/login`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: u.email, password: u.password }), // API는 정의되지 않은 키를 거부함
  });
  if (r.status !== 200) throw new Error(`로그인 실패: HTTP ${r.status}`);
  return ((await r.json()) as { accessToken: string }).accessToken;
}

export async function http(httpPort: number, path: string, token?: string, init: RequestInit = {}) {
  const r = await fetch(`http://127.0.0.1:${httpPort}${path}`, {
    ...init,
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}), ...(init.headers ?? {}) },
  });
  const text = await r.text();
  return { status: r.status, headers: r.headers, body: text ? JSON.parse(text) : null };
}

export async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, timeoutMs: number, everyMs = 200): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`waitFor 시간 초과 (${timeoutMs}ms)`);
    await new Promise((r) => setTimeout(r, everyMs));
  }
}

export async function jobOf(db: Db, inspectionId: string) {
  const { rows } = await db.pool.query<{ id: string; state: string; cycle: number; attempt: number; last_error: string | null }>(
    "SELECT id, state, cycle, attempt, last_error FROM analysis_jobs WHERE inspection_id = $1",
    [inspectionId],
  );
  return rows[0];
}

export async function eventsOf(db: Db, jobId: string) {
  const { rows } = await db.pool.query<{ seq: number; cycle: number; attempt: number; to_state: string; code: string }>(
    "SELECT seq, cycle, attempt, to_state, code FROM job_events WHERE job_id = $1 ORDER BY seq",
    [jobId],
  );
  return rows.map((r) => [r.seq, r.cycle, r.attempt, r.to_state, r.code] as const);
}

/** 모든 전역 불변식 위반 수가 0이어야 한다. */
export async function invariantViolations(db: Db): Promise<Record<string, number>> {
  const q = async (sql: string) => Number((await db.pool.query<{ n: string }>(sql)).rows[0].n);
  return {
    inspectionsWithoutJob: await q(
      `SELECT count(*) AS n FROM inspections i WHERE NOT EXISTS (SELECT 1 FROM analysis_jobs j WHERE j.inspection_id = i.id)`),
    duplicateMessageKeys: await q(
      `SELECT count(*) AS n FROM (SELECT 1 FROM inspections GROUP BY device_id, message_id HAVING count(*) > 1) d`),
    eventCountMismatch: await q(
      `SELECT count(*) AS n FROM analysis_jobs j WHERE j.event_seq <> (SELECT count(*) FROM job_events e WHERE e.job_id = j.id)`),
    seqGaps: await q(
      `SELECT count(*) AS n FROM (SELECT job_id, seq, row_number() OVER (PARTITION BY job_id ORDER BY seq) AS rn FROM job_events) s
        WHERE s.seq <> s.rn`),
    succeededWithoutResult: await q(
      `SELECT count(*) AS n FROM analysis_jobs j WHERE j.state = 'SUCCEEDED' AND NOT EXISTS (SELECT 1 FROM analysis_results r WHERE r.job_id = j.id)`),
    resultWithoutSucceeded: await q(
      `SELECT count(*) AS n FROM analysis_results r JOIN analysis_jobs j ON j.id = r.job_id WHERE j.state <> 'SUCCEEDED'`),
    versionMismatch: await q(
      `SELECT count(*) AS n FROM analysis_results r JOIN analysis_jobs j ON j.id = r.job_id WHERE r.model_version <> j.model_version`),
    lastEventMismatch: await q(
      `SELECT count(*) AS n FROM analysis_jobs j JOIN job_events e ON e.job_id = j.id AND e.seq = j.event_seq
        WHERE e.to_state <> j.state OR e.cycle <> j.cycle OR e.attempt <> j.attempt`),
  };
}

export const NO_VIOLATIONS = {
  inspectionsWithoutJob: 0, duplicateMessageKeys: 0, eventCountMismatch: 0, seqGaps: 0,
  succeededWithoutResult: 0, resultWithoutSucceeded: 0, versionMismatch: 0, lastEventMismatch: 0,
};
