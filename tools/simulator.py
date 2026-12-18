"""가상 검사 장비.

ACK를 3초 기다린다. 연결 끊김, 시간 초과, TEMPORARY_FAILURE일 때만 *같은* ID와 내용을 다시 보낸다.
전송은 모두 합쳐 최대 3번이고 사이에 1초, 2초를 기다린다. 다시 접속하면 다시 인증한다.
재전송 한도를 다 쓰면 확정되지 않은 ID를 출력하고 0이 아닌 종료 코드로 끝난다.

  python simulator.py --device dev-a1 --fixture normal
  python simulator.py --device dev-a1 --peak 12 --count 3
"""
from __future__ import annotations

import argparse
import json
import socket
import sys
import time
from typing import Any

from common import AuthFailed, DeviceConnection, fixture, make_frame

ACK_TIMEOUT = 3.0
BACKOFF = (1.0, 2.0)  # 2번째·3번째 전송 전 대기
MAX_SENDS = 3


class Simulator:
    def __init__(self, device_id: str, key: str | None = None):
        self.device_id, self.key = device_id, key
        self.conn: DeviceConnection | None = None
        self.resends = 0

    def _connection(self) -> DeviceConnection:
        if self.conn is None:
            self.conn = DeviceConnection(self.device_id, self.key, timeout=ACK_TIMEOUT)
        return self.conn

    def _drop(self) -> None:
        if self.conn:
            self.conn.close()
        self.conn = None

    def send(self, frame: dict[str, Any]) -> dict[str, Any]:
        """최종 응답(ack 또는 재시도 불가 오류)이나 {'type':'unresolved'}를 돌려준다."""
        last: dict[str, Any] = {"type": "unresolved", "messageId": frame["messageId"], "reason": "전송 안 됨"}
        for attempt in range(MAX_SENDS):
            if attempt:
                self.resends += 1
                time.sleep(BACKOFF[attempt - 1])
            try:
                conn = self._connection()
                started = time.monotonic()
                conn.send(frame)
                reply = conn.read(timeout=ACK_TIMEOUT)
                reply["_ackMs"] = round((time.monotonic() - started) * 1000, 2)
            except AuthFailed:
                self._drop()
                return {"type": "error", "code": "AUTH_FAILED", "messageId": None, "retryable": False}
            except (OSError, ConnectionError, socket.timeout, ValueError) as err:
                self._drop()
                last = {"type": "unresolved", "messageId": frame["messageId"], "reason": type(err).__name__}
                continue
            if reply.get("type") == "error" and reply.get("code") == "TEMPORARY_FAILURE":
                last = {"type": "unresolved", "messageId": frame["messageId"], "reason": "TEMPORARY_FAILURE"}
                continue
            reply["_sends"] = attempt + 1
            return reply
        return last

    def close(self) -> None:
        self._drop()


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--device", default="dev-a1")
    src = ap.add_mutually_exclusive_group(required=True)
    src.add_argument("--fixture", choices=["normal", "spike", "conflict"])
    src.add_argument("--peak", type=int, help="마지막 샘플이 PEAK인 새 메시지")
    ap.add_argument("--count", type=int, default=1)
    args = ap.parse_args()

    sim = Simulator(args.device)
    unresolved = []
    try:
        for _ in range(args.count):
            frame = fixture(args.fixture)["frame"] if args.fixture else make_frame([0, 1, -1, 0, 1, 0, 0, args.peak])
            reply = sim.send(frame)
            print(json.dumps({k: v for k, v in reply.items()}, ensure_ascii=False))
            if reply.get("type") == "unresolved":
                unresolved.append(frame["messageId"])
            elif reply.get("code") == "AUTH_FAILED":
                return 1
    finally:
        sim.close()
    if unresolved:
        print(json.dumps({"unresolved": unresolved}), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
