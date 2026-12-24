# Preflight

Crash-test your AI app's bill before you ship. Preflight attacks your running app with real HTTP requests,
through a mock AI provider that counts every token and costs $0, then applies guards you approve and
re-runs the same attacks to prove the fix.

> Status: **phase 3 (discover, prove, fix, verify)**. `preflight scan` reads the code and lists AI routes and cost
> risks with file and line; `preflight check` attacks them through a $0 mock AI provider and blames a line of code
> for every failure; `preflight fix` writes the guards into your files for review in your IDE; `preflight verify`
> re-runs the same attacks and shows before and after.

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

## 4. Run `preflight scan` (reads code, never runs it)

```bash
pnpm scan                                   # StudyBuddy
pnpm preflight scan ../any-nextjs-app       # any App Router project
pnpm preflight scan ../any-nextjs-app --json
```

Severity: CRITICAL (exposed key) · FAIL · WARN (protection only under a condition) · REVIEW (could not tell) · PASS.
Files that do not parse are listed as skipped; calls it could not follow are listed under NOT FOLLOWED.
Exit 1 when anything is CRITICAL or FAIL.

### Optional: AI review with Gemini (`--ai`)

For code the patterns cannot settle (custom wrappers, guards that only apply sometimes), Preflight can ask Gemini.
Only the flagged files are sent, keys are masked, `.env` files are never sent, and every answer must quote the
exact line it relies on, or it is thrown away. AI answers can only add REVIEW items; they never mark anything safe.

```bash
export GEMINI_API_KEY=your-key-here           # Git Bash; never commit it
pnpm preflight scan apps/sample-app --ai-dry-run   # see what would be sent, send nothing
pnpm preflight scan apps/sample-app --ai
pnpm preflight check --project apps/sample-app --cmd "pnpm dev" --ai
```

Model: `gemini-3.6-flash` by default; change it with `--ai-model` or `PREFLIGHT_AI_MODEL`.
Answers are cached in `<project>/.preflight/ai-cache.json` (ignored by git).

### How the scanner decides: PASS only with proof

Every check ends in one of three states. **PASS** means proven safe: a fixed number for `max_tokens` (or a
same-file `const`, or `Math.min(..., 1000)`), a known rate-limit library or `withPreflight`, a real size
threshold on the input (not `.length > 0`), or a validation schema with `.max()`. **FAIL** means proven unsafe:
no cap at all, `max_tokens: undefined` or `null`. **REVIEW** means it could not prove either way: a cap read
from a lookup table, a custom limiter function or usage quota, options built in another file. A cap that
applies on one branch only is **WARN**. When unsure it says REVIEW, never PASS, and `preflight check` settles
each one with live requests.

