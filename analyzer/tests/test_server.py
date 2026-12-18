"""실제 소켓 위의 프로세스 내 gRPC 서버: 같은 포트에서 Analyze + Health."""
import grpc
import pytest
from grpc_health.v1 import health_pb2, health_pb2_grpc

from server import SERVICE_NAME, build_server
import analysis_pb2 as pb
import analysis_pb2_grpc as pb_grpc


@pytest.fixture(scope="module")
def channel():
    server, port, _ = build_server("127.0.0.1:0", max_workers=2)
    server.start()
    with grpc.insecure_channel(f"127.0.0.1:{port}") as ch:
        yield ch
    server.stop(grace=None)


def call(channel, **kw):
    req = pb.AnalyzeRequest(job_id="job-1", inspection_id="insp-1", model_version="demo-peak-v1",
                            sample_rate_hz=1000, **kw)
    return pb_grpc.AnalyzerStub(channel).Analyze(req, timeout=3)


def test_method_path():
    assert pb.DESCRIPTOR.services_by_name["Analyzer"].methods_by_name["Analyze"].full_name == \
        "inspection.v1.Analyzer.Analyze"


def test_review_boundary(channel):
    r = call(channel, samples=[0, 1, -1, 0, 1, 0, 0, 12])
    assert (r.job_id, r.model_version, r.score, r.decision, r.reason) == \
        ("job-1", "demo-peak-v1", 0.75, pb.REVIEW, "PEAK_AT_OR_ABOVE_THRESHOLD")


def test_zero_score_has_presence_over_wire(channel):
    r = call(channel, samples=[0] * 8)
    assert r.HasField("score") and r.score == 0.0 and r.decision == pb.NORMAL


def test_unknown_version_is_invalid_argument(channel):
    req = pb.AnalyzeRequest(job_id="j", inspection_id="i", model_version="nope", samples=[0] * 8)
    with pytest.raises(grpc.RpcError) as err:
        pb_grpc.AnalyzerStub(channel).Analyze(req, timeout=3)
    assert err.value.code() == grpc.StatusCode.INVALID_ARGUMENT


def test_short_samples_is_invalid_argument(channel):
    with pytest.raises(grpc.RpcError) as err:
        call(channel, samples=[1, 2, 3])
    assert err.value.code() == grpc.StatusCode.INVALID_ARGUMENT


def test_missing_ids_is_invalid_argument(channel):
    req = pb.AnalyzeRequest(model_version="demo-peak-v1", samples=[0] * 8)
    with pytest.raises(grpc.RpcError) as err:
        pb_grpc.AnalyzerStub(channel).Analyze(req, timeout=3)
    assert err.value.code() == grpc.StatusCode.INVALID_ARGUMENT


@pytest.mark.parametrize("service", ["", SERVICE_NAME])
def test_health_serving(channel, service):
    reply = health_pb2_grpc.HealthStub(channel).Check(health_pb2.HealthCheckRequest(service=service), timeout=1)
    assert reply.status == health_pb2.HealthCheckResponse.SERVING


def roundtrip(msg: pb.AnalyzeResponse) -> pb.AnalyzeResponse:
    return pb.AnalyzeResponse.FromString(msg.SerializeToString())


def test_zero_score_keeps_presence():
    msg = pb.AnalyzeResponse(job_id="j", model_version="demo-peak-v1", decision=pb.NORMAL, reason="BELOW_THRESHOLD")
    msg.score = 0.0
    out = roundtrip(msg)
    assert out.HasField("score") and out.score == 0.0


def test_missing_score_has_no_presence():
    out = roundtrip(pb.AnalyzeResponse(job_id="j", model_version="demo-peak-v1", decision=pb.NORMAL))
    assert not out.HasField("score")


def test_threshold_score_roundtrip():
    msg = pb.AnalyzeResponse(job_id="j", model_version="demo-peak-v1", score=0.75, decision=pb.REVIEW,
                             reason="PEAK_AT_OR_ABOVE_THRESHOLD")
    out = roundtrip(msg)
    assert out.HasField("score") and out.score == 0.75 and out.decision == pb.REVIEW


def test_unspecified_decision_is_default():
    assert roundtrip(pb.AnalyzeResponse()).decision == pb.DECISION_UNSPECIFIED


def test_negative_samples_roundtrip_as_sint32():
    req = pb.AnalyzeRequest(job_id="j", inspection_id="i", model_version="demo-peak-v1",
                            samples=[-32768, -12, 0, 32767], sample_rate_hz=1000)
    assert list(pb.AnalyzeRequest.FromString(req.SerializeToString()).samples) == [-32768, -12, 0, 32767]
