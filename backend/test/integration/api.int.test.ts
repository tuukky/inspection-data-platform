// T10, T13, T18(API 부분): 고객사 격리, 역할, 커서 페이지, 요약, 로그인 제한, Swagger.
import { randomUUID } from "node:crypto";
import type { Runtime } from "../../src/app.js";
import type { Db } from "../../src/db.js";
import { LoginRateLimiter } from "../../src/auth.js";
import {
  NO_VIOLATIONS, createTenant, http, invariantViolations, login, openDb, startRuntime, type TestTenant,
} from "../support/int.js";

let rt: Runtime;
let db: Db;
let a: TestTenant;
let b: TestTenant;
let tok: { viewerA: string; operatorA: string; viewerB: string; operatorB: string };
let now = 0;

/** 검사 원본 + 작업(+ 이벤트·결과)을 원하는 received_at으로 직접 넣는다. */
async function seedInspection(t: TestTenant, receivedAt: string, state: "QUEUED" | "FAILED" | "SUCCEEDED", decision?: "NORMAL" | "REVIEW") {
  const c = await db.pool.connect();
  try {
    await c.query("BEGIN");
    const i = await c.query<{ id: string }>(
      `INSERT INTO inspections (tenant_id, device_id, message_id, payload_hash, asset_code, observed_at, received_at, sample_rate_hz, samples)
       VALUES ($1, $2, $3, $4, 'PUMP-01', $5, $5, 1000, '{0,1,-1,0,1,0,0,12}') RETURNING id`,
      [t.tenantId, t.deviceUuid, randomUUID(), "a".repeat(64), receivedAt],
    );
    const id = i.rows[0].id;
    const final = state === "QUEUED"
      ? { seq: 1, attempt: 0, err: null }
      : { seq: 3, attempt: 1, err: state === "FAILED" ? "INVALID_ARGUMENT" : null };
    const j = await c.query<{ id: string }>(
      `INSERT INTO analysis_jobs (inspection_id, model_version, state, cycle, attempt, event_seq, available_at, last_error)
       VALUES ($1, 'demo-peak-v1', $2, 1, $3, $4, now() + interval '1 day', $5) RETURNING id`,
      [id, state, final.attempt, final.seq, final.err],
    );
    const jobId = j.rows[0].id;
    await c.query(`INSERT INTO job_events (job_id, seq, cycle, from_state, to_state, attempt, code) VALUES ($1, 1, 1, NULL, 'QUEUED', 0, 'ACCEPTED')`, [jobId]);
    if (state !== "QUEUED") {
      await c.query(`INSERT INTO job_events (job_id, seq, cycle, from_state, to_state, attempt, code) VALUES ($1, 2, 1, 'QUEUED', 'RUNNING', 1, 'CLAIMED')`, [jobId]);
      await c.query(`INSERT INTO job_events (job_id, seq, cycle, from_state, to_state, attempt, code) VALUES ($1, 3, 1, 'RUNNING', $2, 1, $3)`,
        [jobId, state, state === "FAILED" ? "INVALID_ARGUMENT" : "COMPLETED"]);
    }
    if (state === "SUCCEEDED") {
      const score = decision === "REVIEW" ? 0.75 : 0.125;
      await c.query(`INSERT INTO analysis_results VALUES ($1, $2, $3, $4, 'demo-peak-v1', now())`,
        [jobId, score, decision, decision === "REVIEW" ? "PEAK_AT_OR_ABOVE_THRESHOLD" : "BELOW_THRESHOLD"]);
    }
    await c.query("COMMIT");
    return id;
  } catch (e) {
    await c.query("ROLLBACK");
    throw e;
  } finally {
    c.release();
  }
}

beforeAll(async () => {
  db = openDb();
  a = await createTenant(db, "aa");
  b = await createTenant(db, "ab");
  rt = await startRuntime({ workerEnabled: false }, { limiter: new LoginRateLimiter(10, 60_000, () => now) });
  tok = {
    viewerA: await login(rt.httpPort, a.viewer), operatorA: await login(rt.httpPort, a.operator),
    viewerB: await login(rt.httpPort, b.viewer), operatorB: await login(rt.httpPort, b.operator),
  };
});
afterAll(async () => {
  await rt.shutdown();
  expect(await invariantViolations(db)).toEqual(NO_VIOLATIONS);
  await db.close();
});

