// 실제 PostgreSQL과 테스트 전용 가짜 분석기로 T07(순서), T08, T11, T14와 임대 회수를 검사.
import * as grpc from "@grpc/grpc-js";
import { randomUUID } from "node:crypto";
import type { Db } from "../../src/db.js";
import { AnalyzerClient } from "../../src/analyzer.js";
import { JobsRepository } from "../../src/jobs/jobs.repository.js";
import { JobWorker } from "../../src/jobs/job-worker.js";
import { IngestRepository } from "../../src/ingest/ingest.repository.js";
import { payloadHash, validateInspection } from "../../src/ingest/protocol.js";
import { FakeAnalyzer } from "../support/fake-analyzer.js";
import {
  NO_VIOLATIONS, createTenant, eventsOf, frame, invariantViolations, jobOf, openDb, waitFor, type TestTenant,
} from "../support/int.js";

const MV = "demo-peak-v1";
let db: Db;
let t: TestTenant;
let fake: FakeAnalyzer;
let client: AnalyzerClient;
let jobs: JobsRepository;
let worker: JobWorker | null = null;

async function ingest(samples = [0, 1, -1, 0, 1, 0, 0, 12]) {
  const v = validateInspection(frame(samples));
  if (!v.ok) throw new Error("잘못된 프레임");
  const out = await new IngestRepository(db, MV).ingest({ id: t.deviceUuid, tenantId: t.tenantId, externalId: t.deviceId }, v.value, payloadHash(v.value));
  if (out.status !== "ACCEPTED") throw new Error(out.status);
  return out;
}

/** 공유 시험 DB에서 실행할 때가 됐거나 곧 될 작업을 모두 비워, 이 스위트의 워커가 자기 행만 보게 한다.
 *  다른 스위트(api.int.test.ts)가 먼 미래로 예약해 둔 행은 선점되지 않으므로 무시한다. */
async function quiesce() {
  await waitFor(async () => {
    const { rows } = await db.pool.query<{ n: string }>("SELECT count(*) AS n FROM analysis_jobs WHERE state = 'RUNNING' OR (state IN ('QUEUED','RETRY_WAIT') AND available_at <= now() + interval '10 seconds')");
    return Number(rows[0].n) === 0;
  }, 60_000, 500);
}

beforeAll(async () => {
  db = openDb();
  t = await createTenant(db, "jb");
  fake = new FakeAnalyzer();
  client = new AnalyzerClient(await fake.start());
  jobs = new JobsRepository(db, MV);
  worker = new JobWorker(jobs, client, { concurrency: 2, pollMs: 500, reapMs: 1000 });
  worker.start();
  await quiesce();
});
afterEach(() => {
  fake.behaviour = { kind: "reply", build: FakeAnalyzer.rule };
});
afterAll(async () => {
  await worker?.stop(5000);
  client.close();
  await fake.stop();
  expect(await invariantViolations(db)).toEqual(NO_VIOLATIONS);
  await db.close();
});

