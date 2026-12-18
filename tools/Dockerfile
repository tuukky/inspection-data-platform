# 시연·종단 간 시험용 클라이언트 도구. 표준 라이브러리만 사용하며 app과 TCP·HTTP로만 통신하고 DB에는 접근하지 않는다.
FROM python:3.12-slim-bookworm
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
WORKDIR /tools
COPY tools/simulator.py tools/demo.py tools/e2e.py tools/common.py ./
COPY fixtures ./fixtures
RUN useradd --system --uid 10002 tools && mkdir -p /state && chown tools /state
USER tools
CMD ["python", "e2e.py", "--help"]
