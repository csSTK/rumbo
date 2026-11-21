# syntax=docker/dockerfile:1
# Build context: frontend/. The bundle is environment-agnostic (no VITE_* variables needed).

FROM node:24-alpine AS build
WORKDIR /app
# pnpm version comes from package.json "packageManager".
RUN corepack enable
COPY package.json pnpm-lock.yaml ./
RUN --mount=type=cache,target=/root/.local/share/pnpm/store pnpm install --frozen-lockfile
COPY . .
RUN pnpm build

FROM nginxinc/nginx-unprivileged:1.28-alpine AS web
COPY nginx/default.conf /etc/nginx/conf.d/default.conf
COPY nginx/security-headers.conf /etc/nginx/rumbo-security-headers.conf
COPY --from=build /app/dist /usr/share/nginx/html
# Runs as the image's non-root user (uid 101); HTTP only.
EXPOSE 8080