Two context labels change how to read a route: **resumable streams** (generation continues after a disconnect on
purpose, so a missing abort signal is REVIEW, not FAIL) and **bring your own key** (each user's own API key pays).

What the scanner knows about each SDK (OpenAI chat and Responses, Anthropic, the Vercel AI SDK, Gemini's legacy
`startChat`/`sendMessage(Stream)` and `@google/genai`'s `models.generateContent(Stream)`, `chats.create` +
`sendMessage(Stream)` and `interactions.create`) is a table in `packages/core/src/discover/rules.ts`: a new SDK is
a new entry. Patterns found in real open-source apps are locked by `fixtures/real-world` and `rules.test.ts`.

## 5. Run `preflight check`

```bash
pnpm check
```

This scans StudyBuddy, finds its three AI routes, starts it with the mock provider, runs every probe, prints the
report with the line of code behind each failure and exits with **1** (vulnerable). Takes about 50 s.
Routes listed under `"routes"` in `preflight.config.json` override what the scanner finds.

Other ways to run it:

```bash
# any project: point --project at it and give the command that starts it
pnpm preflight check --project ../my-app --cmd "npm run dev"

# machine-readable report for CI
pnpm preflight check --project apps/sample-app --cmd "pnpm dev" --json > report.json

# against the hosted demo on Deployxa (its mock provider is inside the container);
# the control route needs the demo's secret, so export it first:
export PREFLIGHT_CONTROL_TOKEN=<the PREFLIGHT_CONTROL_SECRET you set in Deployxa>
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

## 5b. Fix and verify (review in your IDE)

```bash
pnpm check     # 1. prove the problems (8 FAIL on StudyBuddy); the evidence is saved in .preflight/
pnpm fix       # 2. write the guards straight into the files
               # 3. open Source Control in your IDE (VS Code: Ctrl+Shift+G) and keep or discard each change
pnpm verify    # 4. type-check what you kept, re-run the same attacks, print before and after
pnpm undo      #    put everything back (or: git checkout apps/sample-app && git clean -f apps/sample-app/lib)
```

For any project: `pnpm preflight fix --project <dir>`, then `pnpm preflight verify --project <dir>`.

What `fix` does:

- Writes one file, `lib/preflight-guard.ts`: about 100 hand-written lines, no dependencies, yours to keep.
  `withPreflight(handler, limits)` answers 413 for an oversized request before anything is counted, 429 when one
  client goes over `maxRpm` (default 20/min), and 429 when the route as a whole goes over `routeRpm` (default 2 x
  maxRpm). The route budget is what stops bots that forge X-Forwarded-For.
- Wraps each exposed handler: `export async function POST` becomes `async function postHandler` plus
  `export const POST = withPreflight(postHandler, {...})`. An existing wrapper is kept:
  `withPreflight(withTeamQuota(explain), {...})`.
- Adds `max_tokens` (or `maxOutputTokens` for the Vercel AI SDK) after any spread so it always applies, passes
  `req.signal` to streaming calls, and puts a ceiling on retry loops (and turns off the SDK's own retries inside them).
- Puts a `// preflight:` comment on every change, naming what the attack showed (e.g. `bot flood answered 30/30`).
- Never edits a leaked key (it lists the manual steps), never edits a file with a syntax error, and leaves code it
  cannot rewrite safely as a MANUAL step with the reason.

Safety rails: `fix` refuses to write over files with uncommitted changes (they would mix with its changes in the
review) unless you pass `--force`; it backs up the originals in `.preflight/last-run/`; it type-checks before and
after and puts back any file its patch would break. `--dry-run` prints the diff and writes nothing. A custom
limiter it cannot read (like `withTeamQuota`) is only wrapped when a live probe proved it can be bypassed.

`verify` catches what a partial review can break, for example a discarded guard file whose import was kept. Its exit
code follows `check`: on StudyBuddy it stays 1 after the fix because of the leaked `NEXT_PUBLIC_` key, which only a
person can deal with. Delete that line in `lib/client-config.ts` and verify exits 0.

Limits: counters live in the server's memory, which is right for one long-running server (like the Deployxa
container). On serverless hosts each instance counts on its own; use a shared store such as Redis there. Wrapping is
automatic for App Router route handlers; server actions get a manual step.

## 5c. Fix with review in VS Code (Copilot-style)

`preflight fix` above writes everything and leaves the review to Source Control. The VS Code extension instead
shows each change inline, the way Copilot Edits does, and writes only what you accept.

Install it once:

```bash
pnpm vsix                                                   # builds packages/vscode/preflight-vscode.vsix
code --install-extension packages/vscode/preflight-vscode.vsix
```

(Or open the repo in VS Code and press F5, "Run Preflight extension", to try it in a development window.)

Use it:

1. `pnpm check` in a terminal, so the fixes come with live evidence.
2. Click the Preflight shield in the activity bar, then **Fix with review**.
3. Each proposed change appears in your code in green; any line it replaces is shown struck through beside it.
   Above each change: **Accept · Decline · Edit · Compare** and the evidence (`fixes: bot flood answered 30/30`).
   - **Edit**: select the green block and type in it, e.g. change `maxRpm: 20` to `50`. Accept keeps your version.
   - **Decline**: puts the original back exactly, leaving your other changes alone.
   - **Compare**: opens the file against its original side by side.
4. A file is saved when every change in it is decided. `lib/preflight-guard.ts` is kept if any route that uses it was
   accepted and removed if all of them were declined. Ctrl+Z works as usual.
5. When the last change is decided, **Re-run attacks** runs `preflight verify` in a terminal: the same attacks,
   before and after.

