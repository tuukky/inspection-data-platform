// 폴링 워커: 500ms 폴링, 슬롯 2개, 작업이 끝나면 바로 슬롯을 채움,
// 임대 회수는 1초마다. RPC 동안 DB 트랜잭션을 잡고 있지 않는다.
import { log } from "../common/logger.js";
import type { AnalyzeInput, AnalyzeOutcome } from "../analyzer.js";
import type { ClaimedJob, JobsRepository } from "./jobs.repository.js";

export interface Analyzer {
  analyze(input: AnalyzeInput): Promise<AnalyzeOutcome>;
}

export interface WorkerOptions {
  concurrency: number;
  pollMs: number;
  reapMs: number;
}

export class JobWorker {
  private readonly inFlight = new Set<Promise<void>>();
  private polling = false;
  private reaping = false;
  private stopping = false;
  private pollTimer?: NodeJS.Timeout;
  private lastDbErrorLog = new Map<string, number>();
  private reapTimer?: NodeJS.Timeout;

  constructor(
    private readonly repo: JobsRepository,
    private readonly analyzer: Analyzer,
    private readonly opts: WorkerOptions = { concurrency: 2, pollMs: 500, reapMs: 1000 },
    /** 테스트용 연결점 (T09): 선점이 커밋된 직후 기다린다. */
    private readonly afterClaim?: (job: ClaimedJob) => Promise<void>,
  ) {}

  start(): void {
    this.pollTimer = setInterval(() => void this.poll(), this.opts.pollMs);
    this.reapTimer = setInterval(() => void this.reap(), this.opts.reapMs);
    void this.poll();
  }

  get active(): number {
    return this.inFlight.size;
  }

  async poll(): Promise<void> {
    if (this.polling || this.stopping) return; // 폴링을 중첩하지 않음
    const free = this.opts.concurrency - this.inFlight.size;
    if (free <= 0) return;
    this.polling = true;
    try {
      const jobs = await this.repo.claim(free);
      for (const job of jobs) {
        log("info", "작업 선점", { jobId: job.jobId, inspectionId: job.inspectionId, attempt: job.attempt, cycle: job.cycle });
        const p: Promise<void> = this.process(job).finally(() => {
          this.inFlight.delete(p);
          void this.poll();
        });
        this.inFlight.add(p);
      }
    } catch (err) {
      this.logDbError("작업 선점 실패", err);
    } finally {
      this.polling = false;
    }
  }

  async reap(): Promise<void> {
    if (this.reaping || this.stopping) return;
    this.reaping = true;
    try {
      const ids = await this.repo.reapExpired();
      for (const jobId of ids) log("warn", "임대 만료", { jobId, errorCode: "LEASE_EXPIRED" });
    } catch (err) {
      this.logDbError("임대 회수 실패", err);
    } finally {
      this.reaping = false;
    }
  }

  /** DB가 내려가 있으면 매 주기 실패하므로 종류별로 10초에 한 번만 로그를 남긴다. */
  private logDbError(msg: string, err: unknown): void {
    const now = Date.now();
    if (now - (this.lastDbErrorLog.get(msg) ?? 0) < 10_000) return;
    this.lastDbErrorLog.set(msg, now);
    log("warn", msg, { errorCode: "DB_ERROR", error: (err as Error).message });
  }

  private async process(job: ClaimedJob): Promise<void> {
    if (this.afterClaim) await this.afterClaim(job);
    const out = await this.analyzer.analyze({
      jobId: job.jobId,
      inspectionId: job.inspectionId,
      modelVersion: this.repo.modelVersion,
      samples: job.samples,
      sampleRateHz: job.sampleRateHz,
    });
    const fields = { jobId: job.jobId, inspectionId: job.inspectionId, attempt: job.attempt, durationMs: out.durationMs };
    try {
      const settled = out.ok
        ? await this.repo.complete(job.jobId, job.claimToken, out.result)
        : await this.repo.fail(job.jobId, job.claimToken, out.code, out.retryable);
      if (settled === "STALE") {
        log("warn", "만료된 시도 결과 폐기", { ...fields, errorCode: out.ok ? "STALE_RESULT" : out.code });
      } else if (out.ok) {
        log("info", "작업 성공", { ...fields, decision: out.result.decision });
      } else {
        log("warn", "작업 시도 실패", { ...fields, errorCode: out.code, retryable: out.retryable });
      }
    } catch (err) {
      // 롤백됨: 임대가 만료되면 회수기가 이어받는다.
      log("error", "결과 반영 실패", { ...fields, errorCode: "DB_ERROR", error: (err as Error).message });
    }
  }

  /** 선점을 멈추고 처리 중인 작업을 최대 graceMs 기다린다. 끝나지 않은 임대는 회수기 몫으로 남긴다. */
  async stop(graceMs = 5000): Promise<void> {
    this.stopping = true;
    clearInterval(this.pollTimer);
    clearInterval(this.reapTimer);
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.allSettled([...this.inFlight]),
      new Promise((r) => (timer = setTimeout(r, graceMs))),
    ]);
    clearTimeout(timer);
  }
}
