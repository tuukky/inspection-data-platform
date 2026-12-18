import net from "node:net";

/** 테스트용 최소 줄 단위 클라이언트: LF로 끝나는 모든 응답과 연결 종료를 기록한다. */
export class LineClient {
  readonly lines: Record<string, unknown>[] = [];
  closed = false;
  private buf = "";
  private waiters: Array<() => void> = [];

  private constructor(readonly socket: net.Socket) {
    socket.setEncoding("utf8");
    socket.on("data", (d: string) => {
      this.buf += d;
      let i: number;
      while ((i = this.buf.indexOf("\n")) !== -1) {
        this.lines.push(JSON.parse(this.buf.slice(0, i)));
        this.buf = this.buf.slice(i + 1);
      }
      this.wake();
    });
    socket.on("close", () => {
      this.closed = true;
      this.wake();
    });
    socket.on("error", () => undefined);
  }

  static connect(port: number, host = "127.0.0.1"): Promise<LineClient> {
    return new Promise((resolve, reject) => {
      const s = net.connect(port, host, () => resolve(new LineClient(s)));
      s.once("error", reject);
    });
  }

  write(data: string | Buffer): void {
    this.socket.write(data);
  }

  send(obj: unknown): void {
    this.socket.write(JSON.stringify(obj) + "\n");
  }

  private wake() {
    for (const w of this.waiters.splice(0)) w();
  }

  async waitFor(pred: () => boolean, timeoutMs = 3000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!pred()) {
      const left = deadline - Date.now();
      if (left <= 0) throw new Error(`시간 초과; 받은 줄=${JSON.stringify(this.lines)} 닫힘=${this.closed}`);
      await new Promise<void>((r) => {
        const t = setTimeout(r, left);
        this.waiters.push(() => {
          clearTimeout(t);
          r();
        });
      });
    }
  }

  async next(count = this.lines.length + 1, timeoutMs = 3000): Promise<Record<string, unknown>> {
    await this.waitFor(() => this.lines.length >= count, timeoutMs);
    return this.lines[count - 1];
  }

  close(): void {
    this.socket.destroy();
  }
}