it("T07 이력: UNAVAILABLE 3회 → FAILED, 결과 없음, 수동 재처리 → SUCCEEDED", async () => {
  fake.behaviour = { kind: "error", code: grpc.status.UNAVAILABLE };
  const { inspectionId, jobId } = await ingest([0, 1, -1, 0, 1, 0, 0, 2]);
  await waitFor(async () => (await jobOf(db, inspectionId)).state === "FAILED", 30_000);
  expect((await db.pool.query("SELECT 1 FROM analysis_results WHERE job_id = $1", [jobId])).rowCount).toBe(0);
  fake.behaviour = { kind: "reply", build: FakeAnalyzer.rule };
  const r = await jobs.manualRetry(inspectionId, 1, t.operator.id, "req-t07");
  expect(r).toEqual({ jobId, cycle: 2, state: "QUEUED" });
  await waitFor(async () => (await jobOf(db, inspectionId)).state === "SUCCEEDED", 10_000);
  expect(await eventsOf(db, jobId)).toEqual([
    [1, 1, 0, "QUEUED", "ACCEPTED"],
    [2, 1, 1, "RUNNING", "CLAIMED"],
    [3, 1, 1, "RETRY_WAIT", "UNAVAILABLE"],
    [4, 1, 2, "RUNNING", "CLAIMED"],
    [5, 1, 2, "RETRY_WAIT", "UNAVAILABLE"],
    [6, 1, 3, "RUNNING", "CLAIMED"],
    [7, 1, 3, "FAILED", "UNAVAILABLE"],
    [8, 2, 0, "QUEUED", "MANUAL_RETRY"],
    [9, 2, 1, "RUNNING", "CLAIMED"],
    [10, 2, 1, "SUCCEEDED", "COMPLETED"],
  ]);
  const ev = (await db.pool.query("SELECT actor_user_id, request_id FROM job_events WHERE job_id = $1 AND seq = 8", [jobId])).rows[0];
  expect(ev).toEqual({ actor_user_id: t.operator.id, request_id: "req-t07" });
  // 재시도 대기: 시도 사이 2초, 5초 (DB 시계 기준)
  const at = (await db.pool.query<{ s: number; ms: number }>(
    `SELECT seq AS s, (extract(epoch FROM created_at) * 1000)::bigint AS ms FROM job_events WHERE job_id = $1 AND seq IN (3,4,5,6) ORDER BY seq`, [jobId])).rows.map((r) => Number(r.ms));
  expect(at[1] - at[0]).toBeGreaterThanOrEqual(2000);
  expect(at[3] - at[2]).toBeGreaterThanOrEqual(5000);
});

it("T08: 시간 초과는 재시도, 잘못된 응답은 결과 없이 즉시 실패", async () => {
  fake.behaviour = { kind: "delay", ms: 3500 };
  const slow = await ingest();
  await waitFor(async () => (await jobOf(db, slow.inspectionId)).attempt >= 2, 15_000);
  expect((await eventsOf(db, slow.jobId))[2]).toEqual([3, 1, 1, "RETRY_WAIT", "DEADLINE_EXCEEDED"]);
  fake.behaviour = { kind: "reply", build: FakeAnalyzer.rule };
  await waitFor(async () => (await jobOf(db, slow.inspectionId)).state === "SUCCEEDED", 20_000);

  fake.behaviour = { kind: "reply", build: (r) => { const { score: _s, ...rest } = FakeAnalyzer.rule(r); return rest; } };
  const bad = await ingest();
  await waitFor(async () => (await jobOf(db, bad.inspectionId)).state === "FAILED", 10_000);
  expect(await jobOf(db, bad.inspectionId)).toMatchObject({ attempt: 1, last_error: "INVALID_RESPONSE" });
  expect((await db.pool.query("SELECT 1 FROM analysis_results WHERE job_id = $1", [bad.jobId])).rowCount).toBe(0);

  fake.behaviour = { kind: "error", code: grpc.status.INVALID_ARGUMENT };
  const inv = await ingest();
  await waitFor(async () => (await jobOf(db, inv.inspectionId)).state === "FAILED", 10_000);
  expect(await jobOf(db, inv.inspectionId)).toMatchObject({ attempt: 1, last_error: "INVALID_ARGUMENT" });
});

it("T11: FAILED 작업 하나에 동시 수동 재처리 2건 → 정확히 1건만 접수", async () => {
  fake.behaviour = { kind: "error", code: grpc.status.INVALID_ARGUMENT };
  const { inspectionId, jobId } = await ingest();
  await waitFor(async () => (await jobOf(db, inspectionId)).state === "FAILED", 10_000);
  fake.behaviour = { kind: "reply", build: FakeAnalyzer.rule };
  const results = await Promise.all([
    jobs.manualRetry(inspectionId, 1, t.operator.id, "r1"),
    jobs.manualRetry(inspectionId, 1, t.operator.id, "r2"),
  ]);
  expect(results.filter(Boolean)).toHaveLength(1);
  await waitFor(async () => (await jobOf(db, inspectionId)).state === "SUCCEEDED", 10_000);
  const codes = (await eventsOf(db, jobId)).map((e) => e[4]);
  expect(codes.filter((c) => c === "MANUAL_RETRY")).toHaveLength(1);
  expect(codes.filter((c) => c === "COMPLETED")).toHaveLength(1);
  // 지난 회차로 하거나 SUCCEEDED 작업에 하는 재처리는 거부
  expect(await jobs.manualRetry(inspectionId, 1, t.operator.id, "r3")).toBeNull();
  expect(await jobs.manualRetry(inspectionId, 2, t.operator.id, "r4")).toBeNull();
});

