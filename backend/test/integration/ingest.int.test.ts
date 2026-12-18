// 실제 TCP 게이트웨이를 거쳐 실제 PostgreSQL로 T04, T05, T06, T12, T16, T17 검사.
import { randomUUID } from "node:crypto";
import type pg from "pg";
import type { Runtime } from "../../src/app.js";
import type { Db } from "../../src/db.js";
import { IngestRepository, type DeviceIdentity } from "../../src/ingest/ingest.repository.js";
import { TcpGateway } from "../../src/ingest/tcp-gateway.js";
import { MAX_FRAME_BYTES } from "../../src/ingest/framer.js";
import { LineClient } from "../support/tcp-client.js";
import {
  NO_VIOLATIONS, createTenant, device, frame, invariantViolations, jobOf, openDb, startRuntime, waitFor, type TestTenant,
} from "../support/int.js";

let rt: Runtime;
let db: Db;
let a: TestTenant;
let b: TestTenant;
const clients: LineClient[] = [];
const track = (c: LineClient) => (clients.push(c), c);

const count = async (sql: string, params: unknown[]) => Number((await db.pool.query<{ n: string }>(sql, params)).rows[0].n);
const rowsFor = (t: TestTenant) =>
  count("SELECT count(*) AS n FROM inspections WHERE device_id = $1", [t.deviceUuid]);

beforeAll(async () => {
  db = openDb();
  a = await createTenant(db, "ia");
  b = await createTenant(db, "ib");
  rt = await startRuntime();
});
afterAll(async () => {
  for (const c of clients) c.close();
  await rt.shutdown();
  expect(await invariantViolations(db)).toEqual(NO_VIOLATIONS);
  await db.close();
});

it("T04: 동시 연결 10개로 같은 메시지 → ACCEPTED 1, DUPLICATE 9, 원본·작업·결과 각 1개", async () => {
  const conns = await Promise.all(Array.from({ length: 10 }, async () => track(await device(rt.tcpPort, a))));
  const f = frame([0, 1, -1, 0, 1, 0, 0, 12]);
  // 모두 준비됨, 장벽 해제
  for (const c of conns) c.send(f);
  const acks = await Promise.all(conns.map((c) => c.next(2)));
  const statuses = acks.map((x) => x.status).sort();
  expect(statuses).toEqual(["ACCEPTED", ...Array(9).fill("DUPLICATE")]);
  expect(new Set(acks.map((x) => x.inspectionId)).size).toBe(1);
  const id = acks[0].inspectionId as string;
  expect(await count("SELECT count(*) AS n FROM inspections WHERE device_id = $1 AND message_id = $2", [a.deviceUuid, f.messageId])).toBe(1);
  expect(await count("SELECT count(*) AS n FROM analysis_jobs WHERE inspection_id = $1", [id])).toBe(1);
  await waitFor(async () => (await jobOf(db, id)).state === "SUCCEEDED", 20_000);
  expect(await count("SELECT count(*) AS n FROM analysis_results r JOIN analysis_jobs j ON j.id = r.job_id WHERE j.inspection_id = $1", [id])).toBe(1);
});

it("T05: 같은 ID에 샘플 하나만 바꿈 → ID_CONFLICT, 원본·결과 변경 없음", async () => {
  const c = track(await device(rt.tcpPort, a));
  const f = frame([0, 1, -1, 0, 1, 0, 0, 2]);
  c.send(f);
  const ack = await c.next(2);
  const id = ack.inspectionId as string;
  await waitFor(async () => (await jobOf(db, id)).state === "SUCCEEDED", 20_000);
  const before = (await db.pool.query("SELECT payload_hash, samples FROM inspections WHERE id = $1", [id])).rows[0];
  const beforeResult = (await db.pool.query("SELECT r.* FROM analysis_results r JOIN analysis_jobs j ON j.id = r.job_id WHERE j.inspection_id = $1", [id])).rows;
  c.send({ ...f, samples: [0, 1, -1, 0, 1, 0, 0, 3] });
  expect(await c.next(3)).toEqual({ type: "error", code: "ID_CONFLICT", messageId: f.messageId, retryable: false });
  expect((await db.pool.query("SELECT payload_hash, samples FROM inspections WHERE id = $1", [id])).rows[0]).toEqual(before);
  expect((await db.pool.query("SELECT r.* FROM analysis_results r JOIN analysis_jobs j ON j.id = r.job_id WHERE j.inspection_id = $1", [id])).rows).toEqual(beforeResult);
});

