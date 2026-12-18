"""tools/verify.py가 tools 컨테이너 안에서 실행하는 종단 간 단계.

  python e2e.py <단계>      단계: normal persisted t07-send t07-failed t07-recover
                                  t15-accept t15-db-down t15-db-up api perf

사례마다 한 줄을 출력한다: E2E_CASE {"id","name","status","expected","observed","durationMs"}.
단계의 모든 사례가 통과하면 종료 코드 0, 아니면 1. 단계 사이의 상태는 $E2E_STATE에 저장한다.
"""
from __future__ import annotations

import json
import os
import random
import socket
import sys
import time
import uuid
from datetime import datetime
from pathlib import Path
from typing import Any, Callable

from common import (DeviceConnection, device_key, fixture, http, login, make_frame, percentile, secret,
                    wait_until)
from simulator import Simulator

STATE = Path(os.environ.get("E2E_STATE", "/state/e2e.json"))
STATE_TIMEOUT = 45
BASE = [0, 1, -1, 0, 1, 0, 0]
failures = 0


def load() -> dict[str, Any]:
    return json.loads(STATE.read_text("utf-8")) if STATE.exists() else {}


def save(st: dict[str, Any]) -> None:
    STATE.parent.mkdir(parents=True, exist_ok=True)
    STATE.write_text(json.dumps(st, indent=2), "utf-8")


def case(cid: str, name: str, expected: Any, fn: Callable[[], Any], compare: Callable[[Any], bool] | None = None) -> Any:
    """검사 하나를 실행한다. 예외가 나면 FAIL로 세고 오류를 관측값으로 남긴다."""
    global failures
    started = time.monotonic()
    try:
        observed = fn()
        ok = compare(observed) if compare else observed == expected
    except Exception as err:  # noqa: BLE001 - 기록하며 조용히 삼키지 않음
        observed, ok = f"{type(err).__name__}: {err}", False
    failures += not ok
    print("E2E_CASE " + json.dumps({"id": cid, "name": name, "status": "PASS" if ok else "FAIL", "expected": expected,
                                    "observed": observed, "durationMs": round((time.monotonic() - started) * 1000)},
                                   ensure_ascii=False, default=str), flush=True)
    return observed


def detail(token: str, iid: str) -> dict[str, Any]:
    res = http("GET", f"/api/v1/inspections/{iid}", token)
    if res.status != 200:
        raise RuntimeError(f"HTTP {res.status}")
    return res.body


def wait_job(token: str, iid: str, state: str, timeout: float = STATE_TIMEOUT) -> dict[str, Any]:
    return wait_until(lambda: (d := detail(token, iid))["job"]["state"] == state and d, timeout, what=f"{state}")


def events(token: str, iid: str) -> list[list[Any]]:
    items = http("GET", f"/api/v1/inspections/{iid}/events", token).body["items"]
    return [[e["seq"], e["cycle"], e["attempt"], e["toState"], e["code"]] for e in items]


def total(token: str) -> int:
    return http("GET", "/api/v1/summary", token).body["total"]


def send_one(frame: dict[str, Any], device: str = "dev-a1") -> dict[str, Any]:
    sim = Simulator(device)
    try:
        return sim.send(frame)
    finally:
        sim.close()


# 단계

