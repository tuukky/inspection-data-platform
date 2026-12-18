"""로컬 시연. tools 컨테이너 안에서 실행한다:

  python demo.py seed | replay | outage | recover

/state/demo.json에는 ID와 기준 건수만 저장한다. `seed`를 실행할 때마다 새 기준으로 시작한다.
각 단계는 seed 기준 대비 증가량을 확인하므로 seed → replay → outage → recover 순서로 한 번씩 실행한다.
"""
from __future__ import annotations

import json
import os
import sys
import time
import uuid
from pathlib import Path
from typing import Any

from common import http, login, make_frame, wait_until
from simulator import Simulator

STATE = Path(os.environ.get("DEMO_STATE", "/state/demo.json"))
STATE_TIMEOUT = 45
BASE = [0, 1, -1, 0, 1, 0, 0]
# 각 단계 후 seed 기준 대비 기대 증가량: 접수, 처리중, 성공, 실패, 검토 필요, 결과 행
EXPECTED = {
    "seed": (2, 0, 2, 0, 1, 2),
    "replay": (2, 0, 2, 0, 1, 2),
    "outage": (3, 0, 2, 1, 1, 2),
    "recover": (3, 0, 3, 0, 1, 3),
}


def load() -> dict[str, Any]:
    if not STATE.exists():
        raise SystemExit("시연 상태가 없습니다. 먼저 `python demo.py seed`를 실행하세요")
    return json.loads(STATE.read_text("utf-8"))


def save(state: dict[str, Any]) -> None:
    STATE.parent.mkdir(parents=True, exist_ok=True)
    STATE.write_text(json.dumps(state, indent=2), "utf-8")


def summary(token: str) -> dict[str, Any]:
    res = http("GET", "/api/v1/summary", token)
    if res.status != 200:
        raise RuntimeError(f"요약 조회 HTTP {res.status}")
    return res.body


def delta(token: str, base: dict[str, Any]) -> tuple[int, ...]:
    s = summary(token)
    d = [s[k] - base[k] for k in ("total", "pending", "succeeded", "failed", "review")]
    return (*d, d[2])  # 결과 행 수 == 성공 작업 수


def detail(token: str, inspection_id: str) -> dict[str, Any]:
    res = http("GET", f"/api/v1/inspections/{inspection_id}", token)
    if res.status != 200:
        raise RuntimeError(f"상세 조회 HTTP {res.status}")
    return res.body


def wait_state(token: str, inspection_id: str, state: str) -> dict[str, Any]:
    return wait_until(lambda: (d := detail(token, inspection_id))["job"]["state"] == state and d,
                      STATE_TIMEOUT, what=f"{inspection_id} {state}")


def report(step: str, token: str, base: dict[str, Any]) -> int:
    def matches() -> tuple[int, ...] | None:
        got = delta(token, base)
        return got if got == EXPECTED[step] else None
    try:
        got = wait_until(matches, 10, what="기대 건수")
        ok = True
    except TimeoutError:
        got, ok = delta(token, base), False
    labels = ("접수", "처리중", "성공", "실패", "검토 필요", "결과 행")
    print(f"[{step}] " + ", ".join(f"{l} {g:+d}" for l, g in zip(labels, got)) + ("  OK" if ok else f"  기대 {EXPECTED[step]}"))
    return 0 if ok else 1


def send(frame: dict[str, Any]) -> dict[str, Any]:
    sim = Simulator("dev-a1")
    try:
        return sim.send(frame)
    finally:
        sim.close()


