# Preflight

Crash-test your AI app's bill before you ship. Preflight attacks your running app with real HTTP requests,
through a mock AI provider that counts every token and costs $0, then applies guards you approve and
re-runs the same attacks to prove the fix.

> Status: **phase 1 (prove)**. `preflight check` starts your app with a $0 mock AI provider, attacks it and reports
> what it would cost. `fix` (phase 3) and `scan` (phase 2) are next.

## Repository layout

```
packages/core/        engine (no UI): mock provider today; probes, scanner, guards next
packages/cli/         `preflight` command (only `proxy` works in phase 0)
apps/sample-app/      StudyBuddy: a deliberately vulnerable Next.js AI app, the demo target
scripts/zombie-spike.ts   day-one test: does a disconnected user stop the AI bill?
scripts/start-demo.sh     container entrypoint: mock provider + sample app
Dockerfile            hosted demo image for Deployxa
```

## 1. Prerequisites

- Node.js 22 or newer (`node --version`)
- pnpm 10: run `corepack enable` once, and pnpm comes with Node
- Git, and a GitHub account (Deployxa deploys from a repo)
- No OpenAI key. Nothing here calls a real AI provider.

## 2. Install

```bash
cd preflight
corepack enable
pnpm install
cp apps/sample-app/.env.example apps/sample-app/.env.local
```

Check everything is healthy:

```bash
pnpm test        # 4 mock-provider tests should pass
pnpm typecheck   # no errors
```

## 3. Run it locally (three terminals)

```bash
# terminal 1: the mock AI provider on http://127.0.0.1:4100
pnpm proxy

# terminal 2: the vulnerable sample app on http://localhost:3000
pnpm sample

# terminal 3: the zombie-stream spike
pnpm spike
```

Expected result:

```
FAIL  vulnerable route         guards=(none)        chunks before hang-up=3  chunks after=~120  upstream closed early=0
PASS  with abort-signal fix    guards=abort-signal  chunks before hang-up=3  chunks after=0     upstream closed early=1
RESULT: probe works here. The vulnerable route leaks, the fix stops it.
```

Open http://localhost:3000, ask a question and press **Stop**: the mock provider's counters
(http://127.0.0.1:4100/__preflight/metrics) keep climbing. That is the zombie stream.

## 4. Run `preflight check`

```bash
pnpm check
```

This starts StudyBuddy with the mock provider, runs every probe on the routes listed in
`apps/sample-app/preflight.config.json`, prints the report and exits with **1** (vulnerable). Takes about 45 s.

Other ways to run it:

```bash
# any project: point --project at it and give the command that starts it
pnpm preflight check --project ../my-app --cmd "npm run dev"

# machine-readable report for CI
pnpm preflight check --project apps/sample-app --cmd "pnpm dev" --json > report.json

# against the hosted demo on Deployxa (its mock provider is inside the container)
pnpm preflight check --project apps/sample-app --url https://preflight-demo.deployxa.online \
  --control https://preflight-demo.deployxa.online/api/preflight-control

# watch the hosted demo pass once guards are switched on per request
pnpm preflight check --project apps/sample-app --url https://preflight-demo.deployxa.online \
  --control https://preflight-demo.deployxa.online/api/preflight-control --guards abort-signal,max-tokens,retry-cap
```

| Exit code | Meaning |
| --- | --- |
| 0 | every probe passed |
| 1 | at least one probe proved a cost vulnerability |
| 2 | could not test (app did not start, no routes, route broken for normal users); nothing was proven safe |

Useful flags: `--requests`, `--concurrency`, `--payload-chars`, `--max-rpm`, `--max-retries`, `--model`,
`--env-file`, `--timeout`, `--verbose`, `--no-color`. Floods larger than 50 requests to a site that is not on
your machine are refused unless you pass `--allow-remote`.

## 5. Deploy the demo to Deployxa

1. Create a new **private or public GitHub repo** and push this folder:
   ```bash
   git init && git add . && git commit -m "Preflight phase 0: mock provider, sample app, spike"
   git branch -M main
   git remote add origin https://github.com/<you>/preflight.git
   git push -u origin main
   ```
2. In Deployxa, create a project from that GitHub repo. It should detect the root `Dockerfile`; if it asks, choose
   **Dockerfile** as the build method.
3. Settings to check:
   - Port: **3000** (the app reads `PORT`, so a different value set by Deployxa also works)
   - Health check path: **/api/health**
   - No environment variables are required; the image sets them. Do **not** add a real OpenAI key.
4. Deploy and wait for the health check to go green. Open `https://<your-app>/` and `https://<your-app>/api/health`.
5. Run the spike against the deployed app from your machine:
   ```bash
   pnpm spike --app https://<your-app> --control https://<your-app>/api/preflight-control
   ```

## 6. What to report back

Send the spike's three result lines from **both** runs (local and Deployxa). The three outcomes mean:

| Result | Meaning | Next step |
| --- | --- | --- |
| Vulnerable FAIL, fix PASS | The probe works on this platform | Go to phase 1 |
| Both FAIL | The host does not pass client disconnects to `req.signal` | Platform finding; show the zombie probe locally in the video |
| Vulnerable PASS | The host or a proxy ended the stream another way | Send the output; we adjust the sample route |

Also note whether streamed text in the browser arrives word by word or all at once on Deployxa
(all at once means the host buffers streaming responses).

## Safety

The sample app is deliberately vulnerable. Never give it a real API key. The `preflight-control` endpoints and the
`x-preflight-guards` header work only when `PREFLIGHT_DEMO=1`, which the demo image sets.
