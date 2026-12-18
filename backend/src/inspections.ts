// 고객사 범위 조회와 수동 재처리. 모든 쿼리는 호출자의 tenant_id로 거른다.
import { Inject, Injectable } from "@nestjs/common";
import { Db } from "./db.js";
import { APP_CONFIG, type AppConfig } from "./config.js";
import { JobsRepository } from "./jobs/jobs.repository.js";
import { AnalyzerClient } from "./analyzer.js";
import { forbidden, notFound, notRetryable } from "./common/http.js";
import { encodeCursor, type ListQuery } from "./common/validation.js";
import type { AuthUser } from "./auth.js";

interface Row {
  id: string; device_id: string; message_id: string; asset_code: string; observed_at: Date; received_at: Date;
  sample_rate_hz: number; samples?: number[];
  job_id: string | null; state: string | null; cycle: number | null; attempt: number | null;
  model_version: string | null; last_error: string | null;
  score: number | null; decision: string | null; reason: string | null; completed_at: Date | null;
}

const selectInspections = (includeSamples = false) => `
  SELECT i.id, d.external_id AS device_id, i.message_id, i.asset_code, i.observed_at, i.received_at, i.sample_rate_hz,${includeSamples ? " i.samples," : ""}
         j.id AS job_id, j.state, j.cycle, j.attempt, j.model_version, j.last_error,
         r.score, r.decision, r.reason, r.completed_at
    FROM inspections i
    JOIN devices d ON d.id = i.device_id AND d.tenant_id = i.tenant_id
    LEFT JOIN analysis_jobs j ON j.inspection_id = i.id AND j.model_version = $2
    LEFT JOIN analysis_results r ON r.job_id = j.id`;

function toItem(r: Row) {
  return {
    id: r.id,
    deviceId: r.device_id,
    messageId: r.message_id,
    assetCode: r.asset_code,
    observedAt: r.observed_at.toISOString(),
    receivedAt: r.received_at.toISOString(),
    sampleRateHz: r.sample_rate_hz,
    ...(r.samples ? { samples: r.samples } : {}),
    job: r.job_id
      ? { id: r.job_id, state: r.state, cycle: r.cycle, attempt: r.attempt, modelVersion: r.model_version, lastError: r.last_error }
      : null,
    result:
      r.score === null
        ? null
        : { score: r.score, decision: r.decision, reason: r.reason, completedAt: r.completed_at!.toISOString() },
  };
}

@Injectable()
export class InspectionsService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(JobsRepository) private readonly jobs: JobsRepository,
    @Inject(AnalyzerClient) private readonly analyzer: Pick<AnalyzerClient, "status">,
  ) {}

  async list(user: AuthUser, q: ListQuery) {
    const params: unknown[] = [user.tenantId, this.config.modelVersion];
    const where = ["i.tenant_id = $1"];
    const add = (sql: string, v: unknown) => {
      params.push(v);
      where.push(sql.replace("?", `$${params.length}`));
    };
    if (q.deviceId) add("d.external_id = ?", q.deviceId);
    if (q.state) add(`j.state = ?::"JobState"`, q.state);
    if (q.decision) add(`r.decision = ?::"Decision"`, q.decision);
    if (q.from) add("i.received_at >= ?", q.from);
    if (q.to) add("i.received_at < ?", q.to);
    if (q.cursor) {
      params.push(q.cursor.receivedAt, q.cursor.id);
      where.push(`(i.received_at, i.id) < ($${params.length - 1}, $${params.length}::uuid)`);
    }
    params.push(q.limit + 1);
    const { rows } = await this.db.pool.query<Row>(
      `${selectInspections()} WHERE ${where.join(" AND ")} ORDER BY i.received_at DESC, i.id DESC LIMIT $${params.length}`,
      params,
    );
    const page = rows.slice(0, q.limit);
    const last = page[page.length - 1];
    return {
      items: page.map(toItem),
      nextCursor: rows.length > q.limit && last ? encodeCursor(last.received_at, last.id) : null,
    };
  }

  async detail(user: AuthUser, id: string) {
    const { rows } = await this.db.pool.query<Row>(
      `${selectInspections(true)} WHERE i.tenant_id = $1 AND i.id = $3`,
      [user.tenantId, this.config.modelVersion, id],
    );
    if (!rows[0]) throw notFound();
    return toItem(rows[0]);
  }

  async events(user: AuthUser, id: string) {
    // 이력이 없는 검사와 접근할 수 없는 검사를 구분한다.
    const { rows } = await this.db.pool.query<{
      seq: number | null; cycle: number; attempt: number; from_state: string | null; to_state: string; code: string;
      created_at: Date; actor_user_id: string | null; request_id: string | null;
    }>(
      `SELECT e.seq, e.cycle, e.attempt, e.from_state, e.to_state, e.code, e.created_at, e.actor_user_id, e.request_id
         FROM inspections i
         LEFT JOIN analysis_jobs j ON j.inspection_id = i.id AND j.model_version = $3
         LEFT JOIN job_events e ON e.job_id = j.id
        WHERE i.tenant_id = $1 AND i.id = $2
        ORDER BY e.seq ASC`,
      [user.tenantId, id, this.config.modelVersion],
    );
    if (!rows[0]) throw notFound();
    if (rows[0].seq === null) return { items: [] };
    return {
      items: rows.map((e) => ({
        seq: e.seq, cycle: e.cycle, attempt: e.attempt, fromState: e.from_state, toState: e.to_state, code: e.code,
        createdAt: e.created_at.toISOString(), actorUserId: e.actor_user_id, requestId: e.request_id,
      })),
    };
  }

  /** 404(고객사 범위) → 403(역할) → 409(상태·회차) 순서. */
  async retry(user: AuthUser, id: string, expectedCycle: number, requestId: string) {
    const { rowCount } = await this.db.pool.query(
      "SELECT 1 FROM inspections WHERE tenant_id = $1 AND id = $2",
      [user.tenantId, id],
    );
    if (!rowCount) throw notFound();
    if (user.role !== "OPERATOR") throw forbidden();
    const out = await this.jobs.manualRetry(id, expectedCycle, user.id, requestId);
    if (!out) throw notRetryable();
    return out;
  }

  async summary(user: AuthUser) {
    const { rows } = await this.db.pool.query<{
      total: string; pending: string; succeeded: string; failed: string; review: string; as_of: Date;
    }>(
      `SELECT count(*) AS total,
              count(*) FILTER (WHERE j.state IN ('QUEUED', 'RUNNING', 'RETRY_WAIT')) AS pending,
              count(*) FILTER (WHERE j.state = 'SUCCEEDED') AS succeeded,
              count(*) FILTER (WHERE j.state = 'FAILED') AS failed,
              count(*) FILTER (WHERE j.state = 'SUCCEEDED' AND r.decision = 'REVIEW') AS review,
              iidp_now() AS as_of
         FROM inspections i
         JOIN analysis_jobs j ON j.inspection_id = i.id AND j.model_version = $2
         LEFT JOIN analysis_results r ON r.job_id = j.id
        WHERE i.tenant_id = $1`,
      [user.tenantId, this.config.modelVersion],
    );
    const r = rows[0];
    return {
      total: Number(r.total), pending: Number(r.pending), succeeded: Number(r.succeeded), failed: Number(r.failed),
      review: Number(r.review), analyzerStatus: this.analyzer.status, asOf: r.as_of.toISOString(),
    };
  }
}
