import * as grpc from "@grpc/grpc-js";
import { loadAnalyzerPackage } from "../../src/analyzer.js";

export type Behaviour =
  | { kind: "reply"; build: (req: Record<string, unknown>) => Record<string, unknown> }
  | { kind: "error"; code: grpc.status }
  | { kind: "delay"; ms: number };

const encodeHealth = (status: number) => Buffer.from([0x08, status]);

export class FakeAnalyzer {
  behaviour: Behaviour = { kind: "reply", build: FakeAnalyzer.rule };
  healthStatus = 1;
  calls: Record<string, unknown>[] = [];
  private server = new grpc.Server();
  port = 0;

  static rule(req: Record<string, unknown>): Record<string, unknown> {
    const samples = req.samples as number[];
    const score = Math.min(1, Math.max(...samples.map(Math.abs)) / 16);
    const review = score >= 0.75;
    return {
      job_id: req.job_id, model_version: req.model_version, score,
      decision: review ? "REVIEW" : "NORMAL", reason: review ? "PEAK_AT_OR_ABOVE_THRESHOLD" : "BELOW_THRESHOLD",
    };
  }

  async start(): Promise<string> {
    const pkg = loadAnalyzerPackage();
    this.server.addService(pkg.inspection.v1.Analyzer.service, {
      Analyze: (call: grpc.ServerUnaryCall<Record<string, unknown>, unknown>, cb: grpc.sendUnaryData<unknown>) => {
        this.calls.push(call.request);
        const b = this.behaviour;
        if (b.kind === "error") return cb({ code: b.code, details: "fake" } as grpc.ServiceError);
        if (b.kind === "delay") return void setTimeout(() => cb(null, FakeAnalyzer.rule(call.request)), b.ms);
        cb(null, b.build(call.request));
      },
    });
    this.server.addService(
      {
        Check: {
          path: "/grpc.health.v1.Health/Check", requestStream: false, responseStream: false,
          requestSerialize: () => Buffer.alloc(0), requestDeserialize: () => ({}),
          responseSerialize: (s: number) => encodeHealth(s), responseDeserialize: () => 0,
        },
      },
      { Check: (_c: unknown, cb: grpc.sendUnaryData<number>) => cb(null, this.healthStatus) },
    );
    this.port = await new Promise<number>((res, rej) =>
      this.server.bindAsync("127.0.0.1:0", grpc.ServerCredentials.createInsecure(), (e, p) => (e ? rej(e) : res(p))),
    );
    return `127.0.0.1:${this.port}`;
  }

  stop(): Promise<void> {
    return new Promise((r) => this.server.tryShutdown(() => r()));
  }
}