describe("임대 (T14와 회수)", () => {
  beforeAll(async () => {
    await worker?.stop(5000); // 여기부터는 저장소를 직접 호출
    worker = null;
  });

  it("T14: 임대가 만료된 작업자의 늦은 성공·실패는 아무것도 바꾸지 못하고, 살아 있는 시도만 반영됨", async () => {
    const shortA = new JobsRepository(db, MV, 1000); // 작업자 A: 임대 1초
    const repoB = new JobsRepository(db, MV);
    const { inspectionId, jobId } = await ingest();
    const [a] = (await shortA.claim(20)).filter((j) => j.jobId === jobId);
    expect(a).toBeDefined();
    await new Promise((r) => setTimeout(r, 1100));
    expect(await repoB.reapExpired()).toContain(jobId);
    const [bJob] = await waitFor(async () => {
      const got = (await repoB.claim(20)).filter((j) => j.jobId === jobId);
      return got.length ? got : null;
    }, 10_000, 250);
    expect(bJob.attempt).toBe(2);

    const ok = { score: 0.75, decision: "REVIEW" as const, reason: "PEAK_AT_OR_ABOVE_THRESHOLD" };
    const before = await eventsOf(db, jobId);
    expect(await shortA.complete(jobId, a.claimToken, ok)).toBe("STALE"); // B가 끝나기 전 늦은 성공
    expect(await shortA.fail(jobId, a.claimToken, "UNAVAILABLE", true)).toBe("STALE");
    expect(await eventsOf(db, jobId)).toEqual(before);
    expect(await repoB.complete(jobId, bJob.claimToken, ok)).toBe("COMMITTED");
    const after = await eventsOf(db, jobId);
    expect(await shortA.complete(jobId, a.claimToken, ok)).toBe("STALE"); // B가 끝난 뒤 늦은 성공
    expect(await shortA.fail(jobId, a.claimToken, "UNAVAILABLE", true)).toBe("STALE");
    expect(await eventsOf(db, jobId)).toEqual(after);
    expect((await db.pool.query("SELECT count(*)::int AS n FROM analysis_results WHERE job_id = $1", [jobId])).rows[0].n).toBe(1);
    expect(after.map((e) => e[4])).toEqual(["ACCEPTED", "CLAIMED", "LEASE_EXPIRED", "CLAIMED", "COMPLETED"]);
    expect((await jobOf(db, inspectionId)).state).toBe("SUCCEEDED");
  });

  it("3회차 시도에서 임대가 만료되면 LEASE_EXPIRED로 FAILED", async () => {
    const r = new JobsRepository(db, MV, 200);
    const { inspectionId, jobId } = await ingest();
    for (let i = 0; i < 3; i++) {
      await waitFor(async () => (await r.claim(20)).some((j) => j.jobId === jobId), 10_000, 200);
      await new Promise((res) => setTimeout(res, 250));
      await r.reapExpired();
    }
    expect(await jobOf(db, inspectionId)).toMatchObject({ state: "FAILED", attempt: 3, last_error: "LEASE_EXPIRED" });
    expect((await eventsOf(db, jobId)).slice(-1)[0]).toEqual([7, 1, 3, "FAILED", "LEASE_EXPIRED"]);
  });

  it("DB 시계와 같은 시각의 임대는 거부 (lease_until = now면 만료)", async () => {
    const r = new JobsRepository(db, MV, 0);
    const { jobId } = await ingest();
    const [j] = (await r.claim(20)).filter((x) => x.jobId === jobId);
    expect(await r.complete(jobId, j.claimToken, { score: 0.75, decision: "REVIEW", reason: "PEAK_AT_OR_ABOVE_THRESHOLD" })).toBe("STALE");
    expect(await r.reapExpired()).toContain(jobId);
  });

  it("모르는 토큰으로는 결과를 반영할 수 없음", async () => {
    const r = new JobsRepository(db, MV);
    const { jobId } = await ingest();
    await waitFor(async () => (await r.claim(20)).some((j) => j.jobId === jobId), 5000);
    expect(await r.fail(jobId, randomUUID(), "UNAVAILABLE", true)).toBe("STALE");
  });
});
