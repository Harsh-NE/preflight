# Hosted demo image for Deployxa: the deliberately vulnerable sample app + the metering mock
# provider, in one container. The web runner joins this image in phase 4.
# Build:  docker build -t preflight-demo .
# Run:    docker run -p 3000:3000 preflight-demo

FROM node:22-alpine AS deps
WORKDIR /repo
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/core/package.json packages/core/
COPY packages/cli/package.json packages/cli/
COPY packages/vscode/package.json packages/vscode/
COPY apps/sample-app/package.json apps/sample-app/
RUN pnpm install --frozen-lockfile --filter sample-app --filter @preflight/core

FROM deps AS build
COPY . .
ENV NEXT_TELEMETRY_DISABLED=1
RUN pnpm --filter sample-app build

FROM node:22-alpine AS run
WORKDIR /app
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    HOSTNAME=0.0.0.0 \
    PORT=3000 \
    OPENAI_BASE_URL=http://127.0.0.1:4100/v1 \
    PREFLIGHT_DEMO=1
# No API key is set: the sample app falls back to a placeholder that only the mock accepts.
# Set PREFLIGHT_CONTROL_SECRET in the host's dashboard (never here) to enable the control route.
# Mock provider: plain TypeScript run by Node's built-in type stripping, plus its one dependency.
COPY packages/core/src /app/proxy/src
RUN printf '{"type":"module","private":true,"dependencies":{"js-tiktoken":"1.0.21"}}' > /app/proxy/package.json \
 && cd /app/proxy && npm install --omit=dev --no-audit --no-fund
# Sample app (Next.js standalone output).
COPY --from=build /repo/apps/sample-app/.next/standalone /app/web
COPY --from=build /repo/apps/sample-app/.next/static /app/web/apps/sample-app/.next/static
COPY scripts/start-demo.sh /app/start-demo.sh
RUN chmod +x /app/start-demo.sh && addgroup -S app && adduser -S app -G app && chown -R app:app /app
USER app
EXPOSE 3000
HEALTHCHECK --interval=15s --timeout=3s --start-period=20s CMD wget -qO- "http://127.0.0.1:${PORT}/api/health" || exit 1
CMD ["/app/start-demo.sh"]
