"""simulator/demo/e2e 공통 도구 (표준 라이브러리만, Python 3.11+).

app과는 TCP와 HTTP로만 통신한다. 키·비밀번호·토큰은 절대 출력하지 않는다.
"""
from __future__ import annotations

import json
import os
import socket
import time
import urllib.error
import urllib.request
import uuid
from pathlib import Path
from typing import Any, Callable

HERE = Path(__file__).resolve().parent
BASE_URL = os.environ.get("BASE_URL", "http://127.0.0.1:18080").rstrip("/")
TCP_HOST = os.environ.get("TCP_HOST", "127.0.0.1")
TCP_PORT = int(os.environ.get("TCP_PORT", "19001"))

DEVICES = {"dev-a1": "DEVICE_A_KEY", "dev-b1": "DEVICE_B_KEY"}
ACCOUNTS = {
    "viewer-a": ("viewer-a@example.test", "VIEWER_A_PASSWORD"),
    "operator-a": ("operator-a@example.test", "OPERATOR_A_PASSWORD"),
    "viewer-b": ("viewer-b@example.test", "VIEWER_B_PASSWORD"),
    "operator-b": ("operator-b@example.test", "OPERATOR_B_PASSWORD"),
}


def secret(name: str) -> str:
    value = os.environ.get(name)
    if not value:
        raise SystemExit(f"환경변수 {name}가 필요합니다")
    return value


def device_key(device_id: str) -> str:
    return secret(DEVICES[device_id])


def fixture(name: str) -> dict[str, Any]:
    for base in (HERE / "fixtures", HERE.parent / "fixtures"):
        path = base / f"{name}.json"
        if path.is_file():
            return json.loads(path.read_text("utf-8"))
    raise FileNotFoundError(name)


def make_frame(samples: list[int], message_id: str | None = None, asset: str = "PUMP-01",
               observed_at: str = "2026-12-16T06:00:00.000Z", rate: int = 1000) -> dict[str, Any]:
    return {"type": "inspection", "version": 1, "messageId": message_id or str(uuid.uuid4()),
            "assetCode": asset, "observedAt": observed_at, "sampleRateHz": rate, "samples": samples}


# HTTP

class HttpResult:
    def __init__(self, status: int, headers: dict[str, str], body: Any):
        self.status, self.headers, self.body = status, headers, body

    def __repr__(self) -> str:
        return f"HttpResult({self.status}, {self.body!r})"


def http(method: str, path: str, token: str | None = None, body: Any = None, timeout: float = 5.0) -> HttpResult:
    data = None if body is None else json.dumps(body).encode("utf-8")
    req = urllib.request.Request(BASE_URL + path, data=data, method=method)
    req.add_header("content-type", "application/json")
    if token:
        req.add_header("authorization", f"Bearer {token}")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as res:
            raw = res.read()
            return HttpResult(res.status, {k.lower(): v for k, v in res.headers.items()}, _json(raw))
    except urllib.error.HTTPError as err:
        raw = err.read()
        return HttpResult(err.code, {k.lower(): v for k, v in err.headers.items()}, _json(raw))


def _json(raw: bytes) -> Any:
    if not raw:
        return None
    try:
        return json.loads(raw)
    except ValueError:
        return raw.decode("utf-8", "replace")


def login(account: str) -> str:
    email, var = ACCOUNTS[account]
    res = http("POST", "/api/v1/auth/login", body={"email": email, "password": secret(var)})
    if res.status != 200:
        raise RuntimeError(f"{account} 로그인 실패: HTTP {res.status}")
    return res.body["accessToken"]


def wait_until(fn: Callable[[], Any], timeout: float, every: float = 0.5, what: str = "조건") -> Any:
    deadline = time.monotonic() + timeout
    last: Any = None
    while True:
        try:
            last = fn()
            if last:
                return last
        except (OSError, urllib.error.URLError) as err:
            last = err
        if time.monotonic() >= deadline:
            raise TimeoutError(f"{what}을(를) {timeout}초 기다렸지만 시간 초과 (마지막 값: {last!r})")
        time.sleep(every)


# TCP

class AuthFailed(Exception):
    """hello에 AUTH_FAILED 응답: 재전송하지 않는다."""


class DeviceConnection:
    """인증된 장비 연결 하나. 각 줄은 LF로 끝나는 UTF-8 JSON."""

    def __init__(self, device_id: str, key: str | None = None, host: str = TCP_HOST, port: int = TCP_PORT,
                 timeout: float = 3.0):
        self.device_id = device_id
        self.sock = socket.create_connection((host, port), timeout=timeout)
        self.sock.settimeout(timeout)
        self.buf = b""
        self.send({"type": "hello", "version": 1, "deviceId": device_id, "key": key or device_key(device_id)})
        reply = self.read()
        if reply.get("type") != "ready":
            self.close()
            if reply.get("code") == "AUTH_FAILED":
                raise AuthFailed("AUTH_FAILED")
            raise ConnectionError(f"hello 거부: {reply.get('code')}")  # 예: TEMPORARY_FAILURE는 재시도 가능

    def send(self, obj: Any) -> None:
        self.sock.sendall(json.dumps(obj, separators=(",", ":")).encode("utf-8") + b"\n")

    def send_raw(self, data: bytes) -> None:
        self.sock.sendall(data)

    def read(self, timeout: float | None = None) -> dict[str, Any]:
        if timeout is not None:
            self.sock.settimeout(timeout)
        while b"\n" not in self.buf:
            chunk = self.sock.recv(65536)
            if not chunk:
                raise ConnectionError("연결이 닫힘")
            self.buf += chunk
        line, self.buf = self.buf.split(b"\n", 1)
        return json.loads(line)

    def is_closed(self, timeout: float = 2.0) -> bool:
        self.sock.settimeout(timeout)
        try:
            return self.sock.recv(1) == b""
        except (ConnectionResetError, ConnectionAbortedError):
            return True
        except socket.timeout:
            return False

    def close(self) -> None:
        try:
            self.sock.close()
        except OSError:
            pass

    def __enter__(self) -> "DeviceConnection":
        return self

    def __exit__(self, *exc: object) -> None:
        self.close()


def percentile(values: list[float], p: float) -> float | None:
    """최근접 순위 방식: 작은 쪽에서 ceil(p*n)번째 값."""
    if not values:
        return None
    ordered = sorted(values)
    import math
    return ordered[max(1, math.ceil(p * len(ordered))) - 1]
