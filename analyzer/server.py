"""gRPC 서버: inspection.v1.Analyzer와 grpc.health.v1.Health를 한 포트에서 제공한다.

분석기는 데이터베이스에 절대 접근하지 않는다.
"""
from __future__ import annotations

import json
import logging
import os
import signal
import sys
import threading
import time
from concurrent import futures

import grpc
from grpc_health.v1 import health, health_pb2, health_pb2_grpc

import analysis_pb2, analysis_pb2_grpc

from rules import InvalidInput, analyze

SERVICE_NAME = "inspection.v1.Analyzer"
log = logging.getLogger("analyzer")


class JsonFormatter(logging.Formatter):
    def format(self, record: logging.LogRecord) -> str:
        entry = {"time": time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(record.created)) + f".{int(record.msecs):03d}Z",
                 "level": record.levelname.lower(), "service": "analyzer", "msg": record.getMessage()}
        entry.update(getattr(record, "fields", {}))
        return json.dumps(entry, ensure_ascii=False)


class AnalyzerServicer(analysis_pb2_grpc.AnalyzerServicer):
    def Analyze(self, request: analysis_pb2.AnalyzeRequest, context: grpc.ServicerContext) -> analysis_pb2.AnalyzeResponse:
        started = time.monotonic()
        fields = {"jobId": request.job_id, "inspectionId": request.inspection_id}
        if not request.job_id or not request.inspection_id:
            log.info("요청 거부", extra={"fields": {**fields, "errorCode": "INVALID_ARGUMENT"}})
            context.abort(grpc.StatusCode.INVALID_ARGUMENT, "job_id and inspection_id are required")
        try:
            verdict = analyze(request.model_version, list(request.samples))
        except InvalidInput as exc:
            log.info("요청 거부", extra={"fields": {**fields, "errorCode": "INVALID_ARGUMENT"}})
            context.abort(grpc.StatusCode.INVALID_ARGUMENT, str(exc))
        response = analysis_pb2.AnalyzeResponse(
            job_id=request.job_id,
            model_version=request.model_version,
            decision=analysis_pb2.Decision.Value(verdict.decision),
            reason=verdict.reason,
        )
        response.score = verdict.score  # 명시적으로 설정해야 올바른 0.0도 값이 있는 것으로 전달됨
        log.info("분석 완료", extra={"fields": {**fields, "decision": verdict.decision,
                                               "durationMs": round((time.monotonic() - started) * 1000, 2)}})
        return response


def build_server(address: str, max_workers: int = 8) -> tuple[grpc.Server, int, health.HealthServicer]:
    server = grpc.server(futures.ThreadPoolExecutor(max_workers=max_workers))
    analysis_pb2_grpc.add_AnalyzerServicer_to_server(AnalyzerServicer(), server)
    health_servicer = health.HealthServicer()
    health_pb2_grpc.add_HealthServicer_to_server(health_servicer, server)
    port = server.add_insecure_port(address)
    for name in ("", SERVICE_NAME):
        health_servicer.set(name, health_pb2.HealthCheckResponse.SERVING)
    return server, port, health_servicer


def main() -> int:
    handler = logging.StreamHandler(sys.stdout)
    handler.setFormatter(JsonFormatter())
    logging.basicConfig(level=logging.INFO, handlers=[handler])
    address = f"0.0.0.0:{int(os.environ.get('ANALYZER_PORT', '50051'))}"
    server, port, health_servicer = build_server(address)
    server.start()
    log.info("수신 대기 시작", extra={"fields": {"port": port}})

    stop = threading.Event()
    for sig in (signal.SIGTERM, signal.SIGINT):
        signal.signal(sig, lambda *_: stop.set())
    stop.wait()
    health_servicer.enter_graceful_shutdown()
    server.stop(grace=5).wait()
    log.info("종료 완료")
    return 0


if __name__ == "__main__":
    sys.exit(main())