def cmd_seed() -> int:
    token = login("operator-a")
    base = summary(token)
    if base["pending"]:
        print("경고: 고객사 A에 처리 중인 작업이 있어 증가량이 다를 수 있습니다", file=sys.stderr)
    run_id = uuid.uuid4().hex[:12]
    normal = make_frame(BASE + [2], asset="PUMP-01")
    review = make_frame(BASE + [12], asset="PUMP-02")
    ids = {}
    for name, frame in (("normal", normal), ("review", review)):
        ack = send(frame)
        if ack.get("status") != "ACCEPTED":
            print(f"{name}: 예상하지 못한 응답 {ack}", file=sys.stderr)
            return 1
        ids[name] = {"messageId": frame["messageId"], "inspectionId": ack["inspectionId"], "samples": frame["samples"],
                     "assetCode": frame["assetCode"]}
        print(f"{name}: ACCEPTED {ack['inspectionId']}")
    for name in ids:
        d = wait_state(token, ids[name]["inspectionId"], "SUCCEEDED")
        print(f"{name}: {d['result']['decision']} 점수={d['result']['score']}")
    save({"runId": run_id, "baseline": {k: base[k] for k in ("total", "pending", "succeeded", "failed", "review")}, "ids": ids})
    return report("seed", token, load()["baseline"])


def cmd_replay() -> int:
    st = load()
    token = login("operator-a")
    r = st["ids"]["review"]
    frame = make_frame(r["samples"], r["messageId"], asset=r["assetCode"])
    dup = send(frame)
    changed = send({**frame, "samples": r["samples"][:-1] + [r["samples"][-1] - 1]})
    ok = dup.get("status") == "DUPLICATE" and dup.get("inspectionId") == r["inspectionId"] and changed.get("code") == "ID_CONFLICT"
    print(f"같은 ID, 같은 내용: {dup.get('status')} {dup.get('inspectionId')}")
    print(f"같은 ID, 바뀐 샘플: {changed.get('code')}")
    return report("replay", token, st["baseline"]) or (0 if ok else 1)


def cmd_outage() -> int:
    st = load()
    token = login("operator-a")
    frame = make_frame(BASE + [2], asset="PUMP-03")
    ack = send(frame)
    if ack.get("status") != "ACCEPTED":
        print(f"예상하지 못한 응답 {ack}", file=sys.stderr)
        return 1
    print(f"분석기 정지 중 접수: {ack['inspectionId']}")
    d = wait_state(token, ack["inspectionId"], "FAILED")
    print(f"{d['job']['attempt']}회 시도 후 FAILED ({d['job']['lastError']}), 결과={d['result']}")
    st["ids"]["outage"] = {"messageId": frame["messageId"], "inspectionId": ack["inspectionId"]}
    save(st)
    return report("outage", token, st["baseline"])


def cmd_recover() -> int:
    st = load()
    token = login("operator-a")
    wait_until(lambda: summary(token)["analyzerStatus"] == "ready", STATE_TIMEOUT, what="분석기 ready")
    target = st["ids"]["outage"]["inspectionId"]
    d = detail(token, target)
    res = http("POST", f"/api/v1/inspections/{target}/retry", token, {"expectedCycle": d["job"]["cycle"]})
    print(f"재처리 요청: HTTP {res.status} {res.body}")
    if res.status != 202:
        return 1
    d = wait_state(token, target, "SUCCEEDED")
    print(f"복구됨: {d['result']['decision']} 점수={d['result']['score']}")
    for e in http("GET", f"/api/v1/inspections/{target}/events", token).body["items"]:
        print(f"  {e['seq']:>2}  회차 {e['cycle']}  시도 {e['attempt']}  {e['toState']:<10} {e['code']}")
    return report("recover", token, st["baseline"])


def main(argv: list[str]) -> int:
    cmds = {"seed": cmd_seed, "replay": cmd_replay, "outage": cmd_outage, "recover": cmd_recover}
    if len(argv) != 2 or argv[1] not in cmds:
        print(__doc__)
        return 2
    started = time.monotonic()
    code = cmds[argv[1]]()
    print(f"({argv[1]} {'성공' if code == 0 else '실패'}, {time.monotonic() - started:.1f}초)")
    return code


if __name__ == "__main__":
    sys.exit(main(sys.argv))
