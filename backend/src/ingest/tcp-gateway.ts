// node:net 기반 장비 TCP 서버. 소켓마다 순차 처리자 하나:
// 한 프레임의 DB 작업과 응답이 끝나야 다음 프레임을 처리한다.
import net from "node:net";
import { once } from "node:events";
import { log } from "../common/logger.js";
import { LineFramer, decodeFrame, type FrameEvent } from "./framer.js";
import { parseStrictJson } from "./strict-json.js";
import {
  ackFrame,
  errorFrame,
  frameType,
  payloadHash,
  validateHello,
  validateInspection,
  type ErrorCode,
} from "./protocol.js";
import type { DeviceIdentity, IngestRepository } from "./ingest.repository.js";

export interface GatewayTimeouts {
  authMs: number;
  idleMs: number;
  partialMs: number;
}
export const DEFAULT_TIMEOUTS: GatewayTimeouts = { authMs: 5_000, idleMs: 60_000, partialMs: 10_000 };
const MAX_QUEUED_FRAMES = 32;

export class TcpGateway {
  private server: net.Server | null = null;
  private readonly connections = new Set<Connection>();
  private draining = false;

  constructor(
    private readonly repo: IngestRepository,
    private readonly timeouts: GatewayTimeouts = DEFAULT_TIMEOUTS,
  ) {}

  get listening(): boolean {
    return this.server?.listening === true && !this.draining;
  }

  async listen(port: number, host = "0.0.0.0"): Promise<number> {
    this.server = net.createServer((socket) => {
      if (this.draining) return socket.destroy();
      const conn = new Connection(socket, this.repo, this.timeouts, () => this.connections.delete(conn));
      this.connections.add(conn);
    });
    this.server.listen(port, host);
    await once(this.server, "listening");
    return (this.server.address() as net.AddressInfo).port;
  }

  /** 새 접속을 받지 않고, 처리 중인 프레임이 끝나길 기다린 뒤(최대 graceMs) 소켓을 닫는다. */
  async close(graceMs = 5_000): Promise<void> {
    this.draining = true;
    const closed = this.server ? new Promise<void>((r) => this.server!.close(() => r())) : Promise.resolve();
    await Promise.race([
      Promise.all([...this.connections].map((c) => c.drain())),
      new Promise((r) => setTimeout(r, graceMs).unref()),
    ]);
    for (const c of this.connections) c.destroy();
    await closed;
  }
}

class Connection {
  private readonly framer = new LineFramer();
  private readonly queue: FrameEvent[] = [];
  private device: DeviceIdentity | null = null;
  private running = false;
  private closed = false;
  private stopping = false;
  private idle?: NodeJS.Timeout;
  private auth?: NodeJS.Timeout;
  private partial?: NodeJS.Timeout;
  private idleWaiters: Array<() => void> = [];

  constructor(
    private readonly socket: net.Socket,
    private readonly repo: IngestRepository,
    private readonly t: GatewayTimeouts,
    private readonly onGone: () => void,
  ) {
    socket.setNoDelay(true);
    this.auth = setTimeout(() => this.destroy(), t.authMs);
    this.touch();
    socket.on("data", (buf: Buffer) => this.onData(buf));
    socket.on("end", () => this.onEnd());
    socket.on("error", () => undefined);
    socket.on("close", () => this.cleanup());
  }

  private onData(buf: Buffer): void {
    if (this.closed || this.stopping) return;
    this.touch();
    for (const ev of this.framer.push(buf)) this.queue.push(ev);
    this.armPartialTimer();
    if (this.queue.length >= MAX_QUEUED_FRAMES) this.socket.pause();
    void this.run();
  }

  /** 상대가 쓰기를 닫음: 끝나지 않은 나머지는 버리고, 쌓인 것에 답한 뒤 닫는다. */
  private onEnd(): void {
    this.framer.reset();
    this.clearPartial();
    this.stopping = true;
    void this.run();
  }

