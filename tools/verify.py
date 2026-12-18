"""단일 검증 명령:  python tools/verify.py

Python 3.11+ 표준 라이브러리만 사용한다. iidp_test_<16진수 12자리> 이름의 일회용 Compose 프로젝트에서
모든 것을 빌드·기동하고 정적 검사, 단위 테스트, DB 통합 테스트, 종단 간·장애 시나리오, 소규모 부하 실행을
거쳐 artifacts/<runId>/report.{json,md}를 쓴다.

종료 코드: 0 필수 검사 모두 PASS · 1 실패한 검사 있음 · 2 인프라·선행 조건 없음.
이번 실행이 만든 두 프로젝트만 멈추거나 삭제한다.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import platform
import re
import secrets
import shutil
import subprocess
import sys
import tempfile
import time
from dataclasses import asdict, dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parent.parent
SECRET_KEYS = ("JWT_SECRET", "POSTGRES_PASSWORD", "DEVICE_A_KEY", "DEVICE_B_KEY",
               "VIEWER_A_PASSWORD", "OPERATOR_A_PASSWORD", "VIEWER_B_PASSWORD", "OPERATOR_B_PASSWORD")
REQUIRED_FILES = ("README.md", "compose.yaml", "compose.demo.yaml",
                  "contracts/analysis.proto", "backend/Dockerfile", "analyzer/Dockerfile",
                  "tools/Dockerfile", "fixtures/normal.json", "fixtures/spike.json", "fixtures/conflict.json")
WAIT = ["--wait", "--wait-timeout", "120"]
STATE_TIMEOUT, PERF_TIMEOUT, TOTAL_TIMEOUT = 45, 180, 30 * 60
CASE_IDS = [f"T{n:02d}" for n in range(1, 19)]
CASE_TITLES = {
    "T01": "첫 기동과 두 번째 기동", "T02": "정상·경계·음수·0 판정", "T03": "분할·병합 프레임", "T04": "동시 10연결 같은 메시지",
    "T05": "같은 ID 다른 내용", "T06": "잘못된 키·과대·JSON·빈 배열", "T07": "분석기 정지·재시도 소진·복구",
    "T08": "지연·잘못된 버전·응답", "T09": "RUNNING 직후 강제 종료", "T10": "고객사·역할 교차 접근",
    "T11": "동시 수동 재처리", "T12": "저장 직전 오류·커밋 직후 끊김", "T13": "같은 시각 페이지·요약",
    "T14": "만료 작업자의 늦은 콜백", "T15": "분석기 없음·DB 중단과 복귀", "T16": "프레임 경계·UTF-8·중복 키",
    "T17": "장비별 ID·키 순서·날짜", "T18": "화면·로그인 제한·API 문서",
}
INVARIANT_SQL = """
SELECT json_build_object(
 'inspectionsWithoutJob', (SELECT count(*) FROM inspections i WHERE NOT EXISTS (SELECT 1 FROM analysis_jobs j WHERE j.inspection_id = i.id)),
 'duplicateMessageKeys', (SELECT count(*) FROM (SELECT 1 FROM inspections GROUP BY device_id, message_id HAVING count(*) > 1) d),
 'eventCountMismatch', (SELECT count(*) FROM analysis_jobs j WHERE j.event_seq <> (SELECT count(*) FROM job_events e WHERE e.job_id = j.id)),
 'seqGaps', (SELECT count(*) FROM (SELECT seq, row_number() OVER (PARTITION BY job_id ORDER BY seq) rn FROM job_events) s WHERE s.seq <> s.rn),
 'succeededWithoutResult', (SELECT count(*) FROM analysis_jobs j WHERE j.state = 'SUCCEEDED' AND NOT EXISTS (SELECT 1 FROM analysis_results r WHERE r.job_id = j.id)),
 'resultWithoutSucceeded', (SELECT count(*) FROM analysis_results r JOIN analysis_jobs j ON j.id = r.job_id WHERE j.state <> 'SUCCEEDED'),
 'versionMismatch', (SELECT count(*) FROM analysis_results r JOIN analysis_jobs j ON j.id = r.job_id WHERE r.model_version <> j.model_version),
 'lastEventMismatch', (SELECT count(*) FROM analysis_jobs j JOIN job_events e ON e.job_id = j.id AND e.seq = j.event_seq
                       WHERE e.to_state <> j.state OR e.cycle <> j.cycle OR e.attempt <> j.attempt))
