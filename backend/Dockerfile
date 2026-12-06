# syntax=docker/dockerfile:1
# Production image for the API, the worker and migrations (one image, command overridden):
#   api (default):  uvicorn rumbo.main:app on 0.0.0.0:8000 (no proxy headers)
#   worker:         python -m rumbo.worker
#   migrate:        alembic upgrade head
# Build context is backend/.

# Keep the uv version in step with the uv used in development (0.13.x); bump both together.
FROM python:3.15.2-slim AS build
COPY --from=ghcr.io/astral-sh/uv:0.13.7 /uv /usr/local/bin/uv
ENV UV_PYTHON_DOWNLOADS=never \
    UV_PYTHON_PREFERENCE=only-system \
    UV_COMPILE_BYTECODE=1 \
    UV_LINK_MODE=copy
WORKDIR /app
# Dependencies first (cached until the lockfile changes).
COPY pyproject.toml uv.lock .python-version ./
RUN --mount=type=cache,target=/root/.cache/uv \
    uv sync --locked --no-dev --no-install-project
# Then the project itself, installed non-editable into the venv.
COPY src ./src
RUN --mount=type=cache,target=/root/.cache/uv \
    uv sync --locked --no-dev --no-editable

FROM python:3.15.2-slim AS runtime
ENV PATH="/app/.venv/bin:$PATH" \
    PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    RUMBO_STORAGE_DIR=/var/lib/rumbo/storage
# Changes per release (release.yml passes the run id) so the upgrade layer is rebuilt and picks up
# new Debian fixes; the dependency layers before it stay cached. Empty for local builds.
ARG OS_UPGRADE_STAMP=
# Pull Debian security fixes newer than the base image, and drop pip (unused at runtime; its
# vendored msgpack/urllib3/setuptools fail the Trivy scan).
RUN echo "os-upgrade ${OS_UPGRADE_STAMP}" >/dev/null && apt-get update && apt-get upgrade -y --no-install-recommends && rm -rf /var/lib/apt/lists/* \
    && python -m pip uninstall -y pip \
    && groupadd --system --gid 10001 rumbo \
    && useradd --system --uid 10001 --gid rumbo --no-create-home --shell /usr/sbin/nologin rumbo \
    && mkdir -p /var/lib/rumbo/storage \
    && chown -R rumbo:rumbo /var/lib/rumbo
WORKDIR /app
COPY --from=build /app/.venv /app/.venv
COPY alembic.ini ./
COPY migrations ./migrations
USER rumbo
VOLUME /var/lib/rumbo/storage
EXPOSE 8000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
    CMD ["python", "-c", "import sys, urllib.request; sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:8000/api/health', timeout=4).status == 200 else 1)"]
# No --proxy-headers / forwarded-allow-ips: client-IP trust is only RUMBO_TRUSTED_PROXIES.
CMD ["uvicorn", "rumbo.main:app", "--host", "0.0.0.0", "--port", "8000", "--no-proxy-headers"]
