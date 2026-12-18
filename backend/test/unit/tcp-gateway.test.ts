// 메모리 저장소(DB 없음)를 쓰는 게이트웨이에 실제 소켓으로 접속해 검사.
import type { DeviceIdentity, IngestOutcome, IngestRepository } from "../../src/ingest/ingest.repository.js";
import type { InspectionFrame } from "../../src/ingest/protocol.js";
import { MAX_FRAME_BYTES } from "../../src/ingest/framer.js";
import { TcpGateway } from "../../src/ingest/tcp-gateway.js";
import { LineClient } from "../support/tcp-client.js";
import { fixture } from "../support/fixtures.js";

process.env.LOG_SILENT = "1";
const KEY = "k".repeat(64);

class MemoryRepo {
  rows = new Map<string, { id: string; hash: string }>();
  failNext = false;
  delayMs = 0;
  calls = 0;
  async authenticate(externalId: string, key: string): Promise<DeviceIdentity | null> {
    return externalId === "dev-a1" && key === KEY ? { id: "dev-uuid", tenantId: "t", externalId } : null;
  }
  async ingest(_d: DeviceIdentity, f: InspectionFrame, hash: string): Promise<IngestOutcome> {
    this.calls++;
    if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs));
    if (this.failNext) {
      this.failNext = false;
      throw new Error("DB 중단");
    }
    const prev = this.rows.get(f.messageId);
    if (prev) return { status: prev.hash === hash ? "DUPLICATE" : "ID_CONFLICT", inspectionId: prev.id };
    const id = `insp-${this.rows.size + 1}`;
    this.rows.set(f.messageId, { id, hash });
    return { status: "ACCEPTED", inspectionId: id, jobId: `job-${id}` };
  }
}

let repo: MemoryRepo;
let gw: TcpGateway;
let port: number;
const clients: LineClient[] = [];

beforeEach(async () => {
  repo = new MemoryRepo();
  gw = new TcpGateway(repo as unknown as IngestRepository, { authMs: 300, idleMs: 2000, partialMs: 300 });
  port = await gw.listen(0, "127.0.0.1");
});
afterEach(async () => {
  for (const c of clients.splice(0)) c.close();
  await gw.close(100);
});

async function ready(): Promise<LineClient> {
  const c = await LineClient.connect(port);
  clients.push(c);
  c.send({ type: "hello", version: 1, deviceId: "dev-a1", key: KEY });
  expect(await c.next(1)).toEqual({ type: "ready", version: 1 });
  return c;
}

const spike = () => fixture("spike").frame;
const withId = (n: number) => ({ ...spike(), messageId: `11111111-1111-4111-8111-${String(n).padStart(12, "0")}` });

describe("인증", () => {
  it("잘못된 키는 AUTH_FAILED 후 연결 종료", async () => {
    const c = await LineClient.connect(port);
    clients.push(c);
    c.send({ type: "hello", version: 1, deviceId: "dev-a1", key: "x".repeat(64) });
    expect(await c.next(1)).toEqual({ type: "error", code: "AUTH_FAILED", messageId: null, retryable: false });
    await c.waitFor(() => c.closed);
  });

  it("없는 장비에도 같은 AUTH_FAILED", async () => {
    const c = await LineClient.connect(port);
    clients.push(c);
    c.send({ type: "hello", version: 1, deviceId: "nobody", key: KEY });
    expect((await c.next(1)).code).toBe("AUTH_FAILED");
  });

  it("hello 전에 온 검사 신호는 거부", async () => {
    const c = await LineClient.connect(port);
    clients.push(c);
    c.send(spike());
    expect((await c.next(1)).code).toBe("AUTH_FAILED");
    expect(repo.calls).toBe(0);
  });

  it("제한 시간 안에 hello가 없으면 연결 종료", async () => {
    const c = await LineClient.connect(port);
    clients.push(c);
    await c.waitFor(() => c.closed, 2000);
    expect(c.lines).toEqual([]);
  });

  it("두 번째 hello에는 INVALID_INPUT, 연결은 유지", async () => {
    const c = await ready();
    c.send({ type: "hello", version: 1, deviceId: "dev-a1", key: KEY });
    expect((await c.next(2)).code).toBe("INVALID_INPUT");
    c.send(spike());
    expect((await c.next(3)).status).toBe("ACCEPTED");
  });
});

