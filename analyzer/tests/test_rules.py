import pytest

from rules import MODEL_VERSION, InvalidInput, analyze

BASE = [0, 1, -1, 0, 1, 0, 0]


@pytest.mark.parametrize("last, score, decision, reason", [
    (2, 0.125, "NORMAL", "BELOW_THRESHOLD"),            # T02 정상
    (12, 0.75, "REVIEW", "PEAK_AT_OR_ABOVE_THRESHOLD"),  # T02 경계값
    (-12, 0.75, "REVIEW", "PEAK_AT_OR_ABOVE_THRESHOLD"), # T02 음수 최대값
    (11, 0.6875, "NORMAL", "BELOW_THRESHOLD"),
    (32767, 1.0, "REVIEW", "PEAK_AT_OR_ABOVE_THRESHOLD"),
])
def test_rule_values(last, score, decision, reason):
    v = analyze(MODEL_VERSION, BASE + [last])
    assert (v.score, v.decision, v.reason) == (score, decision, reason)


def test_all_zero_is_normal_zero():
    v = analyze(MODEL_VERSION, [0] * 8)
    assert (v.score, v.decision) == (0.0, "NORMAL")


@pytest.mark.parametrize("version, samples", [
    ("demo-peak-v2", [0] * 8),
    ("", [0] * 8),
    (MODEL_VERSION, [0] * 7),
    (MODEL_VERSION, [0] * 2049),
    (MODEL_VERSION, [0] * 7 + [32768]),
    (MODEL_VERSION, [0] * 7 + [-32769]),
])
def test_invalid_input(version, samples):
    with pytest.raises(InvalidInput):
        analyze(version, samples)
