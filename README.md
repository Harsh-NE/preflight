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

### Optional: local review model (`--ai local`, runs on your machine)

A 1.5B model fine-tuned for Preflight reads each AI route's slice (the handler, its wrappers and helpers,
numbered as in your files) and points at the lines that enforce a protection. It runs in Ollama on this
machine; Preflight refuses any Ollama address that is not 127.0.0.1, ::1 or localhost, so your code
never leaves it.

```bash
# once: install Ollama (https://ollama.com), then
pnpm preflight model pull                     # downloads the pinned GGUF, checks SHA-256, ollama create
pnpm preflight scan apps/sample-app --ai local
pnpm preflight check --ai local               # same, inside a full check
pnpm preflight slices --project apps/sample-app   # exactly what the model reads
```

`model pull` reads `packages/core/src/slm/manifest.json`. The download address must be the Hugging Face
`resolve/<40-char commit>` address, the file must match its SHA-256 before Ollama sees it, and the model
must have been trained on this Preflight's prompt spec (`spec_sha256`). The Modelfile is written from
`dataset/spec.json`. Already downloaded it (e.g. from Drive)? `pnpm preflight model pull --from-file
preflight-reviewer-q4_k_m.gguf`; the hash is still checked.

Every claim the model makes is checked before you see it:

1. Its file and line are in the slice.
2. Its quote is on that line, and the line is not a comment.
3. The code there is that kind of protection: a cap or signal property inside the paid call (not in some
   other fetch, not under a condition), an `if` that throws or returns a response, a bounded loop or
   `maxRetries`, a schema `.max()`.
4. For numbers, the claimed value is on that line (or in a constant or default the line names); if the
   line has no number, it must be written elsewhere in the slice.

What survives is a **REVIEW** pointer next to the static finding it explains. It never becomes a PASS:
the live attacks decide. When checked pointers keep going through the same helper the scanner does not
know (say `allowRequest(` in 2+ routes), Preflight writes a proposed rule to
`.preflight/rules.proposed.json` for you to review; nothing is applied.

Measure it yourself (base and fine-tuned through the same Ollama request, schema-constrained):

```bash
ollama pull qwen2.5-coder:1.5b-instruct-q4_K_M
pnpm preflight model eval --data dataset/test.jsonl \
  --model qwen2.5-coder:1.5b-instruct-q4_K_M --model preflight-reviewer:cbbd1f33085f --out eval.json
```

Held-out test set (371 rows; train and test share no base; scored from the Colab run, replayed through
this checker with identical results):

| model | slice set | rows | pointer precision | pointer recall | negatives clean | decoys exact | false PASS |
|---|---|---|---|---|---|---|---|
| fine-tuned | synthetic-zephyr | 360 | 100.0% | 97.7% | 100.0% | 97.8% | 0 |
| fine-tuned | chatbot-ui (real) | 11 | n/a (0 kept) | 0.0% (0/9) | 100.0% | n/a | 0 |

On chatbot-ui the model missed the sign-in check that lives inside a helper (`getServerProfile()`
throws): the training data only had such checks in the handler or a wrapper. Three times it found the
right line but named the route file; the checker dropped all three. Wrong answers cost recall, not
correctness.

Limits: the checker reads structure, not intent. A validation that throws (`if (!customModel) throw`)
can pass as a sign-in check (0.6% of the trap lines we tried). Checks are judged within the slice: a
limit read from a table the slice does not show is not counted, by design.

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

- Writes the fix straight into each exposed route, in plain code you can read and edit (the default, `--style
  inline`). At the top of the handler: 413 for an oversized request before anything is counted, 429 when one client
  goes over `maxRpm` (default 20/min), 429 when the route as a whole goes over `routeRpm` (default 2 x maxRpm). The
  route budget is what stops bots that forge X-Forwarded-For. The numbers sit in one `const PREFLIGHT_LIMITS` near
  the imports, with the two small helper functions under it, about 35 lines per route and no import.
  A route exported through a wrapper (`export const POST = withTeamQuota(explain)`) keeps the wrapper; the checks run
  before it, so requests the wrapper turns away still count against the route limit.
- `--style helper` does the same with one shared file instead: `lib/preflight-guard.ts` and
  `export const POST = withPreflight(postHandler, {...})` (existing wrappers kept:
  `withPreflight(withTeamQuota(explain), {...})`). Shorter routes, but the logic is out of sight.
- Adds `max_tokens` (or `maxOutputTokens` for the Vercel AI SDK) after any spread so it always applies, passes
  `req.signal` to streaming calls, and puts a ceiling on retry loops (and turns off the SDK's own retries inside them).
- Puts a `// preflight:` comment on every change, naming what the attack showed (e.g. `bot flood answered 30/30`).
- Never edits a leaked key (it lists the manual steps), never edits a file with a syntax error, and leaves code it
  cannot rewrite safely as a MANUAL step with the reason.

Safety rails: `fix` refuses to write over files with uncommitted changes (they would mix with its changes in the
review) unless you pass `--force`; it backs up the originals in `.preflight/last-run/`; it type-checks before and
after and puts back any file its patch would break. `--dry-run` prints the diff and writes nothing. A custom
limiter it cannot read (like `withTeamQuota`) is only guarded when a live probe proved it can be bypassed.

`verify` catches what a partial review can break, for example (helper style) a discarded guard file whose import was
kept. Its exit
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
2. Click the Preflight shield in the activity bar, then **Fix with review**. The changes open in the **Source Control**
   view under *Preflight*, next to Git, like a change list: **To review**, **Accepted**, **Declined** and **Fix
   yourself**, with the number left to review on the badge.
3. Each entry has **✓** (keep) and **✗** (put the original back) beside it; select several to decide them together,
   or use ✓✓ / ✗✗ in the view's title bar. Clicking an entry jumps to the change in your code, which is coloured:
   - **green**: Preflight's proposal, untouched. Any line it replaces is shown struck through beside it.
   - **yellow**: a proposal you edited (e.g. `maxRpm: 20` changed to `50`). ✓ keeps your version.
   - **red**: a line only you can fix, such as the leaked `NEXT_PUBLIC_` key. Preflight never edits it.
   The same Accept · Decline · Edit · Compare links sit above each change in the editor, with the evidence
   (`fixes: bot flood answered 30/30`).
4. A file is saved when every change in it is decided. With `--style helper` (setting `preflight.fixStyle`),
   `lib/preflight-guard.ts` is kept if any route that uses it was accepted and removed if all of them were declined.
   Ctrl+Z works as usual.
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
  endpoints are protected by the same limits `fix` writes (its helper style, `withPreflight`).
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
