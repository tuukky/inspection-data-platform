
export const STATE_LABEL = {
  QUEUED: "대기", RUNNING: "분석 중", RETRY_WAIT: "재시도 대기", SUCCEEDED: "완료", FAILED: "실패",
};

/** 검사 항목의 배지 문구와 CSS 클래스. REVIEW와 FAILED는 눈에 띄어야 한다. */
export function statusBadge(item) {
  const job = item?.job;
  if (!job) return { text: "작업 없음", cls: "muted" };
  if (job.state === "FAILED") return { text: `실패 (${job.lastError ?? "원인 미상"})`, cls: "failed" };
  if (job.state === "SUCCEEDED" && item.result) {
    return item.result.decision === "REVIEW"
      ? { text: "검토 필요", cls: "review" }
      : { text: "정상", cls: "normal" };
  }
  if (job.state === "RETRY_WAIT") return { text: `재시도 대기 (${job.lastError ?? ""})`, cls: "pending" };
  return { text: STATE_LABEL[job.state] ?? job.state, cls: "pending" };
}

/** 재처리 버튼은 OPERATOR가 FAILED 작업을 볼 때만 있다. */
export function canRetry(role, item) {
  return role === "OPERATOR" && item?.job?.state === "FAILED";
}

/** 판정 열: 결과가 없는 작업에는 판정을 표시하지 않는다. */
export function decisionText(item) {
  if (!item?.result) return "—";
  return `${item.result.decision} · ${item.result.score.toFixed(3)}`;
}

/** JWT의 정보성 role 클레임을 검증 없이 읽는다 (서버가 매 호출 다시 확인함). */
export function roleFromToken(token) {
  try {
    const part = token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
    const json = JSON.parse(atob(part + "=".repeat((4 - (part.length % 4)) % 4)));
    return json.role === "OPERATOR" || json.role === "VIEWER" ? json.role : null;
  } catch {
    return null;
  }
}

/** 샘플 미니 차트용 SVG polyline 좌표, 가로 x 세로에 맞춰 축척. */
export function sparklinePoints(samples, width = 320, height = 80) {
  if (!Array.isArray(samples) || samples.length < 2) return "";
  const max = Math.max(1, ...samples.map((s) => Math.abs(s)));
  const mid = height / 2;
  const step = width / (samples.length - 1);
  return samples
    .map((s, i) => `${(i * step).toFixed(1)},${(mid - (s / max) * (mid - 2)).toFixed(1)}`)
    .join(" ");
}

/**
 * 요약 갱신 결과 병합: 실패하면 마지막 수치를 유지하고(0으로 초기화하지 않음) 오래된 정보로 표시한다.
 */
export function nextSummaryState(prev, fetched, nowIso) {
  if (fetched) return { data: fetched, lastOkAt: nowIso, stale: false };
  return { data: prev?.data ?? null, lastOkAt: prev?.lastOkAt ?? null, stale: true };
}

export function eventLine(e) {
  const from = e.fromState ?? "—";
  return `#${e.seq} c${e.cycle} a${e.attempt} ${from} → ${e.toState} (${e.code})`;
}
