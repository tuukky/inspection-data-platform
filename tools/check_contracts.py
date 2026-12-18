"""DB·Docker·네트워크 없이 하는 정적 계약 검사.

Python 3.11+ 표준 라이브러리만 사용. 종료 코드 0 = 모두 PASS, 1 = 실패한 검사 있음.
"""
from __future__ import annotations

import hashlib
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
KEY_ORDER = ("type", "version", "messageId", "assetCode", "observedAt", "sampleRateHz", "samples")
SPIKE_HASH = "a6935b6f1e0fb5ec8d9475cd4468cd26cff3871f7aba3d329c605ac234560744"
THRESHOLD = 0.75


def canonical_hash(frame: dict) -> str:
    ordered = {k: frame[k] for k in KEY_ORDER}
    text = json.dumps(ordered, separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def rule(samples: list[int]) -> tuple[float, str, str]:
    score = min(1.0, max(abs(s) for s in samples) / 16)
    if score >= THRESHOLD:
        return score, "REVIEW", "PEAK_AT_OR_ABOVE_THRESHOLD"
    return score, "NORMAL", "BELOW_THRESHOLD"


def main() -> int:
    results: list[tuple[str, bool, str]] = []

    def check(name: str, ok: bool, detail: str = "") -> None:
        results.append((name, ok, detail))

    fixtures = {p.name: json.loads(p.read_text("utf-8")) for p in sorted((ROOT / "fixtures").glob("*.json"))}
    check("고정 입력 파일 존재", {"normal.json", "spike.json", "conflict.json"} <= fixtures.keys(), ",".join(fixtures))

    for name, fx in fixtures.items():
        frame, exp = fx["frame"], fx["expected"]
        check(f"{name} 키 순서", tuple(frame) == KEY_ORDER, str(tuple(frame)))
        got = canonical_hash(frame)
        check(f"{name} payloadHash", got == exp["payloadHash"], got)
        if "decision" in exp:
            score, decision, reason = rule(frame["samples"])
            check(f"{name} 판정 규칙", (score, decision, reason) == (exp["score"], exp["decision"], exp["reason"]),
                  f"{score} {decision} {reason}")

    check("spike.json 해시 일치", fixtures["spike.json"]["expected"]["payloadHash"] == SPIKE_HASH)
    spike, conflict = fixtures["spike.json"]["frame"], fixtures["conflict.json"]["frame"]
    check("conflict가 같은 messageId 사용", spike["messageId"] == conflict["messageId"])
    check("conflict의 해시가 다름", canonical_hash(spike) != canonical_hash(conflict))

    # 고정 입력이 필요 없는 T02 경계값
    for samples, want in (([0] * 7 + [-12], (0.75, "REVIEW")), ([0] * 8, (0.0, "NORMAL"))):
        score, decision, _ = rule(samples)
        check(f"판정 규칙 {samples[-1]}", (score, decision) == want, f"{score} {decision}")

    proto = (ROOT / "contracts/analysis.proto").read_text("utf-8")
    check("proto 패키지", "package inspection.v1;" in proto)
    check("proto optional score", re.search(r"optional\s+double\s+score\s*=\s*3;", proto) is not None)
    check("proto Analyze RPC", re.search(r"rpc\s+Analyze\(AnalyzeRequest\)\s+returns\s+\(AnalyzeResponse\)", proto) is not None)
    check("proto sint32 샘플", "repeated sint32 samples = 4;" in proto)

    failed = 0
    for name, ok, detail in results:
        print(f"{'PASS' if ok else 'FAIL'}  {name}" + (f"  ({detail})" if detail and not ok else ""))
        failed += not ok
    print(f"\n{len(results) - failed}/{len(results)} PASS")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