describe("T10 고객사 격리와 역할", () => {
  let failedA: string;
  beforeAll(async () => {
    failedA = await seedInspection(a, "2026-12-16T01:00:00.000Z", "FAILED");
  });

  it("토큰이 없거나 잘못되면 401", async () => {
    expect((await http(rt.httpPort, "/api/v1/summary")).status).toBe(401);
    expect((await http(rt.httpPort, "/api/v1/summary", "a.b.c")).status).toBe(401);
    expect((await http(rt.httpPort, `/api/v1/inspections/${failedA}/retry`, undefined, { method: "POST", body: '{"expectedCycle":1}' })).status).toBe(401);
  });

  it("다른 고객사: 상세·이벤트·재처리는 404, 목록·요약에는 해당 행 없음", async () => {
    for (const t of [tok.viewerB, tok.operatorB]) {
      expect((await http(rt.httpPort, `/api/v1/inspections/${failedA}`, t)).status).toBe(404);
      expect((await http(rt.httpPort, `/api/v1/inspections/${failedA}/events`, t)).status).toBe(404);
      expect((await http(rt.httpPort, `/api/v1/inspections/${failedA}/retry`, t, { method: "POST", body: '{"expectedCycle":1}' })).status).toBe(404);
      const list = await http(rt.httpPort, "/api/v1/inspections?limit=100", t);
      expect(list.body.items.map((i: { id: string }) => i.id)).not.toContain(failedA);
    }
  });

  it("같은 고객사 VIEWER 재처리는 403, OPERATOR는 202 후 같은 회차로 다시 하면 409", async () => {
    const path = `/api/v1/inspections/${failedA}/retry`;
    expect((await http(rt.httpPort, path, tok.viewerA, { method: "POST", body: '{"expectedCycle":1}' })).status).toBe(403);
    const ok = await http(rt.httpPort, path, tok.operatorA, { method: "POST", body: '{"expectedCycle":1}' });
    expect(ok.status).toBe(202);
    expect(ok.body).toMatchObject({ cycle: 2, state: "QUEUED" });
    const again = await http(rt.httpPort, path, tok.operatorA, { method: "POST", body: '{"expectedCycle":1}' });
    expect(again.status).toBe(409);
    expect(again.body).toEqual({ code: "NOT_RETRYABLE", message: "재처리할 수 없는 상태입니다.", requestId: again.headers.get("x-request-id") });
    const ev = await http(rt.httpPort, `/api/v1/inspections/${failedA}/events`, tok.viewerA);
    expect(ev.body.items.at(-1)).toMatchObject({ seq: 4, cycle: 2, attempt: 0, toState: "QUEUED", code: "MANUAL_RETRY", requestId: ok.headers.get("x-request-id") });
  });

  it("404보다 400 먼저: 잘못된 ID와 본문", async () => {
    expect((await http(rt.httpPort, "/api/v1/inspections/not-a-uuid", tok.viewerB)).status).toBe(400);
    expect((await http(rt.httpPort, `/api/v1/inspections/${failedA}/retry`, tok.operatorB, { method: "POST", body: '{"expectedCycle":"1"}' })).status).toBe(400);
    expect((await http(rt.httpPort, "/api/v1/inspections?tenantId=x", tok.viewerA)).status).toBe(400);
  });
});

