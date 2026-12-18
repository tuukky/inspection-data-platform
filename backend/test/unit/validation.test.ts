import {
  decodeCursor, encodeCursor, parseListQuery, parseLogin, parseRetry, parseUuidParam,
} from "../../src/common/validation.js";
import { LoginRateLimiter } from "../../src/auth.js";

const status = (fn: () => unknown) => {
  try {
    fn();
    return 0;
  } catch (e) {
    return (e as { getStatus(): number }).getStatus();
  }
};

describe("parseListQuery", () => {
  it("limit 기본값은 20", () => expect(parseListQuery({}).limit).toBe(20));
  it("모든 필터를 받아들임", () => {
    const q = parseListQuery({ deviceId: "dev-a1", state: "FAILED", decision: "REVIEW", from: "2026-12-16T00:00:00Z", to: "2026-12-17T00:00:00.000Z", limit: "100" });
    expect(q).toMatchObject({ deviceId: "dev-a1", state: "FAILED", decision: "REVIEW", limit: 100 });
  });
  it.each([
    { unknown: "1" }, { limit: "0" }, { limit: "101" }, { limit: "1.5" }, { state: "DONE" }, { decision: "BAD" },
    { from: "yesterday" }, { from: "2026-02-30T00:00:00Z" }, { from: "2026-12-17T00:00:00Z", to: "2026-12-16T00:00:00Z" },
    { deviceId: "DEV A" }, { cursor: "!!" }, { cursor: Buffer.from('["x","y"]').toString("base64url") }, { state: ["FAILED", "QUEUED"] },
  ])("%j는 400으로 거부", (q) => expect(status(() => parseListQuery(q))).toBe(400));
});

describe("커서", () => {
  it("[receivedAt,id]를 base64url로 왕복", () => {
    const at = new Date("2026-12-16T06:00:01.123Z");
    const id = "22222222-2222-4222-8222-222222222222";
    expect(decodeCursor(encodeCursor(at, id))).toEqual({ receivedAt: at, id });
  });
});

describe("요청 본문", () => {
  it("이메일 정규화", () => expect(parseLogin({ email: " Viewer-A@Example.Test ", password: "p" }).email).toBe("viewer-a@example.test"));
  it.each([{}, { email: "a@b.c" }, { email: "a@b.c", password: "p", role: "OPERATOR" }, { email: 1, password: "p" }, null, []])(
    "로그인 본문 %j 거부", (b) => expect(status(() => parseLogin(b))).toBe(400));
  it("expectedCycle을 받아들임", () => expect(parseRetry({ expectedCycle: 2 })).toEqual({ expectedCycle: 2 }));
  it.each([{}, { expectedCycle: 0 }, { expectedCycle: "1" }, { expectedCycle: 1.5 }, { expectedCycle: 1, force: true }, undefined])(
    "재처리 본문 %j 거부", (b) => expect(status(() => parseRetry(b))).toBe(400));
  it("잘못된 형식의 ID는 거부", () => expect(status(() => parseUuidParam("123"))).toBe(400));
});

describe("LoginRateLimiter", () => {
  it("1분에 10회 허용, 이후 429 + Retry-After, 그 뒤 복구", () => {
    let t = 0;
    const l = new LoginRateLimiter(10, 60_000, () => t);
    for (let i = 0; i < 10; i++) expect(l.hit("ip").allowed).toBe(true);
    t = 15_000;
    expect(l.hit("ip")).toEqual({ allowed: false, retryAfterSec: 45 });
    expect(l.hit("other").allowed).toBe(true);
    t = 60_000;
    expect(l.hit("ip").allowed).toBe(true);
  });
});