  private async run(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      while (!this.closed && this.queue.length) {
        const ev = this.queue.shift()!;
        if (this.socket.isPaused() && this.queue.length < MAX_QUEUED_FRAMES / 2) this.socket.resume();
        if (ev.kind === "too_large") {
          await this.send(errorFrame("FRAME_TOO_LARGE", null));
          this.end();
          break;
        }
        await this.handle(ev.bytes);
      }
    } finally {
      this.running = false;
      if (this.stopping && !this.queue.length) this.end();
      for (const w of this.idleWaiters.splice(0)) w();
    }
  }

  private async handle(bytes: Buffer): Promise<void> {
    const started = performance.now();
    const text = decodeFrame(bytes);
    let value: unknown;
    let failure: ErrorCode | null = null;
    if (text === null || text.length === 0) failure = "INVALID_FRAME";
    else {
      try {
        value = parseStrictJson(text);
      } catch {
        // 문법 오류와 중복 멤버 이름은 모두 파서가 거부한다.
        failure = "INVALID_FRAME";
      }
    }

    if (!this.device) {
      // 인증 전에는 올바른 hello만 받는다. 그 밖의 것은 연결을 끝낸다.
      const hello = failure ? null : validateHello(value);
      if (!hello) return this.authFail();
      let device: DeviceIdentity | null;
      try {
        device = await this.repo.authenticate(hello.deviceId, hello.key);
      } catch {
        await this.send(errorFrame("TEMPORARY_FAILURE", null));
        return this.end();
      }
      if (!device) return this.authFail();
      this.device = device;
      clearTimeout(this.auth);
      log("info", "장비 인증 성공", { deviceId: device.externalId });
      await this.send({ type: "ready", version: 1 });
      return;
    }

    if (failure) return void (await this.send(errorFrame(failure, null)));
    if (frameType(value) === "hello") return void (await this.send(errorFrame("INVALID_INPUT", null)));
    const v = validateInspection(value);
    if (!v.ok) return void (await this.send(errorFrame("INVALID_INPUT", v.messageId)));

    const frame = v.value;
    const hash = payloadHash(frame);
    try {
      const out = await this.repo.ingest(this.device, frame, hash);
      if (out.status === "ID_CONFLICT") {
        log("warn", "메시지 ID 충돌", {
          deviceId: this.device.externalId, messageId: frame.messageId, inspectionId: out.inspectionId, errorCode: "ID_CONFLICT",
        });
        await this.send(errorFrame("ID_CONFLICT", frame.messageId));
      } else {
        await this.send(ackFrame(frame.messageId, out.inspectionId, out.status));
      }
      log("info", "검사 신호 접수", {
        deviceId: this.device.externalId,
        messageId: frame.messageId,
        inspectionId: out.inspectionId,
        jobId: out.status === "ACCEPTED" ? out.jobId : undefined,
        status: out.status,
        durationMs: Math.round((performance.now() - started) * 100) / 100,
      });
    } catch (err) {
      log("warn", "접수 실패", {
        deviceId: this.device.externalId, messageId: frame.messageId, errorCode: "TEMPORARY_FAILURE",
        error: err instanceof Error ? err.message : String(err),
      });
      await this.send(errorFrame("TEMPORARY_FAILURE", frame.messageId));
    }
  }

  private async authFail(): Promise<void> {
    await this.send(errorFrame("AUTH_FAILED", null));
    this.end();
  }

  private async send(obj: object): Promise<void> {
    if (this.closed || this.socket.destroyed || !this.socket.writable) return;
    if (!this.socket.write(JSON.stringify(obj) + "\n")) {
      await Promise.race([once(this.socket, "drain"), once(this.socket, "close")]);
    }
  }

  private touch(): void {
    clearTimeout(this.idle);
    this.idle = setTimeout(() => this.destroy(), this.t.idleMs);
  }

  private armPartialTimer(): void {
    if (this.framer.hasPartial) {
      this.partial ??= setTimeout(() => this.destroy(), this.t.partialMs);
    } else this.clearPartial();
  }

  private clearPartial(): void {
    clearTimeout(this.partial);
    this.partial = undefined;
  }

  drain(): Promise<void> {
    this.stopping = true;
    if (!this.running) {
      this.end();
      return Promise.resolve();
    }
    return new Promise((r) => this.idleWaiters.push(r));
  }

  private end(): void {
    if (this.closed) return;
    this.closed = true;
    this.queue.length = 0;
    this.socket.end();
    setTimeout(() => this.socket.destroy(), 1_000).unref();
  }

  destroy(): void {
    this.closed = true;
    this.queue.length = 0;
    this.socket.destroy();
  }

  private cleanup(): void {
    this.closed = true;
    clearTimeout(this.idle);
    clearTimeout(this.auth);
    this.clearPartial();
    this.framer.reset();
    this.queue.length = 0;
    this.socket.removeAllListeners("data");
    for (const w of this.idleWaiters.splice(0)) w();
    this.onGone();
  }
}
