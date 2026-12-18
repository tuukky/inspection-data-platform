"""결정론적 시연 규칙 demo-peak-v1.

합성 데이터 연동 확인용일 뿐이며 물리 단위나 고장 확률을 뜻하지 않는다.
"""
from __future__ import annotations

from dataclasses import dataclass

MODEL_VERSION = "demo-peak-v1"
THRESHOLD = 0.75
FULL_SCALE = 16
MIN_SAMPLES, MAX_SAMPLES = 8, 2048
SAMPLE_MIN, SAMPLE_MAX = -32768, 32767


class InvalidInput(ValueError):
    """알 수 없는 모델 버전이나 형식이 잘못된 요청 → INVALID_ARGUMENT."""


@dataclass(frozen=True)
class Verdict:
    score: float
    decision: str  # "NORMAL" | "REVIEW"
    reason: str


def analyze(model_version: str, samples: list[int]) -> Verdict:
    if model_version != MODEL_VERSION:
        raise InvalidInput("알 수 없는 model_version")
    if not MIN_SAMPLES <= len(samples) <= MAX_SAMPLES:
        raise InvalidInput("샘플 개수가 범위를 벗어남")
    if any(s < SAMPLE_MIN or s > SAMPLE_MAX for s in samples):
        raise InvalidInput("샘플 값이 범위를 벗어남")
    score = min(1.0, max(abs(s) for s in samples) / FULL_SCALE)
    if score >= THRESHOLD:
        return Verdict(score, "REVIEW", "PEAK_AT_OR_ABOVE_THRESHOLD")
    return Verdict(score, "NORMAL", "BELOW_THRESHOLD")