The extension never decides a fix: it asks the CLI (`preflight fix --plan-json`) and shows exactly that plan. It
refuses to start if a file changed after the plan was made. Settings: `preflight.project` (folder to fix) and
`preflight.cliCommand` (default `pnpm -s preflight` when the workspace has that script, else `npx preflight`).

## 6. Deploy the demo to Deployxa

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
   - Environment variable: **PREFLIGHT_CONTROL_SECRET** = a long random string (for example the output of
     `openssl rand -hex 24`). It switches on the control route that `check --control` and the spike use; without it
     that route answers 404. Everything else is set by the image. Do **not** add a real OpenAI key.
4. Deploy and wait for the health check to go green. Open `https://<your-app>/` and `https://<your-app>/api/health`.
5. Run the spike against the deployed app from your machine:
   ```bash
   PREFLIGHT_CONTROL_TOKEN=<your secret> pnpm spike --app https://<your-app> --control https://<your-app>/api/preflight-control
   ```

## 6b. The hosted `/run` page (Phase 4)

`https://<your-app>/run` lets anyone watch the whole loop without installing anything: it attacks StudyBuddy's three
AI routes, then the same attacks on the routes `preflight fix` wrote, and shows before and after (8 FAIL to 0 FAIL,
about $231/hour to $2.64/hour at gpt-6-luna prices, in about 90 seconds). Everything else on the domain is StudyBuddy.

How it is built (one container, 512 MB):

- **At build time** `apps/web-runner/build-fixed.ts` runs `preflight fix` on StudyBuddy, using the evidence of a real
  `preflight check` (`apps/web-runner/evidence/studybuddy-check.json`), and writes the patched routes to
  `app/api/fixed/*` before `next build`. The "after" column runs exactly that code. These routes are git-ignored and
  never exist in your working copy.
- **At run time** `apps/web-runner/server.ts` (plain Node, no framework) serves `/run`, runs one attack at a time in
  order (each visitor sees their place in line; a closed tab leaves the line), streams progress, and passes every other
  request, hang-ups included, to StudyBuddy. The mock AI provider runs inside the same process. The runner's own
  endpoints are protected by the same `withPreflight` guard that `fix` writes.
- **Memory**, measured in a local simulation: about 290 MB idle and **364 MB at the peak of a run**, for the runner,
  mock and StudyBuddy together. StudyBuddy was scanned at build time, so the runner never loads the TypeScript compiler.
- **Repo scan:** scanning an arbitrary repo loads the TypeScript compiler (about 230 MB) and would push the container
  over 512 MB, so the live "paste a GitHub URL" scan is **off** by default and the page shows precomputed scans of
  `vercel/ai-chatbot` and `mckaywrigley/chatbot-ui` (commit and date shown). On a bigger plan set `REPO_SCAN=1`; it
  then also refuses a scan when the container lacks the memory, instead of crashing.

Run it locally (three terminals, from the repo root):

```bash
node --experimental-strip-types apps/web-runner/build-fixed.ts       # writes app/api/fixed/* (git-ignored)
cd apps/sample-app && PORT=3001 OPENAI_BASE_URL=http://127.0.0.1:4100/v1 npx next dev -p 3001
cd apps/web-runner && START_MOCK=1 node --experimental-strip-types server.ts   # then open http://localhost:3000/run
```

## 7. What to report back

Send the spike's three result lines from **both** runs (local and Deployxa). The three outcomes mean:

| Result | Meaning | Next step |
| --- | --- | --- |
| Vulnerable FAIL, fix PASS | The probe works on this platform | Go to phase 1 |
| Both FAIL | The host does not pass client disconnects to `req.signal` | Platform finding; show the zombie probe locally in the video |
| Vulnerable PASS | The host or a proxy ended the stream another way | Send the output; we adjust the sample route |

Also note whether streamed text in the browser arrives word by word or all at once on Deployxa
(all at once means the host buffers streaming responses).

## Safety

The sample app is deliberately vulnerable. Never give it a real API key. The `preflight-control` endpoints work only when
`PREFLIGHT_DEMO=1` (the demo image sets it) **and** `PREFLIGHT_CONTROL_SECRET` is set; each call must send that secret in
`x-preflight-control-token` (compared in constant time). The `x-preflight-guards` header works only when
`PREFLIGHT_DEMO=1`.