describe("T13 페이지 나누기와 요약", () => {
  it("received_at이 같은 행들을 중복·누락 없이 페이지로 나눔", async () => {
    const t = await createTenant(db, "pg");
    const token = await login(rt.httpPort, t.viewer);
    const same = "2026-12-16T02:00:00.000Z";
    const ids = new Set<string>();
    for (let i = 0; i < 7; i++) ids.add(await seedInspection(t, same, "QUEUED"));
    ids.add(await seedInspection(t, "2026-12-16T03:00:00.000Z", "SUCCEEDED", "REVIEW"));
    ids.add(await seedInspection(t, "2026-12-16T01:59:59.999Z", "SUCCEEDED", "NORMAL"));
    ids.add(await seedInspection(t, "2026-12-16T00:00:00.000Z", "FAILED"));

    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const page: { body: { items: { id: string; receivedAt: string }[]; nextCursor: string | null } } =
        await http(rt.httpPort, `/api/v1/inspections?limit=3${cursor ? `&cursor=${cursor}` : ""}`, token);
      seen.push(...page.body.items.map((i) => i.id));
      cursor = page.body.nextCursor;
    } while (cursor);
    expect(seen).toHaveLength(ids.size);
    expect(new Set(seen)).toEqual(ids);

    const window = await http(rt.httpPort, `/api/v1/inspections?from=${same}&to=2026-12-16T03:00:00.000Z&limit=100`, token);
    expect(window.body.items).toHaveLength(7); // from 포함, to 제외
    expect((await http(rt.httpPort, "/api/v1/inspections?decision=REVIEW", token)).body.items).toHaveLength(1);
    expect((await http(rt.httpPort, "/api/v1/inspections?state=FAILED", token)).body.items).toHaveLength(1);

    const s = (await http(rt.httpPort, "/api/v1/summary", token)).body;
    expect(s).toMatchObject({ total: 10, pending: 7, succeeded: 2, failed: 1, review: 1 });
    expect(s.total).toBe(s.pending + s.succeeded + s.failed);
    expect(["ready", "degraded"]).toContain(s.analyzerStatus);
  });
});

describe("T18 로그인 제한과 API 문서", () => {
  it("없는 계정과 틀린 비밀번호에 같은 401", async () => {
    const x = await http(rt.httpPort, "/api/v1/auth/login", undefined, { method: "POST", body: JSON.stringify({ email: "nobody@x.test", password: "p" }) });
    const y = await http(rt.httpPort, "/api/v1/auth/login", undefined, { method: "POST", body: JSON.stringify({ email: a.viewer.email, password: "wrong" }) });
    expect([x.status, y.status]).toEqual([401, 401]);
    expect(x.body.code).toBe(y.body.code);
    expect(x.body.message).toBe(y.body.message);
  });

  it("1분 안 11번째 시도는 429 + Retry-After, 창이 지나면 복구", async () => {
    now = 1_000_000; // 앞선 로그인과 무관한 새 창
    const attempt = () => http(rt.httpPort, "/api/v1/auth/login", undefined, { method: "POST", body: JSON.stringify({ email: a.viewer.email, password: a.viewer.password }) });
    for (let i = 0; i < 10; i++) expect((await attempt()).status).toBe(200);
    now += 20_000;
    const limited = await attempt();
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("40");
    now += 40_000;
    expect((await attempt()).status).toBe(200);
  });

  it("Swagger가 구현된 모든 상태 코드를 문서화", async () => {
    const doc = (await http(rt.httpPort, "/docs/openapi.json")).body;
    const codes = (p: string, m: string) => Object.keys(doc.paths[p][m].responses).sort();
    expect(codes("/api/v1/auth/login", "post")).toEqual(["200", "400", "401", "429"]);
    expect(codes("/api/v1/inspections/{id}/retry", "post")).toEqual(["202", "400", "401", "403", "404", "409"]);
    expect(codes("/health/ready", "get")).toEqual(["200", "503"]);
    expect(doc.components.securitySchemes.bearer).toBeDefined();
  });

  it("웹 화면과 화면 로직 모듈 제공", async () => {
    const page = await fetch(`http://127.0.0.1:${rt.httpPort}/`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("산업 검사 데이터 플랫폼");
    expect((await fetch(`http://127.0.0.1:${rt.httpPort}/ui-logic.js`)).status).toBe(200);
  });

  it("DB·마이그레이션·리스너가 준비되면 ready 200", async () => {
    expect(await http(rt.httpPort, "/health/ready")).toMatchObject({ status: 200, body: { status: "ready" } });
  });
});
