// SQL로 구현한 작업 상태 기계. 모든 전이는 같은 트랜잭션에서 작업 행을 갱신하고,
// RETURNING으로 event_seq를 받아 이벤트를 정확히 하나 추가한다.
import type { Db } from "../db.js";
import type { ValidResult } from "../analyzer.js";

export const LEASE_MS = 15_000;
export const MAX_ATTEMPTS = 3;
export const REAP_BATCH = 20;

export interface ClaimedJob {
  jobId: string;
  inspectionId: string;
  cycle: number;
  attempt: number;
  claimToken: string;
  samples: number[];
  sampleRateHz: number;
}

export type Settle = "COMMITTED" | "STALE";

// RETRY_WAIT 대기: 1회차 시도 후 2초, 2회차 후 5초 (RPC 실패와 임대 만료가 함께 사용).
const NEXT_STATE_SQL = `CASE WHEN $RETRYABLE AND j.attempt < ${MAX_ATTEMPTS} THEN 'RETRY_WAIT' ELSE 'FAILED' END::"JobState"`;
const NEXT_AVAILABLE_SQL = `CASE WHEN $RETRYABLE AND j.attempt < ${MAX_ATTEMPTS}
  THEN iidp_now() + CASE j.attempt WHEN 1 THEN interval '2 seconds' ELSE interval '5 seconds' END
  ELSE j.available_at END`;

export class JobsRepository {
  constructor(
    private readonly db: Db,
    readonly modelVersion: string,
    private readonly leaseMs = LEASE_MS,
  ) {}

  /** 실행할 때가 된 작업을 최대 `limit`개 선점: attempt+1, 새 토큰, DB 시계 기준 임대, CLAIMED 이벤트. */
  async claim(limit: number): Promise<ClaimedJob[]> {
    if (limit <= 0) return [];
    return this.db.tx(async (c) => {
      const { rows } = await c.query<{
        id: string; inspection_id: string; cycle: number; attempt: number; claim_token: string;
        samples: number[]; sample_rate_hz: number;
      }>(
        `WITH picked AS (
           SELECT id, state FROM analysis_jobs
            WHERE state IN ('QUEUED', 'RETRY_WAIT') AND available_at <= iidp_now() AND model_version = $2
            ORDER BY available_at, created_at, id
            LIMIT $1
            FOR UPDATE SKIP LOCKED
         ), upd AS (
           UPDATE analysis_jobs j
              SET state = 'RUNNING', attempt = j.attempt + 1, claim_token = gen_random_uuid(),
                  lease_until = iidp_now() + make_interval(secs => $3::double precision / 1000),
                  last_error = NULL, event_seq = j.event_seq + 1, updated_at = iidp_now()
             FROM picked
            WHERE j.id = picked.id
           RETURNING j.id, j.inspection_id, j.cycle, j.attempt, j.event_seq, j.claim_token, picked.state AS from_state
         ), ev AS (
           INSERT INTO job_events (job_id, seq, cycle, from_state, to_state, attempt, code)
           SELECT id, event_seq, cycle, from_state, 'RUNNING', attempt, 'CLAIMED' FROM upd
         )
         SELECT upd.id, upd.inspection_id, upd.cycle, upd.attempt, upd.claim_token, i.samples, i.sample_rate_hz
           FROM upd JOIN inspections i ON i.id = upd.inspection_id`,
        [limit, this.modelVersion, this.leaseMs],
      );
      return rows.map((r) => ({
        jobId: r.id, inspectionId: r.inspection_id, cycle: r.cycle, attempt: r.attempt,
        claimToken: r.claim_token, samples: r.samples, sampleRateHz: r.sample_rate_hz,
      }));
    });
  }

  /** 먼저 행을 잠근 뒤, 잠금 이후의 DB 시계로 상태·토큰·임대를 다시 확인한다. */
  async complete(jobId: string, token: string, result: ValidResult): Promise<Settle> {
    return this.db.tx(async (c) => {
      await c.query("SELECT 1 FROM analysis_jobs WHERE id = $1 FOR UPDATE", [jobId]);
      const upd = await c.query<{ event_seq: number; cycle: number; attempt: number; model_version: string }>(
        `UPDATE analysis_jobs j
            SET state = 'SUCCEEDED', claim_token = NULL, lease_until = NULL,
                event_seq = j.event_seq + 1, updated_at = iidp_now()
          WHERE j.id = $1 AND j.state = 'RUNNING' AND j.claim_token = $2 AND j.lease_until > iidp_now()
          RETURNING j.event_seq, j.cycle, j.attempt, j.model_version`,
        [jobId, token],
      );
      const row = upd.rows[0];
      if (!row) return "STALE" as const;
      await c.query(
        `INSERT INTO job_events (job_id, seq, cycle, from_state, to_state, attempt, code)
         VALUES ($1, $2, $3, 'RUNNING', 'SUCCEEDED', $4, 'COMPLETED')`,
        [jobId, row.event_seq, row.cycle, row.attempt],
      );
      await c.query(
        `INSERT INTO analysis_results (job_id, score, decision, reason, model_version, completed_at)
         VALUES ($1, $2, $3, $4, $5, iidp_now())`,
        [jobId, result.score, result.decision, result.reason, row.model_version],
      );
      return "COMMITTED" as const;
    });
  }

