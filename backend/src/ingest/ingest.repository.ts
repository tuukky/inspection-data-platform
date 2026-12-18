// 접수 트랜잭션: 원본 + 첫 작업 + QUEUED 이벤트를 함께 커밋한 뒤에야 ACK를 쓴다.
// 중복은 INSERT ... ON CONFLICT DO NOTHING RETURNING 다음에 *별도* SELECT로 확인한다.
// 그래야 동시에 커밋된 다른 트랜잭션의 행을 볼 수 있다.
import { createHash, timingSafeEqual } from "node:crypto";
import type pg from "pg";
import type { Db } from "../db.js";
import type { InspectionFrame } from "./protocol.js";

export interface DeviceIdentity {
  id: string;
  tenantId: string;
  externalId: string;
}

export type IngestOutcome =
  | { status: "ACCEPTED"; inspectionId: string; jobId: string }
  | { status: "DUPLICATE"; inspectionId: string }
  | { status: "ID_CONFLICT"; inspectionId: string };

const sha256 = (s: string) => createHash("sha256").update(s, "utf8").digest();
const DUMMY_HASH = sha256("iidp-dummy-device-key");

export class IngestRepository {
  constructor(
    protected readonly db: Db,
    protected readonly modelVersion: string,
  ) {}

  /** 없는 장비, 비활성 장비, 잘못된 키 모두 같은 null. */
  async authenticate(externalId: string, key: string): Promise<DeviceIdentity | null> {
    const { rows } = await this.db.pool.query<{ id: string; tenant_id: string; key_hash: string; enabled: boolean }>(
      "SELECT id, tenant_id, key_hash, enabled FROM devices WHERE external_id = $1",
      [externalId],
    );
    const row = rows[0];
    const expected = row ? Buffer.from(row.key_hash, "hex") : DUMMY_HASH;
    const match = timingSafeEqual(sha256(key), expected);
    if (!row || !row.enabled || !match) return null;
    return { id: row.id, tenantId: row.tenant_id, externalId };
  }

  async ingest(device: DeviceIdentity, f: InspectionFrame, hash: string): Promise<IngestOutcome> {
    return this.db.tx(async (c) => {
      const inserted = await c.query<{ id: string }>(
        `INSERT INTO inspections
           (tenant_id, device_id, message_id, payload_hash, asset_code, observed_at, sample_rate_hz, samples)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::integer[])
         ON CONFLICT (device_id, message_id) DO NOTHING
         RETURNING id`,
        [device.tenantId, device.id, f.messageId, hash, f.assetCode, f.observedAt, f.sampleRateHz, f.samples],
      );
      if (inserted.rows[0]) {
        const inspectionId = inserted.rows[0].id;
        await this.afterInspectionInsert(c);
        const job = await c.query<{ id: string }>(
          `WITH j AS (
             INSERT INTO analysis_jobs (inspection_id, model_version, state, cycle, attempt, event_seq, available_at)
             VALUES ($1, $2, 'QUEUED', 1, 0, 1, iidp_now())
             RETURNING id)
           INSERT INTO job_events (job_id, seq, cycle, from_state, to_state, attempt, code)
           SELECT id, 1, 1, NULL, 'QUEUED', 0, 'ACCEPTED' FROM j
           RETURNING job_id AS id`,
          [inspectionId, this.modelVersion],
        );
        return { status: "ACCEPTED" as const, inspectionId, jobId: job.rows[0].id };
      }
      const existing = await c.query<{ id: string; payload_hash: string }>(
        "SELECT id, payload_hash FROM inspections WHERE device_id = $1 AND message_id = $2",
        [device.id, f.messageId],
      );
      const row = existing.rows[0];
      if (!row) throw new Error("ON CONFLICT 뒤에 충돌한 행이 보이지 않음");
      return row.payload_hash === hash
        ? { status: "DUPLICATE" as const, inspectionId: row.id }
        : { status: "ID_CONFLICT" as const, inspectionId: row.id };
    });
  }

  /** 테스트용 연결점 (T12): 통합 테스트가 오버라이드해 트랜잭션 중간에 실패시킨다. 운영에서는 아무것도 안 함. */
  protected async afterInspectionInsert(_c: pg.PoolClient): Promise<void> {}
}