def phase_normal() -> None:
    token = login("viewer-a")
    st = load()

    def t02() -> list[list[Any]]:
        out = []
        for last in (2, 12, -12, 0):
            samples = BASE + [last] if last else [0] * 8
            ack = send_one(make_frame(samples))
            d = wait_job(token, ack["inspectionId"], "SUCCEEDED")
            out.append([last, d["result"]["score"], d["result"]["decision"]])
            st.setdefault("persist", []).append({"id": ack["inspectionId"], "score": d["result"]["score"]})
        return out
    case("T02", "TCP+gRPC 경유 규칙 판정값", [[2, 0.125, "NORMAL"], [12, 0.75, "REVIEW"], [-12, 0.75, "REVIEW"], [0, 0, "NORMAL"]], t02)

    def t02_events() -> list[str]:
        return [e[4] for e in events(token, st["persist"][0]["id"])]
    case("T02", "정상 이력 ACCEPTED → CLAIMED → COMPLETED", ["ACCEPTED", "CLAIMED", "COMPLETED"], t02_events)

    def t03() -> list[str]:
        with DeviceConnection("dev-a1") as c:
            f1, f2, f3 = (make_frame(BASE + [2]) for _ in range(3))
            line = json.dumps(f1).encode() + b"\n"
            for i in range(0, len(line), 7):  # 작은 쓰기로 나눠 보냄
                c.send_raw(line[i:i + 7])
                time.sleep(0.002)
            c.send_raw(json.dumps(f2).encode() + b"\n" + json.dumps(f3).encode() + b"\r\n")  # 두 프레임을 한 번에
            replies = [c.read() for _ in range(3)]
            assert [r["messageId"] for r in replies] == [f1["messageId"], f2["messageId"], f3["messageId"]]
            c.sock.settimeout(1.0)
            try:
                extra = c.sock.recv(1)
            except socket.timeout:
                extra = b""
            assert extra == b"", "예상하지 못한 추가 응답"
            return [r["status"] for r in replies]
    case("T03", "나뉜 프레임 1개와 합쳐진 프레임 2개: 각각 ACK 1개", ["ACCEPTED"] * 3, t03)

    def t06() -> dict[str, Any]:
        before = total(token)
        out: dict[str, Any] = {}
        s = socket.create_connection((os.environ.get("TCP_HOST", "127.0.0.1"), int(os.environ.get("TCP_PORT", "19001"))), timeout=3)
        s.sendall(json.dumps({"type": "hello", "version": 1, "deviceId": "dev-a1", "key": "0" * 64}).encode() + b"\n")
        out["wrongKey"] = json.loads(s.recv(4096).split(b"\n")[0])["code"]
        s.close()
        with DeviceConnection("dev-a1") as c:
            c.send_raw(b"{oops\n")
            out["badJson"] = c.read()["code"]
            c.send({**make_frame(BASE + [1]), "samples": []})
            out["emptySamples"] = c.read()["code"]
        with DeviceConnection("dev-a1") as c:
            c.send_raw(b"x" * 65537 + b"\n")
            out["oversize"] = c.read()["code"]
            out["oversizeClosed"] = c.is_closed()
        out["rowsAdded"] = total(token) - before
        return out
    case("T06", "잘못된 입력은 아무것도 저장하지 않음", {"wrongKey": "AUTH_FAILED", "badJson": "INVALID_FRAME", "emptySamples": "INVALID_INPUT",
                                                  "oversize": "FRAME_TOO_LARGE", "oversizeClosed": True, "rowsAdded": 0}, t06)

    def t16() -> dict[str, Any]:
        before = total(token)
        out: dict[str, Any] = {}
        with DeviceConnection("dev-a1") as c:
            f = json.dumps(make_frame(BASE + [2])).encode()
            c.send_raw(f + b" " * (65536 - len(f)) + b"\n")
            out["exact65536"] = c.read()["status"]
            c.send_raw(json.dumps(make_frame(BASE + [2])).encode() + b"\r\n")
            out["crlf"] = c.read()["status"]
            c.send_raw(b'{"a":"\xff"}\n')
            out["badUtf8"] = c.read()["code"]
            c.send_raw(b'{"type":"inspection","type":"inspection"}\n')
            out["duplicateKey"] = c.read()["code"]
        with DeviceConnection("dev-a1") as c:
            f = json.dumps(make_frame(BASE + [2])).encode()
            c.send_raw(f + b" " * (65537 - len(f)) + b"\n")
            out["over65537"] = c.read()["code"]
            out["closed"] = c.is_closed()
        with DeviceConnection("dev-a1") as c:
            c.send_raw(json.dumps(make_frame(BASE + [2])).encode())  # LF 없음
            c.sock.shutdown(socket.SHUT_WR)
            out["partialClosed"] = c.is_closed()
        time.sleep(0.5)
        out["rowsAdded"] = total(token) - before
        return out
    case("T16", "프레임 경계", {"exact65536": "ACCEPTED", "crlf": "ACCEPTED", "badUtf8": "INVALID_FRAME", "duplicateKey": "INVALID_FRAME",
                                     "over65537": "FRAME_TOO_LARGE", "closed": True, "partialClosed": True, "rowsAdded": 2}, t16)

    def t17() -> dict[str, Any]:
        mid = str(uuid.uuid4())
        a = send_one(make_frame(BASE + [2], mid), "dev-a1")
        b = send_one(make_frame(BASE + [2], mid), "dev-b1")
        with DeviceConnection("dev-a1") as c:
            f = make_frame(BASE + [2], mid)
            reordered = {k: f[k] for k in reversed(list(f))}
            reordered["messageId"] = mid.upper()
            c.send(reordered)
            dup = c.read()
            c.send({**make_frame(BASE + [2]), "observedAt": "2026-02-30T00:00:00.000Z"})
            bad_date = c.read()["code"]
        return {"a": a["status"], "b": b["status"], "independent": a["inspectionId"] != b["inspectionId"],
                "reordered": dup.get("status"), "sameId": dup.get("inspectionId") == a["inspectionId"], "badDate": bad_date}
    case("T17", "장비별 ID·키 순서·날짜", {"a": "ACCEPTED", "b": "ACCEPTED", "independent": True, "reordered": "DUPLICATE",
                                                     "sameId": True, "badDate": "INVALID_INPUT"}, t17)

    def dup_conflict() -> list[str]:
        spike = fixture("spike")["frame"] | {"messageId": str(uuid.uuid4())}
        first = send_one(spike)
        again = send_one(spike)
        changed = send_one({**spike, "samples": spike["samples"][:-1] + [11]})
        st["conflictId"] = first["inspectionId"]
        return [first.get("status"), again.get("status"), changed.get("code")]
    case("T05", "실제 TCP에서 중복과 충돌", ["ACCEPTED", "DUPLICATE", "ID_CONFLICT"], dup_conflict)
    save(st)


