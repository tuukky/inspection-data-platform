// @grpc/grpc-js를 통한 실제 protobuf 직렬화 (keepCase, defaults=false, enums=String).
import * as grpc from "@grpc/grpc-js";
import { AnalyzerClient, validateAnalyzeResponse } from "../../src/analyzer.js";
import { FakeAnalyzer } from "../support/fake-analyzer.js";

const input = (samples: number[]) => ({
  jobId: "job-1", inspectionId: "insp-1", modelVersion: "demo-peak-v1", samples, sampleRateHz: 1000,
});
const BASE = [0, 1, -1, 0, 1, 0, 0];

let fake: FakeAnalyzer;
let client: AnalyzerClient;
beforeAll(async () => {
  fake = new FakeAnalyzer();
  client = new AnalyzerClient(await fake.start());
});
afterAll(async () => {
  client.close();
  await fake.stop();
});
beforeEach(() => {
  fake.behaviour = { kind: "reply", build: FakeAnalyzer.rule };
  fake.calls = [];
});

describe("직렬화 왕복 (T02, T08)", () => {
  it("요청의 snake_case 필드와 음수 sint32 샘플을 유지", async () => {
    await client.analyze(input([...BASE, -12]));
    expect(fake.calls[0]).toEqual({
      job_id: "job-1", inspection_id: "insp-1", model_version: "demo-peak-v1",
      samples: [...BASE, -12], sample_rate_hz: 1000,
    });
  });

  it.each([
    [[...BASE, 2], 0.125, "NORMAL"],
    [[...BASE, 12], 0.75, "REVIEW"],
    [[...BASE, -12], 0.75, "REVIEW"],
    [[0, 0, 0, 0, 0, 0, 0, 0], 0, "NORMAL"],
  ])("%j -> %d %s", async (samples, score, decision) => {
    const out = await client.analyze(input(samples));
    expect(out).toMatchObject({ ok: true, result: { score, decision } });
  });

  it("명시적으로 설정한 0점은 값이 있는 것으로 처리", async () => {
    fake.behaviour = { kind: "reply", build: (r) => ({ ...FakeAnalyzer.rule(r), score: 0 }) };
    expect(await client.analyze(input([0, 0, 0, 0, 0, 0, 0, 0]))).toMatchObject({ ok: true, result: { score: 0 } });
  });

  it("score가 없으면 0이 아니라 INVALID_RESPONSE", async () => {
    fake.behaviour = {
      kind: "reply",
      build: (r) => {
        const { score: _s, ...rest } = FakeAnalyzer.rule(r);
        return rest;
      },
    };
    expect(await client.analyze(input([0, 0, 0, 0, 0, 0, 0, 0]))).toMatchObject({ ok: false, code: "INVALID_RESPONSE", retryable: false });
  });

  it.each([
    ["wrong job id", { job_id: "other" }],
    ["wrong version", { model_version: "demo-peak-v2" }],
    ["NaN score", { score: NaN }],
    ["Infinity score", { score: Infinity }],
    ["score above 1", { score: 1.5 }],
    ["unspecified decision", { decision: "DECISION_UNSPECIFIED" }],
    ["decision/score mismatch", { decision: "NORMAL" }],
    ["reason mismatch", { reason: "BELOW_THRESHOLD" }],
  ])("%s -> INVALID_RESPONSE", async (_n, patch) => {
    fake.behaviour = { kind: "reply", build: (r) => ({ ...FakeAnalyzer.rule(r), ...patch }) };
    expect(await client.analyze(input([...BASE, 12]))).toMatchObject({ ok: false, code: "INVALID_RESPONSE" });
  });
});

describe("오류 분류 (T08)", () => {
  it("DEADLINE_EXCEEDED는 재시도 가능", async () => {
    fake.behaviour = { kind: "delay", ms: 400 };
    expect(await client.analyze(input([...BASE, 2]), 100)).toMatchObject({ ok: false, code: "DEADLINE_EXCEEDED", retryable: true });
  });
  it("UNAVAILABLE은 재시도 가능", async () => {
    fake.behaviour = { kind: "error", code: grpc.status.UNAVAILABLE };
    expect(await client.analyze(input([...BASE, 2]))).toMatchObject({ ok: false, code: "UNAVAILABLE", retryable: true });
  });
  it("INVALID_ARGUMENT는 영구 실패", async () => {
    fake.behaviour = { kind: "error", code: grpc.status.INVALID_ARGUMENT };
    expect(await client.analyze(input([...BASE, 2]))).toMatchObject({ ok: false, code: "INVALID_ARGUMENT", retryable: false });
  });
  it("꺼진 서버는 UNAVAILABLE", async () => {
    const dead = new AnalyzerClient("127.0.0.1:1");
    expect(await dead.analyze(input([...BASE, 2]))).toMatchObject({ ok: false, code: "UNAVAILABLE", retryable: true });
    dead.close();
  });
});

describe("health", () => {
  it("첫 SERVING 응답 전에는 degraded, 이후 ready", async () => {
    let t = 1_000_000;
    const c = new AnalyzerClient(`127.0.0.1:${fake.port}`, () => t);
    expect(c.status).toBe("degraded");
    expect(await c.checkHealth()).toBe(true);
    expect(c.status).toBe("ready");
    t += 5001;
    expect(c.status).toBe("degraded");
    fake.healthStatus = 2; // NOT_SERVING (서비스 불가)
    expect(await c.checkHealth()).toBe(false);
    fake.healthStatus = 1;
    c.close();
  });
});

describe("validateAnalyzeResponse", () => {
  const ok = { job_id: "j", model_version: "v", score: 0.75, decision: "REVIEW", reason: "PEAK_AT_OR_ABOVE_THRESHOLD" };
  it("일관된 응답은 받아들임", () =>
    expect(validateAnalyzeResponse({ jobId: "j", modelVersion: "v" }, ok)).toEqual({ score: 0.75, decision: "REVIEW", reason: "PEAK_AT_OR_ABOVE_THRESHOLD" }));
  it("null과 객체가 아닌 값은 거부", () => {
    expect(validateAnalyzeResponse({ jobId: "j", modelVersion: "v" }, null)).toBeNull();
    expect(validateAnalyzeResponse({ jobId: "j", modelVersion: "v" }, "x")).toBeNull();
  });
  it("문자열 score는 거부", () =>
    expect(validateAnalyzeResponse({ jobId: "j", modelVersion: "v" }, { ...ok, score: "0.75" })).toBeNull());
});
