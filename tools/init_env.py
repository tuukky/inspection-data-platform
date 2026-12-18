"""시연용 .env를 한 번만 만든다. 이미 있는 파일은 절대 덮어쓰지 않는다.

Python 3.11+ 표준 라이브러리만 사용. 변수 이름만 출력하고 값은 출력하지 않는다.
"""
from __future__ import annotations

import secrets
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
KEYS = (
    "JWT_SECRET", "POSTGRES_PASSWORD", "DEVICE_A_KEY", "DEVICE_B_KEY",
    "VIEWER_A_PASSWORD", "OPERATOR_A_PASSWORD", "VIEWER_B_PASSWORD", "OPERATOR_B_PASSWORD",
)


def present_keys(path: Path) -> set[str]:
    keys = set()
    for line in path.read_text("utf-8").splitlines():
        line = line.strip()
        if line and not line.startswith("#") and "=" in line:
            k, v = line.split("=", 1)
            if v.strip():
                keys.add(k.strip())
    return keys


def main(argv: list[str]) -> int:
    path = Path(argv[1]) if len(argv) > 1 else ROOT / ".env"
    if path.exists():
        missing = [k for k in KEYS if k not in present_keys(path)]
        if missing:
            print(f"{path.name}이(가) 이미 있지만 다음 키가 없습니다: {', '.join(missing)}. 덮어쓰지 않습니다.", file=sys.stderr)
            return 2
        print(f"{path.name}에 모든 키가 이미 있습니다. 할 일이 없습니다.")
        return 0
    body = "".join(f"{k}={secrets.token_hex(32)}\n" for k in KEYS)
    path.write_text(body, "utf-8", newline="\n")
    print(f"{path.name} 생성, 포함한 키: {', '.join(KEYS)}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