def phase_persisted() -> None:
    st = load()
    token = login("viewer-a")

    def check() -> bool:
        return all(detail(token, p["id"])["result"]["score"] == p["score"] for p in st.get("persist", [])) and bool(st.get("persist"))
    case("T01", "migrate 재실행·app 재시작 뒤 데이터 유지", True, check)
    case("T01", "seed 계정 4개 모두 로그인", ["ok"] * 4, lambda: [("ok" if login(a) else "") for a in ("viewer-a", "operator-a", "viewer-b", "operator-b")])


def phase_t07_send() -> None:
    st = load()
    token = login("viewer-a")

    def send() -> str:
        ack = send_one(make_frame(BASE + [2]))
        st["t07"] = ack["inspectionId"]
        save(st)
        return ack["status"]
    case("T07", "분석기 정지 중에도 ACK", "ACCEPTED", send)
    case("T15", "요약에 degraded 표시", "degraded",
         lambda: wait_until(lambda: (s := http("GET", "/api/v1/summary", token).body)["analyzerStatus"] == "degraded" and s["analyzerStatus"], 15, what="degraded"))


def phase_t07_failed() -> None:
    st = load()
    token = login("viewer-a")

    def failed() -> dict[str, Any]:
        d = wait_job(token, st["t07"], "FAILED")
        return {"attempt": d["job"]["attempt"], "result": d["result"], "lastError": d["job"]["lastError"]}
    case("T07", "3회 시도 후 FAILED, 결과 없음", {"attempt": 3, "result": None, "lastError": "UNAVAILABLE"}, failed,
         compare=lambda o: o["attempt"] == 3 and o["result"] is None and o["lastError"] in ("UNAVAILABLE", "DEADLINE_EXCEEDED"))


def phase_t07_recover() -> None:
    st = load()
    token = login("operator-a")
    case("T07", "분석기 다시 ready", "ready",
         lambda: wait_until(lambda: http("GET", "/api/v1/summary", token).body["analyzerStatus"] == "ready" and "ready", STATE_TIMEOUT, what="ready"))
    viewer = login("viewer-a")
    case("T10", "같은 고객사 VIEWER 재처리는 403", 403, lambda: http("POST", f"/api/v1/inspections/{st['t07']}/retry", viewer, {"expectedCycle": 1}).status)
    case("T10", "다른 고객사 재처리는 404", 404, lambda: http("POST", f"/api/v1/inspections/{st['t07']}/retry", login("operator-b"), {"expectedCycle": 1}).status)
    case("T07", "수동 재처리 접수", 202, lambda: http("POST", f"/api/v1/inspections/{st['t07']}/retry", token, {"expectedCycle": 1}).status)
    case("T11", "같은 회차로 두 번째 재처리는 409", 409, lambda: http("POST", f"/api/v1/inspections/{st['t07']}/retry", token, {"expectedCycle": 1}).status)

    def recovered() -> list[Any]:
        d = wait_job(token, st["t07"], "SUCCEEDED")
        return [d["result"]["score"], d["result"]["decision"], [e[3:] for e in events(token, st["t07"])][-3:]]
    case("T07", "수동 재처리 후 성공", [0.125, "NORMAL", [["QUEUED", "MANUAL_RETRY"], ["RUNNING", "CLAIMED"], ["SUCCEEDED", "COMPLETED"]]], recovered)

    def history() -> list[list[Any]]:
        return [e[:3] + e[3:] for e in events(token, st["t07"])]
    case("T07", "이벤트 이력", "이벤트 10개: 1회차 시도 1~3 후 2회차", history,
         compare=lambda h: len(h) == 10 and [e[0] for e in h] == list(range(1, 11)) and h[6][1:4] == [1, 3, "FAILED"]
         and h[7][1:5] == [2, 0, "QUEUED", "MANUAL_RETRY"] and h[9][1:4] == [2, 1, "SUCCEEDED"])