describe("프레임 처리 (T03, T16)", () => {
  it("한 바이트씩 보낸 프레임과 한 번에 보낸 프레임 2개에 각각 응답", async () => {
    const c = await ready();
    const line = JSON.stringify(withId(1)) + "\n";
    for (const ch of line) c.write(ch);
    expect(await c.next(2)).toMatchObject({ type: "ack", status: "ACCEPTED", messageId: withId(1).messageId });
    c.write(JSON.stringify(withId(2)) + "\n" + JSON.stringify(withId(3)) + "\r\n");
    await c.next(4);
    expect(c.lines.slice(2).map((l) => [l.messageId, l.status])).toEqual([
      [withId(2).messageId, "ACCEPTED"],
      [withId(3).messageId, "ACCEPTED"],
    ]);
    expect(repo.calls).toBe(3);
  });

  it("공백으로 채운 65,536바이트 프레임은 받음", async () => {
    const c = await ready();
    const json = JSON.stringify(withId(4));
    c.write(json + " ".repeat(MAX_FRAME_BYTES - Buffer.byteLength(json)) + "\n");
    expect((await c.next(2)).status).toBe("ACCEPTED");
  });

  it("65,537바이트 프레임은 FRAME_TOO_LARGE 후 연결 종료, 아무것도 저장 안 함", async () => {
    const c = await ready();
    const json = JSON.stringify(withId(5));
    c.write(json + " ".repeat(MAX_FRAME_BYTES + 1 - Buffer.byteLength(json)) + "\n");
    expect(await c.next(2)).toEqual({ type: "error", code: "FRAME_TOO_LARGE", messageId: null, retryable: false });
    await c.waitFor(() => c.closed);
    expect(repo.calls).toBe(0);
  });

  it("상대가 연결을 끝내면 끝나지 않은 프레임은 버림", async () => {
    const c = await ready();
    c.socket.end(JSON.stringify(withId(6)));
    await c.waitFor(() => c.closed);
    expect(repo.calls).toBe(0);
  });

  it("끝나지 않은 프레임에서 멈춘 연결은 닫음", async () => {
    const c = await ready();
    c.write('{"type":"inspection"');
    await c.waitFor(() => c.closed, 2000);
    expect(repo.calls).toBe(0);
  });
});

describe("검증 오류에도 연결 유지 (T06, T16, T17)", () => {
  it.each([
    ["잘못된 JSON", "{nope}", "INVALID_FRAME", null],
    ["빈 줄", "", "INVALID_FRAME", null],
    ["중복 키", '{"type":"inspection","type":"inspection"}', "INVALID_FRAME", null],
    ["객체가 아님", "[1,2]", "INVALID_INPUT", null],
    ["빈 샘플", JSON.stringify({ ...withId(7), samples: [] }), "INVALID_INPUT", withId(7).messageId],
    ["잘못된 날짜", JSON.stringify({ ...withId(8), observedAt: "2026-02-30T00:00:00.000Z" }), "INVALID_INPUT", withId(8).messageId],
  ])("%s -> %s", async (_name, line, code, messageId) => {
    const c = await ready();
    c.write(line + "\n");
    expect(await c.next(2)).toEqual({ type: "error", code, messageId, retryable: false });
    c.send(withId(9));
    expect((await c.next(3)).status).toBe("ACCEPTED");
    expect(repo.calls).toBe(1);
  });

  it("잘못된 UTF-8은 INVALID_FRAME", async () => {
    const c = await ready();
    c.write(Buffer.from([0x7b, 0xff, 0x7d, 0x0a]));
    expect((await c.next(2)).code).toBe("INVALID_FRAME");
  });
});

describe("중복과 실패", () => {
  it("같은 내용은 처음 ID로 DUPLICATE, 바뀐 내용은 ID_CONFLICT (T05)", async () => {
    const c = await ready();
    c.send(fixture("spike").frame);
    const first = await c.next(2);
    c.send(fixture("spike").frame);
    expect(await c.next(3)).toEqual({ ...first, status: "DUPLICATE" });
    c.send(fixture("conflict").frame);
    expect(await c.next(4)).toEqual({
      type: "error", code: "ID_CONFLICT", messageId: "11111111-1111-4111-8111-111111111111", retryable: false,
    });
  });

  it("저장에 실패하면 ACK하지 않고 재시도 가능으로 표시", async () => {
    const c = await ready();
    repo.failNext = true;
    c.send(withId(10));
    expect(await c.next(2)).toEqual({ type: "error", code: "TEMPORARY_FAILURE", messageId: withId(10).messageId, retryable: true });
    c.send(withId(10));
    expect((await c.next(3)).status).toBe("ACCEPTED");
  });

  it("한 연결의 프레임은 엄격히 순서대로 처리", async () => {
    const c = await ready();
    repo.delayMs = 30;
    c.write([1, 2, 3, 4, 5].map((n) => JSON.stringify(withId(100 + n))).join("\n") + "\n");
    await c.next(6);
    expect(c.lines.slice(1).map((l) => l.messageId)).toEqual([1, 2, 3, 4, 5].map((n) => withId(100 + n).messageId));
  });
});
