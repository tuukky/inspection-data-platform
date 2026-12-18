import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import { findUp } from "./common/find-up.js";

export const PROTO_REL = "analysis.proto";
export const LOADER_OPTIONS: protoLoader.Options = {
  keepCase: true,
  defaults: false,
  enums: String,
  longs: Number,
  oneofs: true,
};
export const CHANNEL_OPTIONS: grpc.ChannelOptions = {
  "grpc.enable_retries": 0, // 재시도는 워커가 담당한다
  "grpc.initial_reconnect_backoff_ms": 500,
  "grpc.max_reconnect_backoff_ms": 2000,
  "grpc.min_reconnect_backoff_ms": 500,
};
export const RPC_DEADLINE_MS = 3000;
export const RETRYABLE = new Set(["UNAVAILABLE", "DEADLINE_EXCEEDED"]);

export function protoRoot(): string {
  const env = process.env.PROTO_DIR;
  if (env) return env;
  const file = findUp([`proto/${PROTO_REL}`, `contracts/${PROTO_REL}`]);
  if (!file) throw new Error("analysis.proto를 찾을 수 없음 (PROTO_DIR 설정 필요)");
  return file.slice(0, file.length - PROTO_REL.length - 1);
}

export function loadAnalyzerPackage(root = protoRoot()) {
  const def = protoLoader.loadSync(PROTO_REL, { ...LOADER_OPTIONS, includeDirs: [root] });
  return grpc.loadPackageDefinition(def) as unknown as {
    inspection: { v1: { Analyzer: grpc.ServiceClientConstructor & { service: grpc.ServiceDefinition } } };
  };
}

export interface AnalyzeInput {
  jobId: string;
  inspectionId: string;
  modelVersion: string;
  samples: number[];
  sampleRateHz: number;
}

export type AnalyzeOutcome =
  | { ok: true; result: ValidResult; durationMs: number }
  | { ok: false; code: string; retryable: boolean; durationMs: number };

// grpc.health.v1 메시지는 아주 작으므로 .proto를 하나 더 두지 않고 직접 인코딩한다.
const encodeHealthRequest = (req: { service: string }) => {
  const s = Buffer.from(req.service, "utf8");
  return s.length ? Buffer.concat([Buffer.from([0x0a, s.length]), s]) : Buffer.alloc(0);
};
const decodeHealthResponse = (buf: Buffer) => {
  let status = 0;
  for (let i = 0; i < buf.length; ) {
    const tag = buf[i++];
    let v = 0;
    let shift = 0;
    while (i < buf.length) {
      const b = buf[i++];
      v |= (b & 0x7f) << shift;
      shift += 7;
      if (!(b & 0x80)) break;
    }
    if (tag === 0x08) status = v;
  }
  return { status };
};
const HealthClient = grpc.makeGenericClientConstructor(
  {
    Check: {
      path: "/grpc.health.v1.Health/Check",
      requestStream: false,
      responseStream: false,
      requestSerialize: encodeHealthRequest,
      requestDeserialize: () => ({ service: "" }),
      responseSerialize: () => Buffer.alloc(0),
      responseDeserialize: decodeHealthResponse,
    },
  },
  "Health",
);
export const HEALTH_SERVING = 1;

export class AnalyzerClient {
  private readonly client: grpc.Client & Record<string, Function>;
  private readonly health: grpc.Client & Record<string, Function>;
  private readonly channel: grpc.Channel;
  private lastServingAt = 0;
  private timer?: NodeJS.Timeout;

  constructor(
    readonly address: string,
    private readonly now: () => number = Date.now,
  ) {
    const pkg = loadAnalyzerPackage();
    const creds = grpc.credentials.createInsecure();
    // Analyze와 Health가 채널 하나를 공유한다. 그래야 SERVING 응답이 다음 Analyze 호출이 쓸 바로 그 연결이
    // 살아 있음을 보장한다 (채널이 따로면 분석기 재시작 뒤 Analyze 채널이 아직 재연결 대기 중인데도
    // health는 ready가 될 수 있었음).
    this.channel = new grpc.Channel(address, creds, CHANNEL_OPTIONS);
    const shared = { channelOverride: this.channel };
    this.client = new pkg.inspection.v1.Analyzer(address, creds, shared) as never;
    this.health = new HealthClient(address, creds, shared) as never;
  }

