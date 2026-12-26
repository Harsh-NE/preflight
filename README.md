# Preflight

**Crash-test your AI app's bill before you ship.** Preflight finds the routes in a Next.js app that call a paid AI
model, attacks them with real HTTP traffic against a mock AI provider that counts every token and costs **$0**,
writes the fixes, and attacks again to prove they hold. Every verdict comes from an attack or a deterministic rule,
never from a model's opinion.

- **Live demo:** https://preflight-demo.deployxa.online/run (press *Attack StudyBuddy*: 8 failed attacks → 1, worst-case bill $232 → under $3 an hour, in about 3 minutes)
- **Scan your repo:** `<scan service URL>` (paste a public GitHub URL, get findings and a patch)
- **Video (3 min):** `<video URL>`

## The problem

An AI route without limits is a bill anyone can run up. One script calling a chat endpoint once a second, with no
rate limit and no output cap, costs about **$231 an hour** at the prices of the model in our sample app, and botnets
go far faster. OWASP lists this as **Unbounded Consumption**: [LLM10:2025](https://genai.owasp.org/llmrisk/llm10-model-theft),
moved up to [LLM06:2026](https://genai.owasp.org/llm2026/llm062026-unbounded-consumption/) in the 2026 list, which
puts cost asymmetry at its center.

The usual protections are simple (a rate limit, an input cap, `max_tokens`, a retry ceiling, stopping generation
when the user leaves, a sign-in check), but they fail in ways that are hard to see by reading code: a limiter keyed
on a header the client can forge, a cap set only under a condition, a retry loop with no ceiling, a stream that keeps
generating after the tab closes. Research on LLM apps finds the same gap: [SpecDetect4LLM](https://arxiv.org/abs/2512.18020)
reports unbounded generation settings in a large share of open-source LLM systems, and defect studies of LLM apps
such as [Hydrangea](https://arxiv.org/abs/2407.05138) do not cover cost limits at all. We found no labelled dataset
of these protections in TypeScript/Next.js code, so we built one (below).

## What Preflight does

```
scan  ──►  check  ──►  fix  ──►  verify
reads      attacks     writes    attacks the fixed
the code   the app     guards    code again
           ($0 mock)   you       (before / after)
                       review
```

| Attack | What it sends | Fails when |
|---|---|---|
| Output cap | normal and long chats | any AI call goes out without `max_tokens` |
| Bot flood | 100 requests from one client | more than the limit are served |
| Header spoofing | the flood from 10 forged `X-Forwarded-For` IPs | the limiter trusts the forged header |
| Oversized prompt | a 50,000-character message | it reaches the AI untrimmed |
| 429 retry storm | the provider answers 429 | one request causes more than 3 AI calls |
| Zombie stream | the client hangs up mid-answer | generation keeps running |

Each failure is pinned to a line of code, priced (`requests/hour × (prompt + output tokens) × model price + egress
+ compute`, formula shown), and fixed in plain code inside the route (rate limit, route budget, input cap,
`max_tokens`, `req.signal`, retry ceiling). A key exposed through `NEXT_PUBLIC_` is reported as a manual step: no
patch can un-leak a key.

**StudyBuddy** (`apps/sample-app`) is a real Next.js app with deliberately unsafe AI routes. On the deployed demo
(runs on 2026-12-26):

| | before | after `preflight fix` |
|---|---|---|
| Failed attacks | 8 | 1 |
| One bot script, worst case | $232 / hour | $2.87–$2.94 / hour |
| Forged IPs at any speed | no limit | at most about $5.80 / hour (route budget 40/min) |

The one attack still failing is honest: forged IPs on the chat route. The guard limits each client to 20 requests a
minute and the whole route to 40, so 30 requests from 10 forged IPs fit inside a fresh minute of the route budget.
Preflight reports it with the fix: lower `routeRpm`, or key the limit on signed-in users. (On a fast laptop the flood
attack has usually used up that minute's budget first, so the same check can pass there; the deployed box is slower.)
The `/run` page recomputes these numbers live on every run.

## Three ways to use it

| | What it does | AI review (optional) |
|---|---|---|
| **CLI** (`pnpm preflight …`) | `scan` reads the code; `check` starts your app and attacks it against the $0 mock; `fix` writes the guards; `verify` re-attacks | `--ai local` (the fine-tuned model in Ollama; code never leaves your machine), `--ai gemini` (API), or bare `--ai` (local if pulled, else Gemini) |
| **VS Code extension** | *Check this app* puts failing attacks and AI pointers in the Problems panel; *Fix with review* shows each fix as a Source Control change you accept (✓), decline (✗) or edit | Setting `preflight.ai`: `off`, `local` or `gemini` (key kept in VS Code's secret storage) |
| **Website** | Paste a public GitHub repo: routes and risky lines, AI pointers, and the exact patch `preflight fix` would write, as a download for `git apply`. It reads code only; it never installs or runs it | Gemini over its API (the server's key, capped per day) |

```bash
pnpm install
pnpm preflight check --project apps/sample-app --cmd "pnpm dev"      # attack (add --ai local or --ai gemini)
pnpm preflight fix --project apps/sample-app                         # write the guards (review them in your IDE)
pnpm preflight verify --project apps/sample-app                      # attack again: before and after
```

## The AI layer: a model proposes, code decides

Static rules cannot know every custom wrapper (`withTeamQuota`, `requireCredits`, a helper three files away). So
Preflight can ask a model where the protections are, but the model can never decide anything:

1. **One contract.** Every model, local or API, gets the same system prompt, the same slice of code (the handler and
   the helpers it calls, with line numbers) and the same JSON schema (`packages/core/src/slm/spec.json`, sha256
   `c5c84624…`). It answers with claims: *kind, file, line, quote, value*.
2. **A deterministic checker** throws out any claim that is not true of the code (`slm/checker.ts`): the file and line
   must be in the slice, the quote must be on that line and not in a comment, the code there must be that kind of
   protection (a cap inside the paid call and not under a condition; an `if` that rejects; a bounded loop), a check
   must come before the AI call, an input check must act on data from the request (followed through variables,
   destructuring and helper parameters; not the model's own output, stored data or a constant), and a number must be
   on the line or bound to a named constant. HTTP status codes never count as limits.
3. **The live attacks judge what is left.** `preflight check` marks each surviving pointer **CONFIRMED** (the attack
   for its kind was stopped as it says), **REFUTED** (the attack got through) or **UNTESTED**. A pointer is never a
   PASS; only attacks produce PASS and FAIL. Fixes are written by deterministic code, never by a model.

### The local model

`preflight-reviewer` is Qwen2.5-Coder-1.5B-Instruct fine-tuned with 4-bit QLoRA (Unsloth, LoRA r=16, α=32, lr 2e-4,
best checkpoint by validation loss) on a free Colab T4, exported to GGUF Q4_K_M (940 MB) and served by Ollama on
your machine. `preflight model pull` downloads it from a pinned Hugging Face commit and checks its SHA-256 before
Ollama sees it ([HarshNE/preflight-reviewer-1.5b-gguf](https://huggingface.co/HarshNE/preflight-reviewer-1.5b-gguf)).

**Training data.** Synthetic Next.js routes in seven code styles (one kept for testing only), with protections, removals and misleading decoys
generated so every label is known by construction, plus a hand-labelled study of **50 public, permissively licensed
Next.js AI repos** (121 routes, 151 labelled protections; repos without a license were left out). Splits are by
repository and near-copies stay in one split; 20 repos are held out for testing and were never trained on.
`dataset-v2-50/` holds the data, licenses (`NOTICE.md`) and the per-repo commit list.

**Held-out results** (409 rows; scored with the checker above; raw answers in `dataset-v2-50/eval/`):

| group | model | pointer precision | pointer recall | negatives clean | false PASS |
|---|---|---|---|---|---|
| 20 unseen real repos | v1 (synthetic only) | 90.9% | 51.3% (40/78) | 8/8 | 0 |
| 20 unseen real repos | **v2 (+ real-repo study)** | **95.9%** | **60.3% (47/78)** | 8/8 | 0 |
| unseen synthetic style | v1 | 100% | 95.5% | 100% | 0 |
| unseen synthetic style | **v2** | 100% | **98.7%** | 100% | 0 |

Without fine-tuning, the base model found 6.7% of the protections on 20 of these synthetic rows through the same
Ollama request; v1 found 100%. Precision is how many kept pointers are right; v2's two wrong ones on real code are definition cases (a
global daily cap, and a bring-your-own-key check). Input-size checks remain the weakest kind (7 of 29 found), mostly
because they live in schemas and helpers a slice shows only in part.

## Honest limits

- **Next.js App Router** route handlers only (TypeScript/JavaScript). Pages Router, server actions and other
  frameworks are not attacked.
- The written rate limiter keeps its counters **in memory**: right for one long-running server; on serverless hosts
  each instance counts on its own, so use a shared store (the comment in the fix says so).
- The limiter keys on the first `X-Forwarded-For` hop; behind a proxy that does not overwrite it, the route budget is
  what caps forged IPs.
- The zombie-stream attack measures hang-ups after the first byte; a disconnect before any byte is not tested.
- The **checker** checks structure and data flow, not meaning: a correct-looking check with the wrong threshold for
  your product passes it. The live attacks are what catch a protection that does not work.
- The real-repo test set is small (78 labelled protections in 20 repos) and was labelled by one person; treat ±2
  points as noise.
- The local model takes about 25 s per route on a laptop CPU (up to about 2 minutes for long routes); a GPU is far
  faster. Decoding is greedy with Qwen's default repeat penalty (1.1) in both the evaluation and Ollama.
- The website reads code only: its AI pointers are UNTESTED until `preflight check` runs on your machine.
- Dollar figures depend on a dated price table (`packages/core/src/pricing.ts`) and stated attack rates.

## Built with (disclosure)

**Open-source libraries:** TypeScript, [ts-morph](https://github.com/dsherret/ts-morph) (code analysis and patching),
[zod](https://github.com/colinhacks/zod) (config validation), [js-tiktoken](https://github.com/dqbd/tiktoken) (token
counting in the mock), [commander](https://github.com/tj/commander.js) (CLI), [tsx](https://github.com/privatenumber/tsx)
(tests), Next.js, React and the `openai` SDK (the StudyBuddy sample app), `@types/vscode` and
[`@vscode/vsce`](https://github.com/microsoft/vscode-vsce) (the extension). Node.js runs the engine with its built-in
type stripping.

**Model training and serving:** [Unsloth](https://github.com/unslothai/unsloth), PyTorch, Hugging Face
Transformers, TRL and Datasets, llama.cpp (GGUF export, through Unsloth), [Ollama](https://ollama.com), Hugging Face
Hub (model hosting), Google Colab (free T4 GPU). Base model:
[Qwen2.5-Coder-1.5B-Instruct](https://huggingface.co/Qwen/Qwen2.5-Coder-1.5B-Instruct) (Apache-2.0), loaded as
`unsloth/Qwen2.5-Coder-1.5B-Instruct`.

**APIs:** Google Gemini API (optional AI review on the CLI, the extension and the website), GitHub (repository
search for the study, and cloning public repos for the website scan), Hugging Face (model download).

**Data:** 50 public GitHub repositories under MIT, Apache-2.0, BSD, ISC, MPL-2.0, Unlicense, 0BSD or CC0 licenses,
listed with commits in `dataset-v2-50/repos.json` and credited in `dataset-v2-50/NOTICE.md`. Model prices from the
providers' public price pages, dated in `pricing.ts`.

**Hosting:** Deployxa (the `/run` demo and the scan service, from this repo's Dockerfile).

**Video:** the pitch video is drawn with cairo and encoded with FFmpeg; the live-demo part is real screenshots of the
deployed site. Its narration is synthesized with [Kokoro-82M](https://github.com/hexgrad/kokoro) (Apache-2.0 weights,
run through [kokoro-onnx](https://github.com/thewh1teagle/kokoro-onnx)), voice `af_heart`.

**Templates:** none. The sample app, the runner page and the extension were written for this project.

**AI tools:** Claude (Anthropic) was used as a coding and writing assistant throughout: code, tests, the dataset
tooling, the training notebooks, the labelling workflow and this README, with every change reviewed and run by the
author. Gemini is used at run time as described above. The fine-tuned reviewer is the project's own model.

## License

MIT. The dataset folders carry the licenses of the repositories they quote (`dataset-v2-50/NOTICE.md`).

---

# Reference: setup and commands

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

### Optional: AI review with Gemini (`--ai gemini`)

The same review the local model does, answered by Gemini over its API: each AI route's slice (the handler and the
helpers it calls) goes out with the same prompt contract (`slm/spec.json`), keys masked in every code line, and the
answer goes through the same checker as the local model's. AI answers can only add REVIEW pointers; `preflight check`
then confirms or refutes each one with the live attack for its kind.

```bash
export GEMINI_API_KEY=your-key-here                         # Git Bash; never commit it
pnpm preflight scan apps/sample-app --ai gemini --ai-dry-run   # see what would be sent, send nothing
pnpm preflight scan apps/sample-app --ai gemini
pnpm preflight check --project apps/sample-app --cmd "pnpm dev" --ai gemini
```

Model: `gemini-3.6-flash` by default; change it with `--ai-model` or `PREFLIGHT_AI_MODEL`. A bare `--ai` picks the
local model when it is pulled, else Gemini when `GEMINI_API_KEY` is set; `--ai off` turns the review off.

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
preflight-reviewer-v2-q4_k_m.gguf`; the hash is still checked.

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
  --model qwen2.5-coder:1.5b-instruct-q4_K_M --model preflight-reviewer:685f383cb23b --out eval.json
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
AI routes, then the same attacks on the routes `preflight fix` wrote, and shows before and after (8 failed attacks to 1,
about $232/hour to under $3/hour at gpt-6-luna prices, in about 3 minutes). Everything else on the domain is StudyBuddy.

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

### Scan-only deployment (the website's "paste a URL")

The same image runs as a second, scan-only service where a scan has the memory to itself (runner alone plus one scan
peaks at about 320 MB, under 512 MB). In Deployxa create a second project from the same repo and set:

| Variable | Value |
|---|---|
| `SCAN_ONLY` | `1` (no StudyBuddy and no attack runs; `/` opens the scan page) |
| `GEMINI_API_KEY` | your key, in the dashboard only (optional: without it the scan, findings and patch still work) |
| `SCAN_AI_DAILY` | AI-reviewed scans per day, default `100` (each sends at most 8 route slices) |
| `DEMO_URL` | the demo's `/run` address, linked from the scan page |

On the demo project set `SCAN_URL` to the scan service's address, and the demo page links visitors there.

What a hosted scan does: shallow clone with symlinks off (a link in the repo cannot point the scanner at server files),
read the code in a memory-capped child process that gets no secrets except the AI key, mask keys in each slice before
it goes to Gemini, check every answer with Preflight's checker, plan the fixes with the same code as `preflight fix`
and return them as a patch `git apply` accepts, then delete the clone. AI pointers are marked UNTESTED there: only
`preflight check` on your machine runs the attacks that confirm or refute them.

Run it locally (three terminals, from the repo root):

```bash
node --experimental-strip-types apps/web-runner/build-fixed.ts       # writes app/api/fixed/* (git-ignored)
cd apps/sample-app && PORT=3001 OPENAI_BASE_URL=http://127.0.0.1:4100/v1 npx next dev -p 3001
cd apps/web-runner && START_MOCK=1 node --experimental-strip-types server.ts   # then open http://localhost:3000/run
```

## Safety

The sample app is deliberately vulnerable. Never give it a real API key. The `preflight-control` endpoints work only when
`PREFLIGHT_DEMO=1` (the demo image sets it) **and** `PREFLIGHT_CONTROL_SECRET` is set; each call must send that secret in
`x-preflight-control-token` (compared in constant time). The `x-preflight-guards` header works only when
`PREFLIGHT_DEMO=1`.
