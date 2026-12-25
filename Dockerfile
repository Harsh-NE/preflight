# Hosted demo for Deployxa: one container, three processes.
#   :3000  web runner (/run page, attack queue, repo scan) - passes everything else to StudyBuddy
#   :3001  StudyBuddy (Next.js standalone), deliberately vulnerable, plus /api/fixed/* routes that
#          `preflight fix` writes at BUILD time (see apps/web-runner/build-fixed.ts)
#   :4100  the metering mock AI provider ($0; no request ever reaches a real provider)
# Build:  docker build -t preflight-demo .
# Run:    docker run -p 3000:3000 --memory=512m preflight-demo

FROM node:22-alpine AS deps
WORKDIR /repo
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/core/package.json packages/core/
COPY packages/cli/package.json packages/cli/
COPY packages/vscode/package.json packages/vscode/
COPY apps/sample-app/package.json apps/sample-app/
COPY apps/web-runner/package.json apps/web-runner/
RUN pnpm install --frozen-lockfile --filter sample-app --filter @preflight/core

FROM deps AS build
COPY . .
ENV NEXT_TELEMETRY_DISABLED=1
# `preflight fix` on StudyBuddy, using a recorded `preflight check` as evidence: writes the
# patched routes to app/api/fixed/*, plus fixes.json, scan.json and the guard for the runner.
RUN node --experimental-strip-types --no-warnings apps/web-runner/build-fixed.ts apps/sample-app apps/web-runner/dist
RUN pnpm --filter sample-app build

FROM node:22-alpine AS run
WORKDIR /app
RUN apk add --no-cache git
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    PORT=3000 \
    NEXT_URL=http://127.0.0.1:3001 \
    OPENAI_BASE_URL=http://127.0.0.1:4100/v1 \
    PREFLIGHT_DEMO=1 \
    PREFLIGHT_CORE=/app/core/src/index.ts \
    SOURCE_DIR=/app/source \
    RUNNER_DIST=/app/runner/dist
# No API key is set: the sample app falls back to a placeholder that only the mock accepts.
# Set PREFLIGHT_CONTROL_SECRET in the host's dashboard (never here) to enable the control route.

# Preflight's engine as plain TypeScript (run by Node's built-in type stripping) + its dependencies.
COPY packages/core/src /app/core/src
RUN printf '{"type":"module","private":true,"dependencies":{"js-tiktoken":"1.0.21","zod":"4.6.7","ts-morph":"29.1.0"}}' > /app/core/package.json \
 && cd /app/core && npm install --omit=dev --no-audit --no-fund
# The runner, and what the build step produced for it.
COPY apps/web-runner/server.ts apps/web-runner/queue.ts apps/web-runner/scan-worker.ts apps/web-runner/package.json /app/runner/
COPY apps/web-runner/public /app/runner/public
COPY apps/web-runner/evidence /app/runner/evidence
COPY --from=build /repo/apps/web-runner/dist /app/runner/dist
# StudyBuddy's config, which the runner's checks read (the scan itself was done at build time).
COPY apps/sample-app/preflight.config.json /app/source/preflight.config.json
# StudyBuddy (Next.js standalone output), including the build-time /api/fixed/* routes.
COPY --from=build /repo/apps/sample-app/.next/standalone /app/web
COPY --from=build /repo/apps/sample-app/.next/static /app/web/apps/sample-app/.next/static
COPY scripts/start-demo.sh /app/start-demo.sh
RUN chmod +x /app/start-demo.sh && addgroup -S app && adduser -S app -G app && chown -R app:app /app
USER app
EXPOSE 3000
HEALTHCHECK --interval=15s --timeout=3s --start-period=30s CMD wget -qO- "http://127.0.0.1:3000/api/health" || exit 1
CMD ["/app/start-demo.sh"]
