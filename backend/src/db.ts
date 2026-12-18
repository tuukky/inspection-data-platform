// 공유 pg 풀(핵심 경로의 직접 SQL) + 같은 풀 위의 Prisma 클라이언트.
import pg from "pg";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "./generated/prisma/client.js";

export const LOCK_TIMEOUT_MS = 750;
export const STATEMENT_TIMEOUT_MS = 1500;
export const TX_DEADLINE_MS = 2000;
export const POOL_WAIT_MS = 1000;

// int4[]는 이미 number[]로, timestamptz는 Date로 돌아온다.
export type Queryable = Pick<pg.PoolClient, "query">;

export class TxTimeoutError extends Error {
  constructor() {
    super("트랜잭션 기한 초과");
  }
}

export class Db {
  readonly pool: pg.Pool;
  readonly prisma: PrismaClient;

  constructor(connectionString: string, max = 10) {
    this.pool = new pg.Pool({
      connectionString,
      max,
      connectionTimeoutMillis: POOL_WAIT_MS,
      statement_timeout: STATEMENT_TIMEOUT_MS,
      lock_timeout: LOCK_TIMEOUT_MS,
      idle_in_transaction_session_timeout: 5000,
      application_name: "iidp-app",
    } as pg.PoolConfig);
    // 끊긴 연결 때문에 프로세스가 죽으면 안 된다. 다음 쿼리가 오류를 알린다.
    this.pool.on("error", () => undefined);
    this.prisma = new PrismaClient({ adapter: new PrismaPg(this.pool) });
  }

  /**
   * 전체 기한이 정해진 READ COMMITTED 트랜잭션. 기한을 넘기면 연결을 파기하므로(서버가 롤백),
   * 호출자는 커밋되지 않은 쓰기를 성공으로 보지 않는다.
   */
  async tx<T>(fn: (c: pg.PoolClient) => Promise<T>, deadlineMs = TX_DEADLINE_MS): Promise<T> {
    const client = await this.pool.connect();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      client.release(new TxTimeoutError()); // 소켓을 파기함
    }, deadlineMs);
    try {
      await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
      const out = await fn(client);
      await client.query("COMMIT");
      if (timedOut) throw new TxTimeoutError();
      return out;
    } catch (err) {
      if (!timedOut) await client.query("ROLLBACK").catch(() => undefined);
      throw timedOut ? new TxTimeoutError() : err;
    } finally {
      clearTimeout(timer);
      if (!timedOut) client.release();
    }
  }

  async close(): Promise<void> {
    await this.prisma.$disconnect().catch(() => undefined);
    await this.pool.end().catch(() => undefined);
  }
}

export const EXPECTED_MIGRATIONS = ["001_base_schema", "002_job_indexes_and_constraints"];

/** ready = DB 응답, 필요한 마이그레이션 적용, HTTP·TCP 리스너 동작. 분석기는 필요 없다. */
export class Readiness {
  httpListening = false;

  constructor(
    private readonly db: Db,
    private readonly tcpListening: () => boolean,
  ) {}

  async check(): Promise<boolean> {
    if (!this.httpListening || !this.tcpListening()) return false;
    try {
      const { rows } = await this.db.pool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM _prisma_migrations
          WHERE migration_name = ANY($1) AND finished_at IS NOT NULL AND rolled_back_at IS NULL`,
        [EXPECTED_MIGRATIONS],
      );
      return rows[0]?.n === EXPECTED_MIGRATIONS.length;
    } catch {
      return false;
    }
  }
}
