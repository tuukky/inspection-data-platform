// 바이트 단위 LF 프레임 분리. 한 번 읽은 데이터 == 메시지 하나라고 가정하지 않는다.
export const MAX_FRAME_BYTES = 65_536; // LF 제외, 끝의 CR 포함

export type FrameEvent = { kind: "frame"; bytes: Buffer } | { kind: "too_large" };

export class LineFramer {
  private chunks: Buffer[] = [];
  private pending = 0; // 아직 LF 없이 쌓인 바이트 수
  private failed = false;

  /** 받은 바이트를 넣으면 완성된 프레임을 순서대로 돌려준다. 첫 과대 프레임에서 멈춘다. */
  push(data: Buffer): FrameEvent[] {
    if (this.failed) return [];
    const out: FrameEvent[] = [];
    let start = 0;
    while (start < data.length) {
      const lf = data.indexOf(0x0a, start);
      if (lf === -1) {
        const rest = data.length - start;
        if (this.pending + rest > MAX_FRAME_BYTES) return this.fail(out);
        this.chunks.push(data.subarray(start));
        this.pending += rest;
        break;
      }
      const len = this.pending + (lf - start);
      if (len > MAX_FRAME_BYTES) return this.fail(out);
      const piece = data.subarray(start, lf);
      const bytes = this.chunks.length ? Buffer.concat([...this.chunks, piece], len) : Buffer.from(piece);
      this.chunks = [];
      this.pending = 0;
      out.push({ kind: "frame", bytes });
      start = lf + 1;
    }
    return out;
  }

  /** 끝나지 않은 프레임(아직 LF 없음)이 쌓여 있으면 true. */
  get hasPartial(): boolean {
    return this.pending > 0;
  }

  /** 끝나지 않은 프레임을 버린다 (연결 종료 시). */
  reset(): void {
    this.chunks = [];
    this.pending = 0;
  }

  private fail(out: FrameEvent[]): FrameEvent[] {
    this.failed = true;
    this.reset();
    out.push({ kind: "too_large" });
    return out;
  }
}

const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** 끝의 CR 하나만 지운 뒤 엄격한 UTF-8로 디코딩한다. 잘못된 UTF-8이면 null. */
export function decodeFrame(bytes: Buffer): string | null {
  const body = bytes.length && bytes[bytes.length - 1] === 0x0d ? bytes.subarray(0, bytes.length - 1) : bytes;
  try {
    return decoder.decode(body);
  } catch {
    return null;
  }
}
