# 빌드 컨텍스트: 프로젝트 루트. 대상: analyzer, test.
FROM python:3.12-slim-bookworm AS base
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1 PIP_DISABLE_PIP_VERSION_CHECK=1
WORKDIR /app
COPY analyzer/requirements.txt analyzer/requirements-dev.txt ./
RUN pip install -r requirements-dev.txt
COPY contracts ./contracts
COPY analyzer/gen_proto.py ./
RUN python gen_proto.py
COPY analyzer/server.py analyzer/rules.py analyzer/healthcheck.py ./
ENV PYTHONPATH=/app:/app/generated

FROM base AS test
COPY analyzer/tests ./tests
COPY analyzer/pytest.ini ./
CMD ["python", "-m", "pytest", "-q"]

FROM python:3.12-slim-bookworm AS analyzer
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1 PIP_DISABLE_PIP_VERSION_CHECK=1 \
    PYTHONPATH=/app:/app/generated
WORKDIR /app
COPY analyzer/requirements.txt ./
RUN pip install -r requirements.txt && useradd --system --uid 10001 analyzer
COPY --from=base /app/generated ./generated
COPY analyzer/server.py analyzer/rules.py analyzer/healthcheck.py ./
USER analyzer
EXPOSE 50051
CMD ["python", "server.py"]
