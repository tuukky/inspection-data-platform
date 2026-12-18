# 시연·검증 결과

2026-12-17에 실행한 `python tools/verify.py` 결과입니다.

| 항목 | 값 |
|---|---|
| 실행 ID | `20261216T162640Z-13a25e` (2026-12-16 16:26 UTC = 2026-12-17 01:26 KST) |
| 종료 코드 | **0** (필수 검사 모두 PASS) |
| 소스 체크섬 | `54bd8924…c9d21f` |
| 환경 | Windows 11, Docker Engine linux 29.0.1, Compose 2.40.3-desktop.1, Python 3.13.5(호스트) |
| 검사 | PASS 67, FAIL 0, verify에서 미확인 1 (실제 브라우저 화면, 아래에서 별도 확인) |
| 정리 | 시험 프로젝트 2개(`iidp_test_ceb922677457`, `iidp_test_5155b482f389`)를 볼륨·로컬 이미지까지 삭제 |

## 단계

| 단계 | 결과 | 시간 |
|---|---|---|
| 0 입력·계약·환경·Compose 설정 | PASS | 5.9초 |
| 1 컨테이너 안 단위 검사 (backend `npm run check`, analyzer pytest) | PASS | 48.3초 |
| 2 격리 프로젝트에서 DB 통합 테스트 (Jest, 실제 PostgreSQL 16 + 분석기) | PASS | 92.2초 |
| 3 새 종단 간 프로젝트: 기동과 정상 흐름 | PASS | 27.6초 |
| 4 재시작·장애·나머지 시나리오 | PASS | 60.8초 |
| 5 부하 실행·불변식·정리 | PASS | 10.9초 |

## 검증 시나리오

| ID | 시나리오 | 결과 | 검사 통과/실패/미확인 |
|---|---|---|---|
| T01 | 첫 기동과 두 번째 기동 | PASS | 5/0/0 |
| T02 | 정상·경계·음수·0 판정 | PASS | 2/0/0 |
| T03 | 분할·병합 프레임 | PASS | 1/0/0 |
| T04 | 동시 10연결 같은 메시지 | PASS | 1/0/0 |
| T05 | 같은 ID 다른 내용 | PASS | 2/0/0 |
| T06 | 잘못된 키·과대·JSON·빈 배열 | PASS | 2/0/0 |
| T07 | 분석기 정지·재시도 소진·복구 | PASS | 7/0/0 |
| T08 | 지연·잘못된 버전·응답 | PASS | 1/0/0 |
| T09 | RUNNING 직후 강제 종료 | PASS | 1/0/0 |
| T10 | 고객사·역할 교차 접근 | PASS | 9/0/0 |
| T11 | 동시 수동 재처리 | PASS | 2/0/0 |
| T12 | 저장 직전 오류·커밋 직후 끊김 | PASS | 2/0/0 |
| T13 | 같은 시각 페이지·요약 | PASS | 3/0/0 |
| T14 | 만료 작업자의 늦은 콜백 | PASS | 4/0/0 |
| T15 | 분석기 없음·DB 중단과 복귀 | PASS | 8/0/0 |
| T16 | 프레임 경계·UTF-8·중복 키 | PASS | 1/0/0 |
| T17 | 장비별 ID·키 순서·날짜 | PASS | 2/0/0 |
| T18 | 화면·로그인 제한·API 문서 | PASS (화면은 아래 브라우저 확인) | 6/0/1 |

## 장애 복구: T07 이벤트 이력 (종단 간, 실제 분석기 컨테이너를 멈췄다가 다시 켬)