def phase_t15_accept() -> None:
    st = load()
    token = login("viewer-a")
    case("T15", "분석기 없이 재시작한 app이 데이터 접수", "ACCEPTED", lambda: send_one(make_frame(BASE + [2]))["status"])
    case("T15", "분석기 정지 중 degraded", "degraded",
         lambda: wait_until(lambda: http("GET", "/api/v1/summary", token).body["analyzerStatus"] == "degraded" and "degraded", 15, what="degraded"))
    save(st)


def phase_t15_db_down() -> None:
    st = load()
    case("T15", "DB 중단 중에도 live는 200", 200, lambda: http("GET", "/health/live").status)
    case("T15", "DB 중단 중 ready는 503", 503,
         lambda: wait_until(lambda: http("GET", "/health/ready").status == 503 and 503, STATE_TIMEOUT, what="ready 503"))
    frame = make_frame(BASE + [2])
    st["t15frame"] = frame
    save(st)

    def no_ack() -> str:
        try:
            with DeviceConnection("dev-a1") as c:
                c.send(frame)
                reply = c.read(timeout=5)
                return reply.get("status") or reply.get("code")
        except (ConnectionError, OSError) as err:
            return f"ACK 없음 ({type(err).__name__})"
    case("T15", "DB 중단 중 성공 ACK 없음", "TEMPORARY_FAILURE 또는 ACK 없음", no_ack,
         compare=lambda o: o not in ("ACCEPTED", "DUPLICATE"))


def phase_t15_db_up() -> None:
    st = load()
    case("T15", "DB 복구 후 ready가 200으로 복귀", 200,
         lambda: wait_until(lambda: http("GET", "/health/ready").status == 200 and 200, STATE_TIMEOUT, what="ready 200"))
    case("T15", "복구 후 같은 메시지가 접수됨", "ACCEPTED 또는 DUPLICATE",
         lambda: send_one(st["t15frame"]).get("status"), compare=lambda o: o in ("ACCEPTED", "DUPLICATE"))


def phase_api() -> None:
    st = load()
    va, vb = login("viewer-a"), login("viewer-b")
    case("T10", "토큰 없으면 401", 401, lambda: http("GET", "/api/v1/inspections").status)
    case("T10", "다른 고객사 상세는 404", 404, lambda: http("GET", f"/api/v1/inspections/{st['conflictId']}", vb).status)
    case("T10", "다른 고객사 목록에 해당 행 없음", False,
         lambda: st["conflictId"] in [i["id"] for i in http("GET", "/api/v1/inspections?limit=100", vb).body["items"]])

    def summary_consistent() -> bool:
        s = http("GET", "/api/v1/summary", va).body
        return s["total"] == s["pending"] + s["succeeded"] + s["failed"] and s["review"] <= s["succeeded"]
    case("T13", "요약 합계가 서로 맞음", True, summary_consistent)

    def pages() -> bool:
        seen, cursor = [], None
        while True:
            body = http("GET", "/api/v1/inspections?limit=3" + (f"&cursor={cursor}" if cursor else ""), va).body
            seen += [i["id"] for i in body["items"]]
            cursor = body["nextCursor"]
            if not cursor:
                break
        return len(seen) == len(set(seen)) == http("GET", "/api/v1/summary", va).body["total"]
    case("T13", "커서 페이지가 모든 행을 한 번씩만 포함", True, pages)

    def docs() -> dict[str, Any]:
        doc = http("GET", "/docs/openapi.json").body
        codes = lambda p, m: sorted(doc["paths"][p][m]["responses"])  # noqa: E731
        return {"docsUi": http("GET", "/docs").status, "retry": codes("/api/v1/inspections/{id}/retry", "post"),
                "login": codes("/api/v1/auth/login", "post"), "root": http("GET", "/").status}
    case("T18", "Swagger와 웹 화면 제공", {"docsUi": 200, "retry": ["202", "400", "401", "403", "404", "409"],
                                                  "login": ["200", "400", "401", "429"], "root": 200}, docs)


