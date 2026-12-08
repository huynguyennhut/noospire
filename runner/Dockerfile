# syntax=docker/dockerfile:1.7
# NoosPire scanner runner. Build from the repository root:
#   docker build -f runner/Dockerfile --target full -t noospire-runner:0.1.0 .
#   docker build -f runner/Dockerfile --target core -t noospire-runner:0.1.0-core .   # no ZAP (tls_scan + nuclei_safe)
# Every third-party artifact is pinned by version AND sha256.

ARG PYTHON_IMAGE=python:3.12-slim-bookworm
ARG ZAP_IMAGE=zaproxy/zap-stable:2.16.1

# ---------- tools: download + verify pinned scanner releases ----------
FROM ${PYTHON_IMAGE} AS tools
ARG NUCLEI_VERSION=3.4.10
ARG NUCLEI_SHA256=234c12cc5288af071abdcd6f854245b6067345556e1235cf96b76725c1004357
ARG NUCLEI_TEMPLATES_VERSION=10.2.9
ARG NUCLEI_TEMPLATES_SHA256=187c8b4270f582e9ab9758f8e2b87d101b05e94ed7d4cedbdb869f53069041b8
ARG TESTSSL_VERSION=3.2.1
ARG TESTSSL_SHA256=b10fcd6fc25ba3832858ac529bfe391d701b68f12b631482a19be98a9efb176e
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates unzip \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /dl
RUN curl -fsSL -o nuclei.zip "https://github.com/projectdiscovery/nuclei/releases/download/v${NUCLEI_VERSION}/nuclei_${NUCLEI_VERSION}_linux_amd64.zip" \
    && echo "${NUCLEI_SHA256}  nuclei.zip" | sha256sum -c - \
    && unzip -q nuclei.zip nuclei && mkdir -p /out/bin && install -m 0755 nuclei /out/bin/nuclei
RUN curl -fsSL -o tpl.tgz "https://github.com/projectdiscovery/nuclei-templates/archive/refs/tags/v${NUCLEI_TEMPLATES_VERSION}.tar.gz" \
    && echo "${NUCLEI_TEMPLATES_SHA256}  tpl.tgz" | sha256sum -c - \
    && mkdir -p /out/nuclei-templates && tar xzf tpl.tgz --strip-components=1 -C /out/nuclei-templates \
    && rm -rf /out/nuclei-templates/.github
RUN curl -fsSL -o testssl.tgz "https://github.com/testssl/testssl.sh/archive/refs/tags/v${TESTSSL_VERSION}.tar.gz" \
    && echo "${TESTSSL_SHA256}  testssl.tgz" | sha256sum -c - \
    && mkdir -p /out/testssl && tar xzf testssl.tgz --strip-components=1 -C /out/testssl \
    && rm -f /out/testssl/bin/openssl.Darwin* /out/testssl/bin/openssl.FreeBSD*

# ---------- core: python slim + nuclei + testssl (tls_scan, nuclei_safe) ----------
FROM ${PYTHON_IMAGE} AS core
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1 \
    NOOSPIRE_NUCLEI_TEMPLATES=/opt/nuclei-curated NOOSPIRE_RUNNER_WORKDIR=/tmp/noospire-runner
RUN apt-get update && apt-get install -y --no-install-recommends bash ca-certificates procps bsdextrautils \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --uid 1000 --create-home --shell /usr/sbin/nologin runner
COPY runner/requirements.txt /app/runner/requirements.txt
RUN pip install --no-cache-dir -r /app/runner/requirements.txt
COPY --from=tools /out/bin/nuclei /usr/local/bin/nuclei
COPY --from=tools /out/nuclei-templates /opt/nuclei-templates
COPY --from=tools /out/testssl /opt/testssl
RUN ln -s /opt/testssl/testssl.sh /usr/local/bin/testssl.sh
COPY backend/ /app/backend/
COPY runner/noospire_runner/ /app/runner/noospire_runner/
WORKDIR /app/runner
# Target-only template subset (drops templates that call fixed third-party hosts, OAST, payloads...).
RUN python -m noospire_runner.engines.nuclei_curate /opt/nuclei-templates /opt/nuclei-curated && rm -rf /opt/nuclei-templates
USER 1000:1000
HEALTHCHECK --interval=60s --timeout=10s CMD ["python", "-m", "noospire_runner", "manifests"]
ENTRYPOINT ["python", "-m", "noospire_runner"]
CMD ["run"]

# ---------- full: ZAP base image + the same runner and tools (adds zap_baseline) ----------
FROM ${ZAP_IMAGE} AS full
USER root
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1 \
    NOOSPIRE_NUCLEI_TEMPLATES=/opt/nuclei-curated NOOSPIRE_RUNNER_WORKDIR=/tmp/noospire-runner
RUN apt-get update && apt-get install -y --no-install-recommends bsdextrautils procps \
    && rm -rf /var/lib/apt/lists/*
COPY runner/requirements.txt /app/runner/requirements.txt
RUN pip3 install --no-cache-dir --break-system-packages -r /app/runner/requirements.txt \
    || pip3 install --no-cache-dir -r /app/runner/requirements.txt
COPY --from=tools /out/bin/nuclei /usr/local/bin/nuclei
COPY --from=tools /out/nuclei-templates /opt/nuclei-templates
COPY --from=tools /out/testssl /opt/testssl
RUN ln -s /opt/testssl/testssl.sh /usr/local/bin/testssl.sh && mkdir -p /zap/wrk && chown zap:zap /zap/wrk
COPY backend/ /app/backend/
COPY runner/noospire_runner/ /app/runner/noospire_runner/
WORKDIR /app/runner
RUN python3 -m noospire_runner.engines.nuclei_curate /opt/nuclei-templates /opt/nuclei-curated && rm -rf /opt/nuclei-templates
USER zap
HEALTHCHECK --interval=60s --timeout=10s CMD ["python3", "-m", "noospire_runner", "manifests"]
ENTRYPOINT ["python3", "-m", "noospire_runner"]
CMD ["run"]