| seq | 회차 | 시도 | 상태 | 사유 |
|---|---|---|---|---|
| 1 | 1 | 0 | QUEUED | ACCEPTED |
| 2 | 1 | 1 | RUNNING | CLAIMED |
| 3 | 1 | 1 | RETRY_WAIT | UNAVAILABLE |
| 4 | 1 | 2 | RUNNING | CLAIMED |
| 5 | 1 | 2 | RETRY_WAIT | UNAVAILABLE |
| 6 | 1 | 3 | RUNNING | CLAIMED |
| 7 | 1 | 3 | FAILED | UNAVAILABLE |
| 8 | 2 | 0 | QUEUED | MANUAL_RETRY |
| 9 | 2 | 1 | RUNNING | CLAIMED |
| 10 | 2 | 1 | SUCCEEDED | COMPLETED |

복구 후 결과: 점수 0.125, NORMAL, 결과 행 1개.

## 부하 테스트

메시지 100건, 연결 4개, 시드 42, 메시지당 샘플 256개, app 프로세스 1개, 로컬 Docker Desktop.

| 지표 | 값 |
|---|---|
| 접수 / 미확정 / 재전송 | 100 / 0 / 0 |
| 성공 / 실패 / 미완료 | 100 / 0 / 0 |
| ACK 응답 시간 p50 / p95 / p99 / 최대 | 15.0 / 28.1 / 48.0 / 50.5 ms |
| 최종 처리 시간(접수 → 분석 완료) p50 / p95 / p99 / 최대 | 911 / 1590 / 1616 / 1624 ms |
| 전체 소요 | 3.27초 |

- 이번 실행은 시연 환경(`iidp_demo`)이 같은 PC에서 함께 돌던 중이었습니다. 시연 환경이 꺼져 있던 이전 실행(`20261216T161818Z-1ae150`)에서는 ACK p50 8.6 / p95 17.7ms, 최종 처리 p50 694 / p95 1137ms였습니다.
- 로컬 환경에서 한 번씩 측정한 값이므로 두 실행의 차이를 시연 환경의 영향으로 단정할 수 없습니다.

## 전역 불변식 (통합 테스트 뒤, 종단 간 프로젝트 뒤)

두 DB 모두 8개 검사가 0이었습니다: 작업 없는 원본, 중복 메시지 키, 이벤트 수 ≠ event_seq, seq 빈틈,
결과 없는 SUCCEEDED, SUCCEEDED 아닌 결과, 모델 버전 불일치, 마지막 이벤트 ≠ 작업 행.

## 시연과 실제 브라우저 확인 (2026-12-17)

README의 시연(`iidp_demo`, 볼륨까지 새로 만든 환경)에서 `seed`, `replay`, `outage`, `recover`가 모두 OK를
출력했고, 복구 이력은 위 10행과 같았습니다. 도구 출력과 app·분석기 로그는 한국어로 나옵니다.

실행 중인 시연 환경을 Chromium 헤드리스(Playwright)로 확인했습니다. 비밀번호는 스크립트 안에서 `.env`로만 읽었고 출력하지 않았습니다.

| 확인 항목 | VIEWER (viewer-a) | OPERATOR (operator-a) |
|---|---|---|
| 로그인, 요약 타일, 최근 목록, 합성 데이터 고지 | 정상 | 정상 |
| 상세: 미니 차트, 판정, 이벤트 타임라인, 한국어 날짜 형식 | 정상 | 정상 |
| FAILED 항목의 재처리 버튼 | 표시 안 됨 | 표시됨 |
| 재처리 클릭 | — | "재처리 접수: cycle 2", 다음 갱신에 SUCCEEDED, 버튼 사라짐 |
| 브라우저 콘솔 오류 | 0 | 0 |

FAILED 항목을 본 VIEWER 화면 (재처리 버튼 없음)
![VIEWER가 FAILED 항목을 볼 때](screenshots/viewer-failed-no-retry.png)

FAILED 항목을 본 OPERATOR 화면 (재처리 버튼 있음)
![OPERATOR가 FAILED 항목을 볼 때](screenshots/operator-failed-retry.png)

재처리 후 OPERATOR 화면 (이력 10행, SUCCEEDED)
![재처리 후](screenshots/operator-after-retry.png)

확인하지 않은 것: 다른 브라우저, 모바일 화면 폭, 접근성 점검.