  analyze(input: AnalyzeInput, deadlineMs = RPC_DEADLINE_MS): Promise<AnalyzeOutcome> {
    const started = performance.now();
    const elapsed = () => Math.round((performance.now() - started) * 100) / 100;
    const req = {
      job_id: input.jobId,
      inspection_id: input.inspectionId,
      model_version: input.modelVersion,
      samples: input.samples,
      sample_rate_hz: input.sampleRateHz,
    };
    return new Promise((resolve) => {
      this.client.Analyze(req, { deadline: Date.now() + deadlineMs }, (err: grpc.ServiceError | null, res: unknown) => {
        if (err) {
          const code = grpc.status[err.code] ?? "UNKNOWN";
          return resolve({ ok: false, code, retryable: RETRYABLE.has(code), durationMs: elapsed() });
        }
        const result = validateAnalyzeResponse(input, res);
        if (!result) return resolve({ ok: false, code: "INVALID_RESPONSE", retryable: false, durationMs: elapsed() });
        resolve({ ok: true, result, durationMs: elapsed() });
      });
    });
  }

  /** health 확인 1회 (기한 1초). SERVING일 때만 true. */
  checkHealth(deadlineMs = 1000): Promise<boolean> {
    return new Promise((resolve) => {
      this.health.Check(
        { service: "inspection.v1.Analyzer" },
        { deadline: Date.now() + deadlineMs },
        (err: grpc.ServiceError | null, res: { status: number } | undefined) => {
          const ok = !err && res?.status === HEALTH_SERVING;
          if (ok) this.lastServingAt = this.now();
          resolve(ok);
        },
      );
    });
  }

  /** 2초마다 확인. 최근 5초 안에 SERVING 응답이 있었으면 'ready'. */
  startHealthMonitor(intervalMs = 2000): void {
    const tick = () => void this.checkHealth();
    tick();
    this.timer = setInterval(tick, intervalMs);
    this.timer.unref();
  }

  get status(): "ready" | "degraded" {
    return this.lastServingAt > 0 && this.now() - this.lastServingAt <= 5000 ? "ready" : "degraded";
  }

  close(): void {
    clearInterval(this.timer);
    this.client.close();
    this.health.close();
    this.channel.close();
  }
}

// 분석기 응답 검증. 하나라도 어긋나면 INVALID_RESPONSE이며 아무것도 저장하지 않는다.
export type DecisionName = "NORMAL" | "REVIEW";
export const THRESHOLD = 0.75;

export interface ValidResult {
  score: number;
  decision: DecisionName;
  reason: string;
}

export function validateAnalyzeResponse(
  expected: { jobId: string; modelVersion: string },
  res: unknown,
): ValidResult | null {
  if (typeof res !== "object" || res === null) return null;
  const r = res as Record<string, unknown>;
  if (r.job_id !== expected.jobId || r.model_version !== expected.modelVersion) return null;
  // 값의 참거짓이 아니라 존재 여부로 판단: 없는 score가 0이 되면 안 된다.
  if (!Object.prototype.hasOwnProperty.call(r, "score")) return null;
  const score = r.score;
  if (typeof score !== "number" || !Number.isFinite(score) || score < 0 || score > 1) return null;
  if (r.decision !== "NORMAL" && r.decision !== "REVIEW") return null;
  const review = score >= THRESHOLD;
  const want: [DecisionName, string] = review ? ["REVIEW", "PEAK_AT_OR_ABOVE_THRESHOLD"] : ["NORMAL", "BELOW_THRESHOLD"];
  if (r.decision !== want[0] || r.reason !== want[1]) return null;
  return { score, decision: r.decision, reason: r.reason };
}
