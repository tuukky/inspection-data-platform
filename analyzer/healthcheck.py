"""Compose 상태 확인: localhost에 grpc.health.v1 Check, 기한 1초. SERVING일 때만 종료 코드 0."""
import os
import sys

import grpc
from grpc_health.v1 import health_pb2, health_pb2_grpc

port = int(os.environ.get("ANALYZER_PORT", "50051"))
try:
    with grpc.insecure_channel(f"127.0.0.1:{port}") as channel:
        reply = health_pb2_grpc.HealthStub(channel).Check(
            health_pb2.HealthCheckRequest(service="inspection.v1.Analyzer"), timeout=1.0)
    sys.exit(0 if reply.status == health_pb2.HealthCheckResponse.SERVING else 1)
except grpc.RpcError:
    sys.exit(1)
