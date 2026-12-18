// @ts-expect-error 브라우저에 그대로 제공하는 일반 ESM 모듈
import * as ui from "../../public/ui-logic.js";

const item = (state: string, result: unknown = null, lastError: string | null = null) => ({
  job: { state, cycle: 1, attempt: 1, lastError }, result,
});

describe("화면 로직 (T18)", () => {
  it("재처리 버튼은 FAILED 항목을 보는 OPERATOR에게만 표시", () => {
    expect(ui.canRetry("OPERATOR", item("FAILED", null, "UNAVAILABLE"))).toBe(true);
    expect(ui.canRetry("VIEWER", item("FAILED", null, "UNAVAILABLE"))).toBe(false);
    for (const s of ["QUEUED", "RUNNING", "RETRY_WAIT", "SUCCEEDED"]) expect(ui.canRetry("OPERATOR", item(s))).toBe(false);
    expect(ui.canRetry(null, item("FAILED"))).toBe(false);
  });

  it("REVIEW와 FAILED를 구분해 표시", () => {
    expect(ui.statusBadge(item("SUCCEEDED", { decision: "REVIEW", score: 0.75 }))).toEqual({ text: "검토 필요", cls: "review" });
    expect(ui.statusBadge(item("SUCCEEDED", { decision: "NORMAL", score: 0.125 }))).toEqual({ text: "정상", cls: "normal" });
    expect(ui.statusBadge(item("FAILED", null, "UNAVAILABLE"))).toEqual({ text: "실패 (UNAVAILABLE)", cls: "failed" });
    expect(ui.statusBadge(item("RUNNING")).cls).toBe("pending");
  });

  it("결과가 없으면 판정을 지어내지 않음", () => {
    expect(ui.decisionText(item("FAILED"))).toBe("—");
    expect(ui.decisionText(item("SUCCEEDED", { decision: "NORMAL", score: 0 }))).toBe("NORMAL · 0.000");
  });

  it("갱신이 실패하면 이전 요약 수치를 유지", () => {
    const ok = ui.nextSummaryState(null, { total: 3 }, "t1");
    const failed = ui.nextSummaryState(ok, null, "t2");
    expect(failed).toEqual({ data: { total: 3 }, lastOkAt: "t1", stale: true });
  });

  it("role 클레임을 읽음", () => {
    const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
    expect(ui.roleFromToken(`${b64({ alg: "HS256" })}.${b64({ sub: "x", role: "OPERATOR" })}.sig`)).toBe("OPERATOR");
    expect(ui.roleFromToken("garbage")).toBeNull();
  });

  it("미니 차트를 전체 폭에 걸쳐 그림", () => {
    const pts = ui.sparklinePoints([0, 12, -12, 0], 300, 80).split(" ");
    expect(pts).toHaveLength(4);
    expect(pts[0]).toBe("0.0,40.0");
    expect(pts[3]).toBe("300.0,40.0");
    expect(pts[1]).toBe("100.0,2.0");
  });
});