""".strip()


class Blocked(Exception):
    """선행 조건 없음: 의존하는 검사는 BLOCKED, 종료 코드 2."""


class StepFailed(Exception):
    """필수 명령 실패: 의존하는 검사는 BLOCKED, 종료 코드 1."""


@dataclass
class Case:
    id: str
    name: str
    status: str  # PASS | FAIL | BLOCKED
    source: str
    expected: Any = None
    observed: Any = None
    durationMs: int | None = None


@dataclass
class Step:
    name: str
    status: str = "NOT_RUN"
    durationMs: int = 0
    detail: str = ""


@dataclass
class Report:
    runId: str
    startedAt: str
    sourceChecksum: str = ""
    environment: dict[str, str] = field(default_factory=dict)
    steps: list[Step] = field(default_factory=list)
    cases: list[Case] = field(default_factory=list)
    metrics: dict[str, Any] = field(default_factory=dict)
    invariants: dict[str, Any] = field(default_factory=dict)
    cleanup: list[str] = field(default_factory=list)
    firstFailure: str | None = None
    exitCode: int | None = None


class Verifier:
    def __init__(self, keep: bool):
        self.run_id = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ") + "-" + secrets.token_hex(3)
        self.out = ROOT / "artifacts" / self.run_id
        (self.out / "logs").mkdir(parents=True, exist_ok=True)
        self.report = Report(self.run_id, datetime.now(timezone.utc).isoformat())
        self.deadline = time.monotonic() + TOTAL_TIMEOUT
        self.keep = keep
        self.tmp = Path(tempfile.mkdtemp(prefix="iidp-verify-"))
        self.secrets = {k: secrets.token_hex(32) for k in SECRET_KEYS}
        self.env_file = self.tmp / "test.env"
        self.env_file.write_text("".join(f"{k}={v}\n" for k, v in self.secrets.items()), "utf-8")
        self.projects: list[str] = []
        self.blocked = False
        self.failed_step = False

    # 공통 처리

    def child_env(self) -> dict[str, str]:
        """부모 환경변수에서 시험용 env 파일을 덮어쓰거나 Compose 대상을 바꿀 수 있는 값을 뺀 것."""
        drop = set(SECRET_KEYS) | {"COMPOSE_FILE", "COMPOSE_PROJECT_NAME", "COMPOSE_PROFILES", "COMPOSE_ENV_FILES",
                                   "DATABASE_URL", "BASE_URL", "TCP_HOST", "TCP_PORT", "ANALYZER_ADDR"}
        return {k: v for k, v in os.environ.items() if k not in drop}

    def redact(self, text: str) -> str:
        for v in self.secrets.values():
            text = text.replace(v, "***")
        return re.sub(r"(?i)(bearer\s+)[A-Za-z0-9._-]+", r"\1***", text)

    def remaining(self) -> float:
        left = self.deadline - time.monotonic()
        if left <= 0:
            raise StepFailed("전체 제한 시간(30분) 초과")
        return left

    def run(self, args: list[str], log: str, timeout: float = 600, check: bool = True) -> subprocess.CompletedProcess[str]:
        timeout = min(timeout, self.remaining())
        started = time.monotonic()
        try:
            proc = subprocess.run(args, cwd=ROOT, env=self.child_env(), capture_output=True, text=True,
                                  encoding="utf-8", errors="replace", timeout=timeout)
        except subprocess.TimeoutExpired as err:
            self._log(log, args, f"시간 초과 ({timeout:.0f}초)\n{err.stdout or ''}\n{err.stderr or ''}")
            raise StepFailed(f"{log}: {timeout:.0f}초 후 시간 초과") from None
        self._log(log, args, f"종료 코드 {proc.returncode}, {time.monotonic() - started:.1f}초\n--- 표준 출력\n{proc.stdout}\n--- 표준 오류\n{proc.stderr}")
        if check and proc.returncode != 0:
            raise StepFailed(f"{log}: 종료 코드 {proc.returncode}: {self.redact(proc.stderr.strip()[-400:])}")
        return proc

    def _log(self, name: str, args: list[str], body: str) -> None:
        path = self.out / "logs" / f"{name}.log"
        with path.open("a", encoding="utf-8") as fh:
            fh.write(self.redact(f"$ {' '.join(args)}\n{body}\n\n"))

    def compose(self, project: str, *args: str) -> list[str]:
        return ["docker", "compose", "-p", project, "--env-file", str(self.env_file), "-f", "compose.yaml",
                "--profile", "test", "--profile", "tools", *args]

    def case(self, cid: str, name: str, status: str, source: str, expected: Any = None, observed: Any = None,
             duration_ms: int | None = None) -> None:
        self.report.cases.append(Case(cid, name, status, source, expected, observed, duration_ms))
        if status == "FAIL" and not self.report.firstFailure:
            self.report.firstFailure = f"{cid} {name}: {observed}"
        mark = {"PASS": "ok  ", "FAIL": "FAIL", "BLOCKED": "skip"}[status]
        print(f"    [{mark}] {cid} {name}")

    def step(self, name: str, fn) -> bool:
        st = Step(name)
        self.report.steps.append(st)
        print(f"\n== {name}")
        if self.blocked or self.failed_step:
            st.status = "BLOCKED"
            st.detail = "선행 단계가 끝나지 않음"
            print("   BLOCKED (선행 단계가 끝나지 않음)")
            return False
        started = time.monotonic()
        try:
            fn()
            st.status = "PASS"
        except Blocked as err:
            st.status, st.detail, self.blocked = "BLOCKED", str(err), True
            print(f"   BLOCKED: {err}")
        except StepFailed as err:
            st.status, st.detail, self.failed_step = "FAIL", str(err), True
            self.report.firstFailure = self.report.firstFailure or f"{name}: {err}"
            print(f"   FAIL: {err}")
        st.durationMs = round((time.monotonic() - started) * 1000)
        return st.status == "PASS"

    def new_project(self, kind: str) -> str:
        name = f"iidp_test_{secrets.token_hex(6)}"
        existing = self.run(["docker", "compose", "ls", "-a", "--format", "json"], "compose-ls", 60)
        names = {p.get("Name") for p in json.loads(existing.stdout or "[]")}
        if name in names:
            raise StepFailed(f"Compose 프로젝트 {name}가 이미 있음")
        self.projects.append(name)
        print(f"   {kind} 프로젝트: {name}")
        return name

    def psql(self, project: str, sql: str, log: str) -> str:
        proc = self.run(self.compose(project, "exec", "-T", "db", "psql", "-U", "iidp", "-d", "iidp", "-tA",
                                     "-v", "ON_ERROR_STOP=1", "-c", sql), log, 60)
        return proc.stdout.strip()

    def e2e(self, project: str, phase: str, timeout: float = 240) -> bool:
        proc = self.run(self.compose(project, "run", "--rm", "--no-deps", "-e", f"RUN_ID={self.run_id}",
                                     "tools", "python", "e2e.py", phase), f"e2e-{phase}", timeout, check=False)
        found = False
        for line in proc.stdout.splitlines():
            if line.startswith("E2E_CASE "):
                c = json.loads(line[9:])
                found = True
                self.case(c["id"], c["name"], c["status"], f"e2e:{phase}", c["expected"], c["observed"], c["durationMs"])
            elif line.startswith("E2E_METRICS "):
                self.report.metrics = json.loads(line[12:])
        if not found:
            self.case("E2E", f"단계 {phase}에서 결과가 나오지 않음", "FAIL", f"e2e:{phase}", "사례",
                      self.redact(proc.stderr.strip()[-300:]))
        return proc.returncode == 0

    # 단계

    def step0(self) -> None:
        self.report.environment = {"python": platform.python_version(), "platform": platform.platform()}
        if sys.version_info < (3, 11):
            raise Blocked("Python 3.11 이상 필요")
        missing = [f for f in REQUIRED_FILES if not (ROOT / f).is_file()]
        if missing:
            raise StepFailed(f"필수 파일 없음: {', '.join(missing)}")
        self.report.sourceChecksum = source_checksum()

        proc = self.run([sys.executable, str(ROOT / "tools/check_contracts.py")], "check-contracts", 60, check=False)
        self.case("STATIC", "계약 해시·고정 입력·proto 검사", "PASS" if proc.returncode == 0 else "FAIL", "step0",
                  "모두 PASS", proc.stdout.strip().splitlines()[-1] if proc.stdout.strip() else proc.stderr[-200:])

        if not shutil.which("docker"):
            raise Blocked("docker 명령을 찾을 수 없음")
        ver = self.run(["docker", "compose", "version", "--short"], "compose-version", 60, check=False)
        self.report.environment["compose"] = ver.stdout.strip()
        m = re.match(r"v?(\d+)\.(\d+)", ver.stdout.strip())
        if ver.returncode != 0 or not m or (int(m[1]), int(m[2])) < (2, 40):
            raise Blocked(f"Docker Compose v2.40 이상 필요 (발견: {ver.stdout.strip() or '없음'})")

        demo = ["docker", "compose", "-p", "iidp_demo_configcheck", "--env-file", str(self.env_file), "-f", "compose.yaml",
                "-f", "compose.demo.yaml"]
        ok_demo = self.run([*demo, "config", "-q"], "config-demo", 60, check=False).returncode == 0
        self.case("STATIC", "시연용 Compose 설정 유효", "PASS" if ok_demo else "FAIL", "step0", True, ok_demo)
        test_cfg = self.run(self.compose("iidp_test_configcheck", "config", "--format", "json"), "config-test", 60, check=False)
        ok_test, problems = test_cfg.returncode == 0, []
        if ok_test:
            cfg = json.loads(test_cfg.stdout)
            problems += [f"{n}이(가) 호스트 포트를 공개함" for n, s in cfg.get("services", {}).items() if s.get("ports")]
            problems += [f"{n}에 container_name 있음" for n, s in cfg.get("services", {}).items() if s.get("container_name")]
            problems += [f"볼륨 {n}이(가) 외부 볼륨임" for n, v in (cfg.get("volumes") or {}).items() if v and v.get("external")]
        self.case("STATIC", "시험용 Compose 설정 유효, 호스트 포트·외부 볼륨 없음",
                  "PASS" if ok_test and not problems else "FAIL", "step0", [], problems if ok_test else "설정 검사 실패")
        if not ok_test or problems:
            raise StepFailed("시험용 Compose 설정이 거부됨")

        info = self.run(["docker", "info", "--format", "{{.OSType}} {{.ServerVersion}}"], "docker-info", 60, check=False)
        if info.returncode != 0 or not info.stdout.startswith("linux"):
            raise Blocked("Docker Linux 엔진에 연결할 수 없음 (Docker Desktop을 켜야 함)")
        self.report.environment["dockerServer"] = info.stdout.strip()

    def step1(self) -> None:
        p = self.int_project = self.new_project("통합 시험")
        self.run(self.compose(p, "build", "backend-test", "analyzer-test", "migrate"), "build-test-images", 1200)
        for svc, name in (("backend-test", "타입 검사·빌드·Jest 단위"), ("analyzer-test", "protobuf 생성·pytest")):
            proc = self.run(self.compose(p, "run", "--rm", "--no-deps", svc), f"unit-{svc}", 600, check=False)
            summary = [l for l in (proc.stdout + proc.stderr).splitlines() if re.search(r"Tests:|passed|failed", l)]
            self.case("UNIT", f"{svc}: {name}", "PASS" if proc.returncode == 0 else "FAIL", "step1", "종료 코드 0",
                      self.redact(summary[-1].strip()) if summary else f"종료 코드 {proc.returncode}")
            if proc.returncode != 0:
                raise StepFailed(f"{svc} 단위 검사 실패")

    def step2(self) -> None:
        p = self.int_project
        try:
            self.run(self.compose(p, "up", "-d", *WAIT, "db", "analyzer"), "int-up", 300)
            self.run(self.compose(p, "run", "--rm", "--no-deps", "migrate"), "int-migrate", 300)
            proc = self.run(self.compose(p, "run", "--rm", "--no-deps", "backend-test", "node", "--experimental-vm-modules",
                                         "node_modules/jest/bin/jest.js", "--selectProjects", "integration", "--runInBand", "--forceExit", "--json"),
                            "int-jest", 900, check=False)
            parsed = parse_jest_json(proc.stdout)
            if not parsed:  # 보고서가 없거나 테스트가 0건 (스위트 로딩 실패)
                self.case("INT", "통합 스위트가 테스트를 실행함", "FAIL", "step2", "테스트가 포함된 jest --json",
                          f"종료 코드 {proc.returncode}, 테스트 {0 if parsed is not None else '보고서 없음'}")
            else:
                for cid, name, status, dur in parsed:
                    self.case(cid, name, status, "jest:integration", "통과", {"PASS": "통과", "FAIL": "실패"}.get(status, "미실행"), dur)
            inv = json.loads(self.psql(p, INVARIANT_SQL, "int-invariants"))
            self.report.invariants["integration"] = inv
            self.case("GLOBAL", "통합 테스트 뒤 전역 불변식", "PASS" if not any(inv.values()) else "FAIL", "step2",
                      "모두 0", inv)
            if proc.returncode != 0:
                raise StepFailed("통합 테스트 실패")
        finally:
            self.cleanup(p)

    def step3(self) -> None:
        p = self.e2e_project = self.new_project("종단 간 시험")
        self.run(self.compose(p, "build", "app", "migrate", "analyzer", "tools"), "e2e-build", 1200)
        self.run(self.compose(p, "up", "-d", *WAIT, "db", "analyzer"), "e2e-up-deps", 300)
        self.run(self.compose(p, "up", "-d", *WAIT, "app"), "e2e-up-app", 300)
        mig = self.run(self.compose(p, "ps", "-a", "--format", "json", "migrate"), "e2e-migrate-state", 60)
        rows = [json.loads(l) for l in mig.stdout.splitlines() if l.strip().startswith("{")] or json.loads(mig.stdout or "[]")
        exit_codes = [r.get("ExitCode") for r in (rows if isinstance(rows, list) else [rows])]
        self.case("T01", "첫 기동: app보다 먼저 migrate 완료", "PASS" if exit_codes == [0] else "FAIL", "step3", [0], exit_codes)
        applied = self.psql(p, "SELECT string_agg(migration_name, ',' ORDER BY migration_name) FROM _prisma_migrations WHERE finished_at IS NOT NULL", "e2e-migrations")
        self.case("T01", "마이그레이션 001·002 적용", "PASS" if applied == "001_base_schema,002_job_indexes_and_constraints" else "FAIL",
                  "step3", "001_base_schema,002_job_indexes_and_constraints", applied)
        if not self.e2e(p, "normal"):
            raise StepFailed("정상 종단 간 흐름 실패")

    def step4(self) -> None:
        p = self.e2e_project
        counts_sql = "SELECT json_build_object('tenants',(SELECT count(*) FROM tenants),'devices',(SELECT count(*) FROM devices)," \
                     "'users',(SELECT count(*) FROM users),'inspections',(SELECT count(*) FROM inspections))"
        before = json.loads(self.psql(p, counts_sql, "t01-before"))
        self.run(self.compose(p, "run", "--rm", "--no-deps", "migrate"), "t01-migrate-again", 300)
        self.run(self.compose(p, "restart", "app"), "t01-restart", 120)
        self.run(self.compose(p, "up", "-d", *WAIT, "app"), "t01-wait-app", 300)
        after = json.loads(self.psql(p, counts_sql, "t01-after"))
        want = {"tenants": 2, "devices": 2, "users": 4, "inspections": before["inspections"]}
        self.case("T01", "두 번째 기동: seed 재실행 시 중복 없음, 데이터 유지", "PASS" if after == want else "FAIL",
                  "step4", want, after)
        self.e2e(p, "persisted")

        # T07: 분석기 정지 → 재시도 소진 → 수동 재처리로 복구
        self.run(self.compose(p, "stop", "analyzer"), "t07-stop-analyzer", 120)
        self.e2e(p, "t07-send")
        self.e2e(p, "t07-failed", STATE_TIMEOUT + 60)
        self.run(self.compose(p, "start", "analyzer"), "t07-start-analyzer", 120)
        self.run(self.compose(p, "up", "-d", *WAIT, "analyzer"), "t07-wait-analyzer", 300)
        self.e2e(p, "t07-recover", STATE_TIMEOUT * 2 + 60)

        # T15a: 분석기가 꺼진 상태에서 app 재시작
        self.run(self.compose(p, "stop", "analyzer"), "t15-stop-analyzer", 120)
        self.run(self.compose(p, "restart", "app"), "t15-restart-app", 120)
        self.run(self.compose(p, "up", "-d", *WAIT, "--no-deps", "app"), "t15-wait-app", 300)
        self.e2e(p, "t15-accept")
        self.run(self.compose(p, "start", "analyzer"), "t15-start-analyzer", 120)
        self.run(self.compose(p, "up", "-d", *WAIT, "analyzer"), "t15-wait-analyzer", 300)

        # T15b: app 재설치 없이 DB 중단과 복귀
        self.run(self.compose(p, "stop", "db"), "t15-stop-db", 120)
        self.e2e(p, "t15-db-down", STATE_TIMEOUT + 60)
        self.run(self.compose(p, "start", "db"), "t15-start-db", 120)
        self.run(self.compose(p, "up", "-d", *WAIT, "--no-deps", "db"), "t15-wait-db", 300)
        self.e2e(p, "t15-db-up", STATE_TIMEOUT + 60)

        self.e2e(p, "api")
        self.case("T18", "실제 브라우저 화면 확인 (verify 범위 밖, 시연에서 별도 확인)", "BLOCKED", "수동", "브라우저 확인", "verify에서 미확인")

    def step5(self) -> None:
        p = self.e2e_project
        try:
            self.e2e(p, "perf", PERF_TIMEOUT + 240)
            inv = json.loads(self.psql(p, INVARIANT_SQL, "e2e-invariants"))
            self.report.invariants["e2e"] = inv
            self.case("GLOBAL", "종단 간·부하 실행 뒤 전역 불변식", "PASS" if not any(inv.values()) else "FAIL", "step5", "모두 0", inv)
        finally:
            self.cleanup(p)

    # 정리와 보고서

    def cleanup(self, project: str) -> None:
        if project not in self.projects or self.keep:
            return
        try:
            proc = subprocess.run(self.compose(project, "down", "-v", "--remove-orphans", "--rmi", "local"), cwd=ROOT,
                                  env=self.child_env(), capture_output=True, text=True, timeout=300)
            self.report.cleanup.append(f"{project}: {'삭제함' if proc.returncode == 0 else f'종료 코드 {proc.returncode}'}")
            self._log(f"cleanup-{project}", ["docker", "compose", "-p", project, "down", "-v"], proc.stdout + proc.stderr)
        except subprocess.TimeoutExpired:
            self.report.cleanup.append(f"{project}: 정리 시간 초과")
        self.projects.remove(project)

    def finish(self) -> int:
        for p in list(self.projects):
            self.cleanup(p)
        shutil.rmtree(self.tmp, ignore_errors=True)
        statuses = {c.status for c in self.report.cases} | {s.status for s in self.report.steps}
        not_run = any(c.source == "미도달" for c in self.report.cases)  # 건너뛴 사례는 절대 통과로 세지 않음
        code = 1 if "FAIL" in statuses else 2 if (self.blocked or not_run or "BLOCKED" in {s.status for s in self.report.steps}) else 0
        self.report.exitCode = code
        (self.out / "report.json").write_text(json.dumps(asdict(self.report), indent=2, ensure_ascii=False, default=str), "utf-8")
        (self.out / "report.md").write_text(render_markdown(self.report), "utf-8")
        print(f"\n보고서: {self.out / 'report.md'}")
        print(f"종료 코드 {code} ({ {0: '필수 검사 모두 PASS', 1: '검증 실패', 2: '인프라·선행 조건 없음'}[code] })")
        return code


def parse_jest_json(stdout: str) -> list[tuple[str, str, str, int | None]] | None:
    start = stdout.find('{"num')
    if start < 0:
        return None
    try:
        data = json.loads(stdout[start:])
    except ValueError:
        return None
    out = []
    for suite in data.get("testResults", []):
        for a in suite.get("assertionResults", []):
            # 한글이 바로 붙어도 사례 ID를 찾도록 \b 대신 영숫자 경계만 본다 (예: "T14와")
            m = re.search(r"(?<![A-Za-z0-9])T(\d{2})(?!\d)", a.get("fullName", ""))
            status = {"passed": "PASS", "failed": "FAIL"}.get(a.get("status"), "BLOCKED")
            out.append((f"T{m[1]}" if m else "INT", a.get("fullName", ""), status, a.get("duration")))
    return out


def source_checksum() -> str:
    h = hashlib.sha256()
    skip = {"node_modules", "dist", "generated", ".venv", "__pycache__", ".pytest_cache", "artifacts", ".git", ".bkit", ".claude"}
    # 제외할 디렉터리는 순회하지 않고 해시 입력 순서는 기존과 동일하게 유지한다.
    paths = []
    for base, dirs, names in os.walk(ROOT):
        dirs[:] = [d for d in dirs if d not in skip]
        paths.extend(Path(base) / name for name in names if name not in skip and not name.startswith(".env"))
    for path in sorted(paths):
        if path.is_file():
            h.update(path.relative_to(ROOT).as_posix().encode())
            h.update(path.read_bytes())
    return h.hexdigest()


def render_markdown(r: Report) -> str:
    lines = [f"# 검증 보고서 {r.runId}", "", f"- 시작: {r.startedAt}", f"- 종료 코드: **{r.exitCode}**",
             f"- 소스 체크섬: `{r.sourceChecksum}`",
             "- 환경: " + ", ".join(f"{k} {v}" for k, v in r.environment.items()), ""]
    if r.firstFailure:
        lines += [f"**첫 실패:** {r.firstFailure}", ""]
    lines += ["## 단계", "", "| 단계 | 상태 | 초 | 상세 |", "|---|---|---:|---|"]
    lines += [f"| {s.name} | {s.status} | {s.durationMs / 1000:.1f} | {s.detail} |" for s in r.steps]
    lines += ["", "## 검증 시나리오", "", "| ID | 시나리오 | 결과 | 검사 (통과/실패/BLOCKED) |", "|---|---|---|---|"]
    for cid in CASE_IDS:
        cs = [c for c in r.cases if c.id == cid]
        n = {s: sum(c.status == s for c in cs) for s in ("PASS", "FAIL", "BLOCKED")}
        overall = "FAIL" if n["FAIL"] else "PASS" if n["PASS"] and not n["BLOCKED"] else \
            "PASS (일부 미확인)" if n["PASS"] else "BLOCKED" if cs else "미실행"
        lines.append(f"| {cid} | {CASE_TITLES[cid]} | {overall} | {n['PASS']}/{n['FAIL']}/{n['BLOCKED']} |")
    lines += ["", "## 전체 검사", "", "| ID | 검사 | 상태 | 출처 | 기대 | 관측 | ms |", "|---|---|---|---|---|---|---:|"]
    cell = lambda v: json.dumps(v, ensure_ascii=False, default=str)[:160].replace("|", "\\|")  # noqa: E731
    for c in r.cases:
        lines.append(f"| {c.id} | {c.name.replace('|', '/')} | {c.status} | {c.source} | {cell(c.expected)} | {cell(c.observed)} | {c.durationMs or ''} |")
    if r.metrics:
        lines += ["", "## 부하 실행 (실측, 사전 목표 없음)", "", "```json", json.dumps(r.metrics, indent=2), "```"]
    if r.invariants:
        lines += ["", "## 전역 불변식", "", "```json", json.dumps(r.invariants, indent=2), "```"]
    lines += ["", "## 정리", ""] + [f"- {c}" for c in r.cleanup or ["정리할 것 없음"]]
    return "\n".join(lines) + "\n"


def main() -> int:
    ap = argparse.ArgumentParser(description="전체 검증 실행.")
    ap.add_argument("--keep", action="store_true", help="디버깅용으로 시험 프로젝트를 지우지 않고 남김")
    args = ap.parse_args()
    v = Verifier(args.keep)
    print(f"실행 {v.run_id} -> {v.out}")
    try:
        v.step("0 입력·계약·환경·Compose 설정", v.step0)
        v.step("1 컨테이너 안 단위 검사 (DB 없음)", v.step1)
        v.step("2 격리 프로젝트에서 DB 통합 테스트", v.step2)
        v.step("3 새 종단 간 프로젝트: 기동과 정상 흐름", v.step3)
        v.step("4 재시작·장애·나머지 시나리오", v.step4)
        v.step("5 부하 실행·불변식·정리", v.step5)
        for cid in CASE_IDS:
            if not any(c.id == cid for c in v.report.cases):
                v.case(cid, CASE_TITLES[cid], "BLOCKED", "미도달", None, "미실행")
    except KeyboardInterrupt:
        print("중단됨", file=sys.stderr)
        v.failed_step = True
    finally:
        code = v.finish()
    return code


if __name__ == "__main__":
    sys.exit(main())
