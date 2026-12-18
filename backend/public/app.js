// 시연 화면: 토큰은 메모리에만 보관, 3초마다 갱신.
import {
  canRetry, decisionText, eventLine, nextSummaryState, roleFromToken, sparklinePoints, statusBadge,
} from "./ui-logic.js";

const $ = (id) => document.getElementById(id);
let token = null;
let role = null;
let selectedId = null;
let summaryState = null;
let timer = null;

async function api(path, init = {}) {
  const res = await fetch(path, {
    ...init,
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
  });
  const body = res.status === 204 ? null : await res.json().catch(() => null);
  if (res.status === 401 && token) logout("세션이 만료되었습니다.");
  if (!res.ok) throw Object.assign(new Error(body?.message ?? res.statusText), { status: res.status, body });
  return body;
}

function text(el, value) {
  el.textContent = value;
  return el;
}

function renderSummary() {
  const s = summaryState?.data;
  const tiles = [
    ["접수", s?.total], ["처리중", s?.pending], ["성공", s?.succeeded], ["실패", s?.failed],
    ["검토 필요", s?.review], ["분석기", s ? (s.analyzerStatus === "ready" ? "정상" : "중단(degraded)") : undefined],
  ];
  $("summary").replaceChildren(
    ...tiles.map(([label, value]) => {
      const d = document.createElement("div");
      d.className = "tile";
      d.append(label, text(document.createElement("b"), value ?? "—"));
      return d;
    }),
  );
  const last = summaryState?.lastOkAt ? new Date(summaryState.lastOkAt).toLocaleTimeString("ko-KR") : "없음";
  text($("conn"), summaryState?.stale ? `재연결 중 · 마지막 성공 ${last}` : `마지막 갱신 ${last}`);
}

function renderRows(items) {
  $("rows").replaceChildren(
    ...items.map((it) => {
      const tr = document.createElement("tr");
      if (it.id === selectedId) tr.className = "selected";
      const badge = statusBadge(it);
      const span = text(document.createElement("span"), badge.text);
      span.className = `badge ${badge.cls}`;
      const cells = [new Date(it.receivedAt).toLocaleString("ko-KR"), it.deviceId, it.assetCode, span, decisionText(it),
        it.job ? `c${it.job.cycle} / a${it.job.attempt}` : "—"];
      for (const c of cells) {
        const td = document.createElement("td");
        td.append(c);
        tr.append(td);
      }
      tr.addEventListener("click", () => {
        selectedId = it.id;
        void refresh();
      });
      return tr;
    }),
  );
}

async function renderDetail() {
  if (!selectedId) return;
  const [item, events] = await Promise.all([
    api(`/api/v1/inspections/${selectedId}`),
    api(`/api/v1/inspections/${selectedId}/events`),
  ]);
  $("detail").hidden = false;
  text($("detail-id"), item.id);
  $("line").setAttribute("points", sparklinePoints(item.samples));
  const badge = statusBadge(item);
  $("detail-status").replaceChildren(
    Object.assign(text(document.createElement("span"), badge.text), { className: `badge ${badge.cls}` }),
    ` ${decisionText(item)}${item.result ? ` · ${item.result.reason}` : ""}`,
  );
  const btn = $("retry");
  btn.hidden = !canRetry(role, item);
  btn.onclick = async () => {
    btn.disabled = true;
    try {
      const r = await api(`/api/v1/inspections/${item.id}/retry`, {
        method: "POST", body: JSON.stringify({ expectedCycle: item.job.cycle }),
      });
      text($("retry-msg"), `재처리 접수: cycle ${r.cycle}`);
    } catch (e) {
      text($("retry-msg"), `재처리 실패: ${e.message}`);
    } finally {
      btn.disabled = false;
      void refresh();
    }
  };
  $("timeline").replaceChildren(
    ...events.items.map((e) => text(document.createElement("li"), `${new Date(e.createdAt).toLocaleTimeString("ko-KR")} ${eventLine(e)}`)),
  );
}

async function refresh() {
  if (!token) return;
  let fetched = null;
  try {
    fetched = await api("/api/v1/summary");
  } catch {
    /* 이전 수치 유지 */
  }
  summaryState = nextSummaryState(summaryState, fetched, new Date().toISOString());
  renderSummary();
  try {
    renderRows((await api("/api/v1/inspections?limit=20")).items);
    await renderDetail();
  } catch {
    /* 연결 표시가 이미 오래된 정보임을 보여 줌 */
  }
}

function logout(message = "") {
  token = null;
  role = null;
  selectedId = null;
  summaryState = null;
  clearInterval(timer);
  $("app-view").hidden = true;
  $("detail").hidden = true;
  $("login-view").hidden = false;
  text($("login-error"), message);
}

$("login-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  text($("login-error"), "");
  try {
    const r = await api("/api/v1/auth/login", {
      method: "POST", body: JSON.stringify({ email: $("email").value, password: $("password").value }),
    });
    token = r.accessToken;
    role = roleFromToken(token);
    $("password").value = "";
    text($("who"), `${$("email").value} (${role ?? "?"})`);
    $("login-view").hidden = true;
    $("app-view").hidden = false;
    await refresh();
    timer = setInterval(() => void refresh(), 3000);
  } catch (e) {
    text($("login-error"), e.status === 429 ? `요청 제한: ${e.body?.message ?? ""}` : "로그인에 실패했습니다.");
  }
});
$("logout").addEventListener("click", () => logout());
