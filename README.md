# Industrial Inspection Data Platform

가상 검사 장비에서 TCP로 신호를 받아 PostgreSQL에 저장하고, Python 분석기가 gRPC로 판정 결과를 반환합니다.
장비는 저장이 끝나면 ACK를 받습니다. 분석기가 중단돼도 접수는 계속되며, 운영자는 실패한 작업을 웹 화면에서 다시 실행할 수 있습니다.

[장비 프로토콜](docs/protocol.md) · [검증 기록](docs/demo-results.md) · [구조도와 화면 예시](docs/overview.html)

## 실행 환경

Python 3.11 이상과 Docker Compose 2.40 이상이 필요합니다. Docker는 Linux 컨테이너 모드로 실행합니다.
아래 명령은 프로젝트 루트에서 PowerShell로 실행합니다.

## 검증

```powershell
python tools/verify.py
```

임시 Compose 프로젝트에서 계약 검사, 빌드, 단위·통합 테스트, 장애 복구와 100건 부하 테스트를 실행합니다.
결과는 `artifacts/<runId>/report.md`와 `report.json`에 남습니다. 종료 코드 0은 통과, 1은 실패, 2는 실행 환경 오류입니다.

## 로컬 실행

```powershell
python tools/init_env.py
$demo = @('compose','-p','iidp_demo','--env-file','.env','-f','compose.yaml','-f','compose.demo.yaml')
docker @demo up -d --build --wait --wait-timeout 120
docker @demo run --rm --no-deps --build tools python demo.py seed
```

[검사 화면](http://127.0.0.1:18080/) · [Swagger](http://127.0.0.1:18080/docs)

`viewer-a@example.test`로 조회하거나 `operator-a@example.test`로 재처리할 수 있습니다.
비밀번호는 `tools/init_env.py`가 생성하는 `.env`에서 확인합니다. 기존 파일은 유지됩니다.

### 중복 전송과 장애 복구

같은 PowerShell 세션에서 순서대로 한 번씩 실행합니다. 각 명령은 seed 실행 전 집계와 비교합니다.

```powershell
docker @demo run --rm --no-deps tools python demo.py replay
docker @demo stop analyzer
docker @demo run --rm --no-deps tools python demo.py outage
docker @demo start analyzer
docker @demo run --rm --no-deps tools python demo.py recover
```

`replay`는 동일 데이터와 변경된 데이터에 대한 응답(`DUPLICATE`, `ID_CONFLICT`)을 확인합니다.
`outage`는 분석 중단 시 작업이 `FAILED`에 도달할 때까지 기다립니다.
`recover`는 실패한 작업을 재처리하고 이력을 출력합니다.

화면 확인 후 `docker @demo down`으로 종료합니다.

## API

| 메서드·경로 | 권한 | 성공 응답 |
|---|---|---|
| `POST /api/v1/auth/login` | 공개 | 200 `{accessToken, expiresIn}` (30분). IP당 1분에 10회 초과 시 429 + Retry-After |
| `GET /api/v1/inspections` | VIEWER 이상 | 200 `{items, nextCursor}`. 필터 `deviceId, state, decision, from(포함), to(제외)`, `limit` ≤ 100 |
| `GET /api/v1/inspections/:id` | VIEWER 이상 | 200 상세(샘플, 작업, 결과 또는 null) |
| `GET /api/v1/inspections/:id/events` | VIEWER 이상 | 200 `{items}` (seq 순) |
| `POST /api/v1/inspections/:id/retry` | OPERATOR | 202 `{jobId, cycle, state}`. 본문 `{expectedCycle}`. 상태·회차 불일치 시 409 |
| `GET /api/v1/summary` | VIEWER 이상 | 200 고객사 전체 집계와 `analyzerStatus` |
| `GET /health/live`, `GET /health/ready` | 공개 | `{status}`. ready는 DB, 마이그레이션, HTTP, TCP가 모두 준비돼야 함 |

오류 응답은 항상 `{"code","message","requestId"}`입니다. 검사 순서는 401 → 400 → 404(고객사 범위) → 403(역할) → 409입니다.

## 접수와 중복 처리

장비가 보내는 한 줄의 JSON이 검사 한 건이다. TCP 패킷 경계와 줄 경계가 다를 수 있어 LF를 찾은 뒤 UTF-8로 디코딩한다.
인증, 프레임 제한, 해시 계산은 [장비 프로토콜](docs/protocol.md)에 정리했다.

NestJS는 원본(`inspections`), 작업(`analysis_jobs`), 첫 이벤트(`job_events`)를 한 트랜잭션에 저장한다.
커밋 후 ACK를 보내므로 장비가 ACK를 받지 못하면 같은 메시지 ID로 재전송할 수 있다.

같은 장비의 메시지 ID가 이미 있으면 저장된 해시와 비교한다. 같으면 `DUPLICATE`, 다르면 `ID_CONFLICT`를 반환한다.
동시에 들어온 요청이 유일 키에서 충돌하면 별도 SELECT로 먼저 커밋된 행을 읽는다.

## 작업 처리

PostgreSQL이 작업 큐 역할을 한다. Prisma와 직접 작성한 SQL은 같은 연결 풀을 쓴다.
워커는 `FOR UPDATE SKIP LOCKED`로 작업을 선점하고 트랜잭션을 닫은 뒤 분석기를 호출한다.
기본 설정은 동시 실행 2건, 조회 간격 500ms, 임대 시간 15초다.

- 선점할 때마다 토큰을 새로 발급한다. 결과 저장 시 행을 잠그고 상태, 토큰, 임대 만료 시각을 다시 확인한다. 만료 판단에는 DB 시각 `iidp_now()`를 쓴다.
- 일시적인 오류는 한 회차에 최초 호출을 포함해 최대 3회 시도한다. gRPC 자체 재시도는 끈다. Health와 Analyze는 재연결 시점이 어긋나지 않도록 채널을 공유한다.
- 실패한 작업은 운영자가 현재 회차를 `expectedCycle`로 보내 재처리한다. 회차가 바뀌었거나 상태가 맞지 않으면 409를 반환한다.

## 판정과 이력

[분석기](analyzer/rules.py)는 합성 신호에 `demo-peak-v1` 규칙을 적용한다.
점수는 `min(1, max(abs(sample)) / 16)`이다. 최대 절댓값이 12 이상이면 `REVIEW`, 그보다 작으면 `NORMAL`이다.
점수 0도 유효하므로 [gRPC 계약](contracts/analysis.proto)에서 score의 누락과 0을 구분한다.

상태가 바뀔 때 작업의 `event_seq`를 증가시키고 그 번호로 이벤트를 추가한다.
커밋 시 지연 제약 트리거가 성공 상태와 결과 행의 일치 여부, 이벤트 수와 마지막 상태를 검사한다.
원본, 결과, 이벤트는 추가만 허용한다. [장애 복구 기록](docs/demo-results.md)에서 재시도와 수동 복구 이력을 볼 수 있다.

## 접근 제어와 상태 확인

요청마다 DB에서 사용자의 고객사와 역할을 다시 읽는다. 다른 고객사의 검사 ID에는 404를 반환한다.
같은 고객사에서 조회 권한만 있는 사용자가 재처리를 요청하면 403을 반환한다.

`/health/ready`는 DB와 마이그레이션, HTTP·TCP 리스너를 확인한다.
분석기 장애 중에도 접수가 가능하므로 분석기 상태는 `/api/v1/summary`의 `analyzerStatus`로 따로 제공한다.