def phase_perf() -> None:
    """고정 메시지 100건(시드 42, 샘플 256개)을 연결 4개로, ACK를 받은 뒤 다음 전송."""
    import threading
    run = os.environ.get("RUN_ID", uuid.uuid4().hex[:12])
    rng = random.Random(42)
    frames = []
    for n in range(100):
        samples = [rng.randint(-20, 20) for _ in range(256)]
        mid = str(uuid.uuid5(uuid.NAMESPACE_URL, f"iidp-perf/{run}/{n}"))
        frames.append(make_frame(samples, mid, asset=f"PERF-{n % 4}"))
    acks: list[float] = []
    results: dict[str, Any] = {}
    resends = [0]
    lock = threading.Lock()

    def worker(chunk: list[dict[str, Any]]) -> None:
        sim = Simulator("dev-a1")
        try:
            for f in chunk:
                r = sim.send(f)
                with lock:
                    results[f["messageId"]] = r
                    if "_ackMs" in r and r.get("status") == "ACCEPTED":
                        acks.append(r["_ackMs"])
        finally:
            with lock:
                resends[0] += sim.resends
            sim.close()

    started = time.monotonic()
    threads = [threading.Thread(target=worker, args=(frames[i::4],)) for i in range(4)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(180)
    token = login("viewer-a")
    accepted = [r["inspectionId"] for r in results.values() if r.get("status") == "ACCEPTED"]
    deadline = time.monotonic() + 180
    final: list[float] = []
    failed = 0
    pending = set(accepted)
    while pending and time.monotonic() < deadline:
        for iid in list(pending):
            d = detail(token, iid)
            if d["job"]["state"] == "SUCCEEDED":
                done = datetime.fromisoformat(d["result"]["completedAt"].replace("Z", "+00:00"))
                recv = datetime.fromisoformat(d["receivedAt"].replace("Z", "+00:00"))
                final.append((done - recv).total_seconds() * 1000)
                pending.discard(iid)
            elif d["job"]["state"] == "FAILED":
                failed += 1
                pending.discard(iid)
        time.sleep(0.5)
    metrics = {
        "messages": 100, "connections": 4, "samplesPerMessage": 256, "seed": 42,
        "accepted": len(accepted), "unresolved": sum(1 for r in results.values() if r.get("type") == "unresolved"),
        "resends": resends[0], "succeeded": len(final), "failed": failed, "notFinished": len(pending),
        "ackMs": {"p50": percentile(acks, 0.5), "p95": percentile(acks, 0.95), "p99": percentile(acks, 0.99), "max": max(acks or [0])},
        "finalMs": {"p50": percentile(final, 0.5), "p95": percentile(final, 0.95), "p99": percentile(final, 0.99), "max": max(final or [0])},
        "wallSeconds": round(time.monotonic() - started, 2),
    }
    print("E2E_METRICS " + json.dumps(metrics), flush=True)
    case("PERF", "100건 접수·분석 완료", {"accepted": 100, "succeeded": 100, "unresolved": 0},
         lambda: {"accepted": metrics["accepted"], "succeeded": metrics["succeeded"], "unresolved": metrics["unresolved"]})


PHASES = {
    "normal": phase_normal, "persisted": phase_persisted, "t07-send": phase_t07_send, "t07-failed": phase_t07_failed,
    "t07-recover": phase_t07_recover, "t15-accept": phase_t15_accept, "t15-db-down": phase_t15_db_down,
    "t15-db-up": phase_t15_db_up, "api": phase_api, "perf": phase_perf,
}

if __name__ == "__main__":
    if len(sys.argv) != 2 or sys.argv[1] not in PHASES:
        print(__doc__)
        sys.exit(2)
    for name in ("DEVICE_A_KEY", "DEVICE_B_KEY"):
        secret(name)
    PHASES[sys.argv[1]]()
    sys.exit(1 if failures else 0)