it("T06/T16: 잘못된 키·과대 프레임·잘못된 JSON·빈 샘플·중복 키·잘못된 UTF-8은 아무것도 저장 안 함", async () => {
  const before = await rowsFor(a);
  const bad = track(await LineClient.connect(rt.tcpPort));
  bad.send({ type: "hello", version: 1, deviceId: a.deviceId, key: "f".repeat(64) });
  expect((await bad.next(1)).code).toBe("AUTH_FAILED");
  await bad.waitFor(() => bad.closed);

  const c = track(await device(rt.tcpPort, a));
  c.write("{not json\n");
  c.send({ ...frame(), samples: [] });
  c.write('{"type":"inspection","type":"inspection"}\n');
  c.write(Buffer.from([0x7b, 0xc3, 0x28, 0x7d, 0x0a]));
  c.write(JSON.stringify(frame()).slice(0, 40) + "\r\n");
  await c.next(6);
  expect(c.lines.slice(1).map((l) => l.code)).toEqual(["INVALID_FRAME", "INVALID_INPUT", "INVALID_FRAME", "INVALID_FRAME", "INVALID_FRAME"]);

  const ok = frame();
  const json = JSON.stringify(ok);
  c.write(json + " ".repeat(MAX_FRAME_BYTES - Buffer.byteLength(json)) + "\n");
  expect((await c.next(7)).status).toBe("ACCEPTED");

  const big = track(await device(rt.tcpPort, a));
  big.write(json + " ".repeat(MAX_FRAME_BYTES + 1 - Buffer.byteLength(json)) + "\n");
  expect((await big.next(2)).code).toBe("FRAME_TOO_LARGE");
  await big.waitFor(() => big.closed);

  const partial = track(await device(rt.tcpPort, a));
  partial.socket.end(JSON.stringify(frame()));
  await partial.waitFor(() => partial.closed);

  expect(await rowsFor(a)).toBe(before + 1);
});

it("T17: 두 장비의 같은 messageId는 서로 독립, 키 순서만 바꾸면 DUPLICATE, 잘못된 날짜는 거부", async () => {
  const id = randomUUID();
  const ca = track(await device(rt.tcpPort, a));
  const cb = track(await device(rt.tcpPort, b));
  ca.send(frame(undefined, id));
  cb.send(frame(undefined, id));
  const [x, y] = await Promise.all([ca.next(2), cb.next(2)]);
  expect([x.status, y.status]).toEqual(["ACCEPTED", "ACCEPTED"]);
  expect(x.inspectionId).not.toBe(y.inspectionId);
  const f = frame(undefined, id);
  ca.write(`{"samples":${JSON.stringify(f.samples)},"sampleRateHz":1000,"observedAt":"${f.observedAt}","assetCode":"PUMP-01","messageId":"${id.toUpperCase()}","version":1,"type":"inspection"}\n`);
  expect(await ca.next(3)).toMatchObject({ status: "DUPLICATE", inspectionId: x.inspectionId });
  for (const observedAt of ["2026-02-30T00:00:00.000Z", "2026-12-16T06:00:00Z", "2026-12-16T15:00:00.000+09:00"]) {
    ca.send({ ...frame(), observedAt });
  }
  await ca.next(6);
  expect(ca.lines.slice(3).map((l) => l.code)).toEqual(["INVALID_INPUT", "INVALID_INPUT", "INVALID_INPUT"]);
});

describe("T12", () => {
  class FailingRepo extends IngestRepository {
    protected override async afterInspectionInsert(_c: pg.PoolClient) {
      throw new Error("검사 원본 삽입 뒤 주입한 실패");
    }
  }
  class SlowAckRepo extends IngestRepository {
    committed: string[] = [];
    override async ingest(d: DeviceIdentity, f: Parameters<IngestRepository["ingest"]>[1], h: string) {
      const out = await super.ingest(d, f, h); // 여기서 커밋됨
      this.committed.push(f.messageId);
      await new Promise((r) => setTimeout(r, 300)); // ACK를 쓰기 전에 클라이언트가 끊음
      return out;
    }
  }

  it("트랜잭션 중간 실패 시 일부 행도, 성공 ACK도 남지 않음", async () => {
    const gw = new TcpGateway(new FailingRepo(db, "demo-peak-v1"));
    const port = await gw.listen(0, "127.0.0.1");
    const c = track(await device(port, a));
    const f = frame();
    c.send(f);
    expect(await c.next(2)).toEqual({ type: "error", code: "TEMPORARY_FAILURE", messageId: f.messageId, retryable: true });
    expect(await count("SELECT count(*) AS n FROM inspections WHERE device_id = $1 AND message_id = $2", [a.deviceUuid, f.messageId])).toBe(0);
    await gw.close(100);
    // 장애가 사라지면 같은 메시지를 다시 보낼 수 있음
    const ok = track(await device(rt.tcpPort, a));
    ok.send(f);
    expect((await ok.next(2)).status).toBe("ACCEPTED");
  });

  it("커밋 직후 연결이 끊겨도 재전송으로 복구: 같은 inspectionId", async () => {
    const repo = new SlowAckRepo(db, "demo-peak-v1");
    const gw = new TcpGateway(repo);
    const port = await gw.listen(0, "127.0.0.1");
    const c = track(await device(port, a));
    const f = frame();
    c.send(f);
    await waitFor(async () => repo.committed.includes(f.messageId), 5000, 10);
    c.close(); // ACK 전에
    const stored = await waitFor(
      async () => (await db.pool.query<{ id: string }>("SELECT id FROM inspections WHERE device_id = $1 AND message_id = $2", [a.deviceUuid, f.messageId])).rows[0],
      5000,
    );
    await gw.close(500);
    const again = track(await device(rt.tcpPort, a));
    again.send(f);
    expect(await again.next(2)).toMatchObject({ status: "DUPLICATE", inspectionId: stored.id });
  });
});