  /** RETRY_WAIT(재시도 가능하고 시도가 남음) 또는 FAILED. 보호 조건은 complete()와 똑같다. */
  async fail(jobId: string, token: string, code: string, retryable: boolean): Promise<Settle> {
    return this.db.tx(async (c) => {
      await c.query("SELECT 1 FROM analysis_jobs WHERE id = $1 FOR UPDATE", [jobId]);
      const r = retryable ? "true" : "false";
      const upd = await c.query<{ state: string; event_seq: number; cycle: number; attempt: number }>(
        `UPDATE analysis_jobs j
            SET state = ${NEXT_STATE_SQL.replace("$RETRYABLE", r)},
                available_at = ${NEXT_AVAILABLE_SQL.replace("$RETRYABLE", r)},
                last_error = $3, claim_token = NULL, lease_until = NULL,
                event_seq = j.event_seq + 1, updated_at = iidp_now()
          WHERE j.id = $1 AND j.state = 'RUNNING' AND j.claim_token = $2 AND j.lease_until > iidp_now()
          RETURNING j.state, j.event_seq, j.cycle, j.attempt`,
        [jobId, token, code],
      );
      const row = upd.rows[0];
      if (!row) return "STALE" as const;
      await c.query(
        `INSERT INTO job_events (job_id, seq, cycle, from_state, to_state, attempt, code)
         VALUES ($1, $2, $3, 'RUNNING', $4, $5, $6)`,
        [jobId, row.event_seq, row.cycle, row.state, row.attempt, code],
      );
      return "COMMITTED" as const;
    });
  }

  /** 만료된 RUNNING 작업을 회수한다 (lease_until <= now면 만료). 해당 토큰을 무효화한다. */
  async reapExpired(limit = REAP_BATCH): Promise<string[]> {
    return this.db.tx(async (c) => {
      const { rows } = await c.query<{ job_id: string }>(
        `WITH expired AS (
           SELECT id FROM analysis_jobs
            WHERE state = 'RUNNING' AND lease_until <= iidp_now()
            ORDER BY lease_until, id
            LIMIT $1
            FOR UPDATE SKIP LOCKED
         ), upd AS (
           UPDATE analysis_jobs j
              SET state = ${NEXT_STATE_SQL.replace("$RETRYABLE", "true")},
                  available_at = ${NEXT_AVAILABLE_SQL.replace("$RETRYABLE", "true")},
                  last_error = 'LEASE_EXPIRED', claim_token = NULL, lease_until = NULL,
                  event_seq = j.event_seq + 1, updated_at = iidp_now()
             FROM expired
            WHERE j.id = expired.id AND j.state = 'RUNNING' AND j.lease_until <= iidp_now()
           RETURNING j.id, j.state, j.event_seq, j.cycle, j.attempt
         )
         INSERT INTO job_events (job_id, seq, cycle, from_state, to_state, attempt, code)
         SELECT id, event_seq, cycle, 'RUNNING', state, attempt, 'LEASE_EXPIRED' FROM upd
         RETURNING job_id`,
        [limit],
      );
      return rows.map((r) => r.job_id);
    });
  }

  /**
   * 호출자의 expectedCycle과 같을 때만 FAILED → QUEUED. 동시 요청은 행 잠금에서 차례로 처리되며,
   * 진 쪽은 새 행으로 WHERE를 다시 평가해 아무것도 얻지 못한다 (→ 409).
   * 고객사 소유 여부는 호출자가 미리 확인해야 한다.
   */
  async manualRetry(
    inspectionId: string, expectedCycle: number, actorUserId: string, requestId: string,
  ): Promise<{ jobId: string; cycle: number; state: "QUEUED" } | null> {
    return this.db.tx(async (c) => {
      const { rows } = await c.query<{ id: string; cycle: number }>(
        `WITH upd AS (
           UPDATE analysis_jobs j
              SET state = 'QUEUED', cycle = j.cycle + 1, attempt = 0, last_error = NULL,
                  available_at = iidp_now(), event_seq = j.event_seq + 1, updated_at = iidp_now()
            WHERE j.inspection_id = $1 AND j.model_version = $2 AND j.state = 'FAILED' AND j.cycle = $3
           RETURNING j.id, j.cycle, j.event_seq
         ), ev AS (
           INSERT INTO job_events (job_id, seq, cycle, from_state, to_state, attempt, code, actor_user_id, request_id)
           SELECT id, event_seq, cycle, 'FAILED', 'QUEUED', 0, 'MANUAL_RETRY', $4, $5 FROM upd
         )
         SELECT id, cycle FROM upd`,
        [inspectionId, this.modelVersion, expectedCycle, actorUserId, requestId],
      );
      return rows[0] ? { jobId: rows[0].id, cycle: rows[0].cycle, state: "QUEUED" as const } : null;
    });
  }
}
