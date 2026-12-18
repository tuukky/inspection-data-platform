# 장비 프로토콜 v1

예제 프레임은 [fixtures](../fixtures/)에 있다.

## 전송과 프레임

- TCP 위에서 한 줄에 UTF-8 JSON 객체 하나, 줄 끝은 LF입니다. 디코딩 전에 끝의 CR 하나를 지웁니다(CRLF 허용).
- 최대 프레임은 **65,536바이트**이며 LF 앞까지, CR을 포함해 셉니다. 65,537바이트 프레임이나 아직 끝나지 않았는데
  한도를 넘은 프레임에는 `FRAME_TOO_LARGE`로 답하고, LF를 기다리지 않고 연결을 닫습니다.
- 프레임은 바이트 버퍼에서 나눕니다. 한 번 읽은 데이터가 메시지 하나라고 가정하지 않습니다.
- 엄격한 UTF-8입니다(잘못된 바이트, 서로게이트, 맨 앞의 BOM은 실패). 멤버 이름이 중복된 JSON은 거부합니다.
- 연결마다 순차 처리자 하나가 프레임을 처리합니다. 한 프레임의 DB 작업과 응답이 끝나야 다음 프레임으로 넘어갑니다.
- 타이머: hello는 5초 안, 읽기 유휴 60초, 끝나지 않은 프레임 10초. 상대가 연결을 닫으면 끝나지 않은 나머지는 버립니다.

## 세션

```json
{"type":"hello","version":1,"deviceId":"dev-a1","key":"<DEVICE_A_KEY>"}
{"type":"ready","version":1}
```

- 인증 전에는 **올바른 hello가 아닌 모든 것**(잘못된 JSON 포함)에 `AUTH_FAILED`로 답하고 연결을 닫습니다.
  등록되지 않은 장비, 비활성 장비, 잘못된 키는 모두 같은 응답을 받습니다.
- hello 처리 중 DB에 닿지 못하면 `TEMPORARY_FAILURE`로 답하고 연결을 닫습니다.
- `ready` 뒤에 hello를 다시 보내면 `INVALID_INPUT`이며 연결은 유지합니다.

## 검사 신호

```json
{"type":"inspection","version":1,"messageId":"<uuid>","assetCode":"PUMP-01","observedAt":"2026-12-16T06:00:00.000Z","sampleRateHz":1000,"samples":[0,1,-1,0,1,0,0,12]}
```

| 필드 | 규칙 |
|---|---|
| 정확히 이 7개 키 | 다른 키가 있거나 빠지면 `INVALID_INPUT` |
| messageId | UUID, 소문자로 정규화 |
| assetCode | `^[A-Z0-9-]{1,40}$` |
| observedAt | `YYYY-MM-DDTHH:mm:ss.SSSZ`, 해석 후 다시 포맷해도 똑같아야 함 |
| sampleRateHz | 1~100000 정수 (문자열은 변환하지 않음) |
| samples | -32768~32767 범위 정수 8~2048개 |

`payloadHash`는 검증된 필드를 `type, version, messageId, assetCode, observedAt, sampleRateHz, samples` 고정 순서로
`JSON.stringify`한 값의 SHA-256입니다. `spike.json`의 해시는
`a6935b6f1e0fb5ec8d9475cd4468cd26cff3871f7aba3d329c605ac234560744`입니다(`tools/check_contracts.py`와 Jest로 확인).

## 응답

```json
{"type":"ack","messageId":"<uuid>","inspectionId":"<uuid>","status":"ACCEPTED"}
{"type":"error","code":"ID_CONFLICT","messageId":"<uuid>","retryable":false}
```

| 상황 | 응답 | 연결 |
|---|---|---|
| 새 (장비, messageId) | ack `ACCEPTED`. 원본·작업·QUEUED 이벤트가 커밋된 뒤에만 보냄 | 유지 |
| 같은 ID, 같은 해시 | ack `DUPLICATE`, 처음 저장된 inspectionId 반환 | 유지 |
| 같은 ID, 다른 해시 | error `ID_CONFLICT` (ack가 아닌 오류 프레임으로 구현) | 유지 |
| 잘못된 UTF-8, 빈 줄, 해석할 수 없는 JSON, 중복 키 | error `INVALID_FRAME`, messageId는 null | 유지 |
| JSON이지만 올바른 검사 신호가 아님 | error `INVALID_INPUT`, 읽을 수 있으면 messageId 포함 | 유지 |
| 65,536바이트 초과 프레임 | error `FRAME_TOO_LARGE` | 닫음 |
| 잘못된 hello | error `AUTH_FAILED` | 닫음 |
| DB 사용 불가 / 트랜잭션 기한 초과 | error `TEMPORARY_FAILURE`, `retryable: true` | 유지 |

`retryable`이 true인 것은 `TEMPORARY_FAILURE`뿐입니다.

## 시뮬레이터 재전송 규칙 (tools/simulator.py)

응답을 3초 기다립니다. 연결 끊김, 시간 초과, `TEMPORARY_FAILURE`일 때만 같은 ID와 같은 내용을 다시 보냅니다.
최대 3번 보내고, 사이에 1초, 2초를 기다리며, 다시 접속하면 다시 인증합니다. `AUTH_FAILED`는 재전송하지 않습니다.
한도를 다 써도 확정되지 않은 ID는 출력하고 종료 코드 1로 끝납니다.
