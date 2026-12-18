import type { AnalyzeInput, AnalyzeOutcome } from "../../src/analyzer.js";
import type { ClaimedJob, JobsRepository, Settle } from "../../src/jobs/jobs.repository.js";
import { JobWorker } from "../../src/jobs/job-worker.js";

process.env.LOG_SILENT = "1";

const job = (n: number): ClaimedJob => ({
  jobId: `job-${n}`, inspectionId: `insp-${n}`, cycle: 1, attempt: 1, claimToken: `tok-${n}`,
  samples: [0, 0, 0, 0, 0, 0, 0, 12], sampleRateHz: 1000,
});

class FakeRepo {
  modelVersion = "demo-peak-v1";
  queue: ClaimedJob[] = [];
  claimCalls: number[] = [];
  settled: Array<[string, string]> = [];
  concurrentClaims = 0;
  maxConcurrentClaims = 0;
  settleResult: Settle = "COMMITTED";
  async claim(limit: number) {
    this.concurrentClaims++;
    this.maxConcurrentClaims = Math.max(this.maxConcurrentClaims, this.concurrentClaims);
    this.claimCalls.push(limit);
    await new Promise((r) => setTimeout(r, 5));
    this.concurrentClaims--;
    return this.queue.splice(0, limit);
  }
  async complete(id: string) { this.settled.push([id, "SUCCEEDED"]); return this.settleResult; }
  async fail(id: string, _t: string, code: string) { this.settled.push([id, code]); return this.settleResult; }
  async reapExpired() { return []; }
}

class FakeAnalyzer {
  running = 0;
  maxRunning = 0;
  constructor(private readonly outcome: (i: AnalyzeInput) => AnalyzeOutcome, private readonly ms = 20) {}
  async analyze(i: AnalyzeInput): Promise<AnalyzeOutcome> {
    this.running++;
    this.maxRunning = Math.max(this.maxRunning, this.running);
    await new Promise((r) => setTimeout(r, this.ms));
    this.running--;
    return this.outcome(i);
  }
}

const success = (): AnalyzeOutcome => ({ ok: true, result: { score: 0.75, decision: "REVIEW", reason: "PEAK_AT_OR_ABOVE_THRESHOLD" }, durationMs: 1 });

async function until(pred: () => boolean, ms = 2000) {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error("시간 초과");
    await new Promise((r) => setTimeout(r, 5));
  }
}

it("`concurrency`보다 많은 작업을 동시에 돌리지 않고 빈 슬롯을 바로 채움", async () => {
  const repo = new FakeRepo();
  repo.queue = [1, 2, 3, 4, 5].map(job);
  const an = new FakeAnalyzer(success);
  const w = new JobWorker(repo as unknown as JobsRepository, an, { concurrency: 2, pollMs: 10_000, reapMs: 10_000 });
  w.start();
  await until(() => repo.settled.length === 5);
  await w.stop(100);
  expect(an.maxRunning).toBe(2);
  expect(repo.maxConcurrentClaims).toBe(1);
  expect(Math.max(...repo.claimCalls)).toBeLessThanOrEqual(2);
});

it("RPC 실패를 오류 코드와 함께 fail()로 넘김", async () => {
  const repo = new FakeRepo();
  repo.queue = [job(1)];
  const w = new JobWorker(repo as unknown as JobsRepository,
    new FakeAnalyzer(() => ({ ok: false, code: "UNAVAILABLE", retryable: true, durationMs: 1 })),
    { concurrency: 2, pollMs: 10_000, reapMs: 10_000 });
  w.start();
  await until(() => repo.settled.length === 1);
  await w.stop(100);
  expect(repo.settled).toEqual([["job-1", "UNAVAILABLE"]]);
});

it("stop()은 선점을 멈추고 처리 중인 작업을 기다림", async () => {
  const repo = new FakeRepo();
  repo.queue = [job(1)];
  const an = new FakeAnalyzer(success, 100);
  const w = new JobWorker(repo as unknown as JobsRepository, an, { concurrency: 2, pollMs: 10, reapMs: 10_000 });
  w.start();
  await until(() => an.running === 1);
  const before = repo.claimCalls.length;
  await w.stop(1000);
  expect(repo.settled).toEqual([["job-1", "SUCCEEDED"]]);
  repo.queue = [job(2)];
  await new Promise((r) => setTimeout(r, 50));
  expect(repo.claimCalls.length).toBe(before);
});
