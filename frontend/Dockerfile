# syntax=docker/dockerfile:1
# Build context: frontend/. The bundle is environment-agnostic (no VITE_* variables needed).

FROM node:26.15.0-alpine AS build
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
# Node 25+ no longer bundles corepack: install the exact pnpm from package.json "packageManager".
RUN npm install -g "$(node -p "require('./package.json').packageManager")"
RUN --mount=type=cache,target=/root/.local/share/pnpm/store pnpm install --frozen-lockfile
COPY . .
RUN pnpm build

FROM nginxinc/nginx-unprivileged:1.31.7-alpine AS web
# Changes per release (release.yml passes the run id) so the upgrade layer is rebuilt and picks up
# new Alpine fixes; the dependency layers before it stay cached. Empty for local builds.
ARG OS_UPGRADE_STAMP=
# Pull Alpine security fixes newer than the base image, then back to its non-root user.
USER root
RUN echo "os-upgrade ${OS_UPGRADE_STAMP}" >/dev/null && apk upgrade --no-cache
USER 101
COPY nginx/default.conf /etc/nginx/conf.d/default.conf
COPY nginx/security-headers.conf /etc/nginx/rumbo-security-headers.conf
COPY nginx/api-proxy.conf /etc/nginx/rumbo-api-proxy.conf
COPY --chmod=755 nginx/app-links.sh /docker-entrypoint.d/40-rumbo-app-links.sh
COPY --from=build /app/dist /usr/share/nginx/html
# Runs as the image's non-root user (uid 101); HTTP only.
EXPOSE 8080
