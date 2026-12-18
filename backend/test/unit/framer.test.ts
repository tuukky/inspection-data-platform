import { LineFramer, MAX_FRAME_BYTES, decodeFrame } from "../../src/ingest/framer.js";

const frames = (evs: ReturnType<LineFramer["push"]>) =>
  evs.map((e) => (e.kind === "frame" ? e.bytes.toString("utf8") : "<too_large>"));

describe("LineFramer", () => {
  it("여러 번에 나뉘어 읽힌 프레임은 합치고 합쳐진 프레임은 나눔 (T03)", () => {
    const f = new LineFramer();
    expect(frames(f.push(Buffer.from('{"a":')))).toEqual([]);
    expect(f.hasPartial).toBe(true);
    expect(frames(f.push(Buffer.from('1}\n{"b":2}\n{"c"')))).toEqual(['{"a":1}', '{"b":2}']);
    expect(frames(f.push(Buffer.from(":3}\n")))).toEqual(['{"c":3}']);
    expect(f.hasPartial).toBe(false);
  });

  it("여러 바이트 UTF-8 문자가 나뉘어 읽혀도 깨지지 않음", () => {
    const f = new LineFramer();
    const bytes = Buffer.from('"한"\n', "utf8");
    f.push(bytes.subarray(0, 2));
    const out = f.push(bytes.subarray(2));
    expect(out).toHaveLength(1);
    expect(decodeFrame((out[0] as { bytes: Buffer }).bytes)).toBe('"한"');
  });

  it("정확히 65,536바이트는 받고 65,537바이트는 거부 (T16)", () => {
    const ok = new LineFramer().push(Buffer.concat([Buffer.alloc(MAX_FRAME_BYTES, 0x20), Buffer.from("\n")]));
    expect(ok).toHaveLength(1);
    expect(ok[0].kind).toBe("frame");
    const big = new LineFramer().push(Buffer.concat([Buffer.alloc(MAX_FRAME_BYTES + 1, 0x20), Buffer.from("\n")]));
    expect(big).toEqual([{ kind: "too_large" }]);
  });

  it("CR도 한도에 포함", () => {
    const line = Buffer.concat([Buffer.alloc(MAX_FRAME_BYTES, 0x20), Buffer.from("\r\n")]);
    expect(new LineFramer().push(line)).toEqual([{ kind: "too_large" }]);
  });

  it("끝나지 않은 프레임이 한도를 넘으면 LF를 기다리지 않고 실패", () => {
    const f = new LineFramer();
    expect(f.push(Buffer.alloc(MAX_FRAME_BYTES, 0x20))).toEqual([]);
    expect(f.push(Buffer.alloc(1, 0x20))).toEqual([{ kind: "too_large" }]);
    expect(f.push(Buffer.from("x\n"))).toEqual([]);
  });

  it("과대 프레임 앞의 프레임은 내보냄", () => {
    const f = new LineFramer();
    const out = f.push(Buffer.concat([Buffer.from("{}\n"), Buffer.alloc(MAX_FRAME_BYTES + 1, 0x20)]));
    expect(frames(out)).toEqual(["{}", "<too_large>"]);
  });
});

describe("decodeFrame", () => {
  it("끝의 CR 하나만 제거", () => {
    expect(decodeFrame(Buffer.from("{}\r"))).toBe("{}");
    expect(decodeFrame(Buffer.from("{}\r\r"))).toBe("{}\r");
  });
  it("잘못된 UTF-8은 거부", () => {
    expect(decodeFrame(Buffer.from([0x7b, 0xff, 0x7d]))).toBeNull();
    expect(decodeFrame(Buffer.from([0xed, 0xa0, 0x80]))).toBeNull(); // 서로게이트
  });
  it("BOM을 남겨 JSON 해석에서 실패하게 함", () => {
    expect(decodeFrame(Buffer.from([0xef, 0xbb, 0xbf, 0x7b, 0x7d]))).toBe("﻿{}");
  });
});
