# Preflight SLM dataset v2 — dataset-v2-30

Same format and prompt spec as v1 (`preflight-slm/1`, spec_sha256 `c5c84624c293d2597f6470e86488763d67e90c422acaa02ce63801f36642576d`), so models trained on
either load with the same `manifest.json` rules and run through the same checker.

**What is new in v2: real code.** 50 public Next.js App Router repos with AI routes, pinned to commits and
labelled by hand, route by route (121 routes, 151 claims). This is the first such labelled set we know of:
the closest prior work is Python-only or covers other defects (Hydrangea's 100 RAG apps has no pattern for
missing max tokens, timeouts, retries or rate limits; SpecDetect4LLM's "Unbounded Max Metrics" smell covers
200 Python systems).

## Splits

| split | rows | of which real | real repos | real mutations | negatives | decoys |
|---|---|---|---|---|---|---|
| train | 2571 | 120 | 8 | 48 | 33.6% | 14.7% |
| val | 245 | 5 | 2 | 0 | 28.6% | 14.7% |
| test | 409 | 49 | 20 | 0 | 31.1% | 16.6% |

- **test** = synthetic family zephyr (360 rows) + **20 real repos held out** (49 routes, 10 popular and 10 small):
  labelled before any training, never trained on, and the **same file in dataset-v2-50 and dataset-v2-30**,
  so the two studies (and v1) compare on identical rows.
- **dataset-v2-30** trains on 8 study repos (each route 3x, plus line-preserving mutations of
  that real code) and validates on 2; dataset-v2-50 is the same with 25 and 5. Synthetic
  rows and v1's hand-labelled rows (StudyBuddy, scanner fixtures) are identical in both.
- `extra/v1-real.jsonl`: v1's held-out real repos (vercel/ai-chatbot, mckaywrigley/chatbot-ui) with v1 labels,
  for reference only. Repo 29 in the training set is a fork of chatbot-ui, so chatbot-ui is no longer a clean test.
- Splits are by repo, never by route. Near-copies stay together: repos 10 and 23 (one template), 26 and 32
  (next-ai-draw-io and a copy), and 29 (the chatbot-ui fork) are training-only. No test slice appears in train.

## How the real repos were chosen

1. GitHub code search for AI calls in `app/api/**/route.ts` (streamText, generateText, chat.completions.create,
   responses.create, Anthropic messages.create, generateContent): 3,000 hits in 2,372 repos.
2. Kept non-fork, non-archived repos under a permissive license (MIT, Apache-2.0, BSD, ISC, Unlicense, 0BSD,
   MPL-2.0, CC0): 484. 1,705 had no license and were left out because their code cannot be redistributed.
3. Alternated popular (10+ stars, 70 candidates) and small (0–9 stars) repos in a seeded random order, cloned each
   at its default branch's head, and kept those whose AI routes the slicer reaches, at most 8 routes per repo,
   skipping near-copies of a repo already taken: 50 repos, 25 per tier.

## How they were labelled

For every route, the checker's own structure rules listed candidate lines; each candidate was then accepted,
rejected or corrected by reading the slice, with the reason recorded in `packages/core/src/slm/study/labels.txt`.
Rules (the spec's, applied to real code):

- **Input checks** limit the request's own input: its length, a truncation, or a message-count cap. Truncating
  stored data, scraped pages, repository files or model output is not an input check.
- **Sign-in checks** reject requests without a user, session or credential (an API key or bearer token for a
  webhook counts). A 404 for a missing record, an origin or human check, consent, or "bring your own key" is not one.
- **Rate limits and quotas** count only with their number visible in the slice. A limit in a helper the slice
  does not show, read from the environment, or written only in a comment is not counted.
- **Caps** need a fixed number on every path; `cond ? undefined : N` or a model-specific lookup is not one.
- The line is where the request is turned away, or the cap or signal property. Every one of the 151 claims passes
  the checker, and so does every label in every row of this dataset.

While labelling, three checker rules were tightened (they apply to all datasets and to `--ai local`):
`rate_limit` needs a rate-limit cue (429, limit, quota, too many, or a limiter call), `retry_bound` a retry cue,
and an HTTP status passed to `error(429, …)`-style helpers no longer counts as the limit. A chained
`.slice(-N)` on its own line is accepted where the number is written.

## Mutations of real code (train only)

Each edit keeps every line where it was, so labels stay exact: a cap or signal set to `undefined`, a single-line
check commented out, a truncation removed (the label goes); a limit's number changed (the label's value follows);
a false `// safe: …` comment on the handler line (labels unchanged).

## Evaluate

Score v1 and the new model on `test.jsonl`, and report `synthetic-zephyr` and `real:*` (all 20 held-out repos)
separately; per-repo numbers are in `preflight model eval --out` JSON (`by_base`).

## Limits

- 121 routes is small. The test's real part is 49 routes from 20 repos, and one repo (exdeck) carries many of its
  claims: read per-repo numbers, not only the total.
- Labels were written by one reviewer (with the checker's candidates), not two independent ones.
- Labels say what the code enforces, not whether it holds up; the live probes decide that.
- Only permissively licensed repos are included, so quick demos without a license are not represented.

## Repos

| # | repo @ commit | tier | license | routes | split |
|---|---|---|---|---|---|
| 0 | [moazamdotdev/shadway](https://github.com/moazamdotdev/shadway/tree/2067deb11496e63c9376e042a5d8e0d1fe2ec9a5) | popular | MIT | 4 | unused |
| 1 | [gderamchi/harmony](https://github.com/gderamchi/harmony/tree/6f7e5c843863fb7eb1145195f93a12a92a04677c) | small | Apache-2.0 | 1 | unused |
| 2 | [ibelick/prompt-kit](https://github.com/ibelick/prompt-kit/tree/5a9496635cc0e1bf7679fe2a9e35d9b36b99c08a) | popular | MIT | 4 | val |
| 3 | [gjkeller/keller.cv](https://github.com/gjkeller/keller.cv/tree/fe8d3e9738534844d911e7181e85f1df34e8b1f9) | small | MIT | 1 | val |
| 4 | [fuma-nama/mixedbread-chat](https://github.com/fuma-nama/mixedbread-chat/tree/19ad6b620e904ddbcdf43186fddaa97100c1f181) | popular | MIT | 1 | test |
| 5 | [jatin12-alt/CodeSense-AI](https://github.com/jatin12-alt/CodeSense-AI/tree/bbe79caf6a282aef2145b3300918316c4572c032) | small | MIT | 5 | test |
| 6 | [Kevin-Liu-01/Loop](https://github.com/Kevin-Liu-01/Loop/tree/f2be37da8515ef855e893e11ab1caef9b4a21908) | popular | MIT | 4 | test |
| 7 | [cyrilkups/Portfolio](https://github.com/cyrilkups/Portfolio/tree/7f990fab3b74b96c0082d4c2144e58941efde777) | small | MIT | 1 | test |
| 8 | [KasPeR0990/yurei-app](https://github.com/KasPeR0990/yurei-app/tree/1eb187f969043a804d4a8a63a5f4e87fc6d4e43d) | popular | Apache-2.0 | 1 | unused |
| 9 | [HeXiaoShu520/mermaid-visual-editor](https://github.com/HeXiaoShu520/mermaid-visual-editor/tree/d1548730a98106b9a99b363c9b58e031d682adc8) | small | MIT | 2 | unused |
| 10 | [SAGAR-TAMANG/sagartamang.com](https://github.com/SAGAR-TAMANG/sagartamang.com/tree/9ac6770c4da208e3322d59a94ad3dbe353b77e50) | popular | MIT | 1 | unused |
| 11 | [jha16rohit/knowsamvidhan](https://github.com/jha16rohit/knowsamvidhan/tree/d132bfaeaf66532bbb3de7617cd4f43d1f59d5dc) | small | MIT | 1 | unused |
| 12 | [GrapeCityXA/spreadjs-ai-agent](https://github.com/GrapeCityXA/spreadjs-ai-agent/tree/8d221ec74eadf54e01b782907eb76a7d88b261a8) | popular | Apache-2.0 | 2 | unused |
| 13 | [MentterLabs/fourthchat](https://github.com/MentterLabs/fourthchat/tree/9a23306988062477542b20d0244b8c33c75d0f6a) | small | MIT | 3 | unused |
| 14 | [instavm/coderunner-ui](https://github.com/instavm/coderunner-ui/tree/d471f3905fcfd9bc8d4319d9a195d05dea71412c) | popular | Apache-2.0 | 1 | test |
| 15 | [sandysptra09/sipor-ma-app](https://github.com/sandysptra09/sipor-ma-app/tree/d77ae36c42a362b9e874ef331ce23610e57556a2) | small | MIT | 2 | test |
| 16 | [igorfelipeduca/aqua](https://github.com/igorfelipeduca/aqua/tree/d72926188b9b7259bd513f1502ba8c75e60a09df) | popular | MIT | 1 | test |
| 17 | [itamarhanan/paperless](https://github.com/itamarhanan/paperless/tree/bf4f9fcf42a8e8c74948fb2b2e5eb80d8a5909a6) | small | MIT | 3 | test |
| 18 | [unav4ila8le/foliofox](https://github.com/unav4ila8le/foliofox/tree/df349a793523c14280bad816a423a29db36d7fdd) | popular | MIT | 3 | unused |
| 19 | [shiwani42/recall-desk](https://github.com/shiwani42/recall-desk/tree/b8ab0fd2fe8ea343fc4afe137906499544172b40) | small | MIT | 1 | train |
| 20 | [lokeswaran-aj/open-fiesta](https://github.com/lokeswaran-aj/open-fiesta/tree/ced750b23d53d504bd4e50e8d4dafc9f7b3af1b6) | popular | Apache-2.0 | 4 | test |
| 21 | [samir0607/doc-assistant](https://github.com/samir0607/doc-assistant/tree/971e7568dab78230b5b6f161360e3da8de66516a) | small | MIT | 1 | test |
| 22 | [x1xhlol/zero-calendar](https://github.com/x1xhlol/zero-calendar/tree/5e277794ee524082bc2f1ffff20e3b273c396e23) | popular | MIT | 1 | unused |
| 23 | [eNVy047/narayan.xoraxi.com](https://github.com/eNVy047/narayan.xoraxi.com/tree/f8df251ec22f54e91dfa241ed4e686b197a76045) | small | MIT | 1 | unused |
| 24 | [victorcodess/nexus-ui](https://github.com/victorcodess/nexus-ui/tree/d69deec19ee2f13a5e14cd3dac5a6ff7fe44c8d3) | popular | MIT | 3 | train |
| 25 | [james-julius/recursive-gpt](https://github.com/james-julius/recursive-gpt/tree/cfc206282af3e616ad59db3b3f4477c0fba5883e) | small | MIT | 2 | train |
| 26 | [DayuanJiang/next-ai-draw-io](https://github.com/DayuanJiang/next-ai-draw-io/tree/de622acf32337e7310ad6c5503300d78efd125f1) | popular | Apache-2.0 | 4 | unused |
| 27 | [MeiSiristhebest/mystic](https://github.com/MeiSiristhebest/mystic/tree/609a4d4d68a524ac2e0723a84fabd202261ae7bc) | small | MIT | 1 | train |
| 28 | [aubler/SelfyAI](https://github.com/aubler/SelfyAI/tree/739f90baea952f3fca5120fe22f1b50e25c122c1) | popular | MIT | 1 | unused |
| 29 | [twinnybloggers/chatbot-ui](https://github.com/twinnybloggers/chatbot-ui/tree/322577c28e42170438d3478e7c1b26a7eb24f24f) | small | MIT | 6 | unused |
| 30 | [harshith-vaddiparthy/UGC-dashboard](https://github.com/harshith-vaddiparthy/UGC-dashboard/tree/274c42cc56864fb34c17b56e4743386aa4332e3f) | popular | MIT | 1 | test |
| 31 | [Brainfuel-Quantum-Ai-Labs/DebtShield](https://github.com/Brainfuel-Quantum-Ai-Labs/DebtShield/tree/688853cf4b0b9120ce5f72708ecc438e636d4d9a) | small | MIT | 1 | unused |
| 32 | [chadkunsman/next-ai-draw-io](https://github.com/chadkunsman/next-ai-draw-io/tree/78be33b9eca3587bdbcc80fa49ffe3179ff398eb) | popular | Apache-2.0 | 1 | unused |
| 33 | [deepu0/frontend-junction](https://github.com/deepu0/frontend-junction/tree/1e3936cb825bb16d203b02ef7e84d27b59060729) | small | Unlicense | 4 | test |
| 34 | [izhan0102/exdeck](https://github.com/izhan0102/exdeck/tree/a274ad7682010b44b915644fe242a8b548227848) | popular | MIT | 8 | test |
| 35 | [rachelmiller8833-hub/ArchAI](https://github.com/rachelmiller8833-hub/ArchAI/tree/ee734e25b4ac326573b05cb02366d93d000e24f7) | small | MIT | 5 | test |
| 36 | [cos43/flowpilot](https://github.com/cos43/flowpilot/tree/3019587d6158c3eea0762a8a465f4ce4656a3f98) | popular | MIT | 6 | train |
| 37 | [sa-fw-an/ChatGpt-Clone](https://github.com/sa-fw-an/ChatGpt-Clone/tree/90b1295ee5cbe6cb5b864b18375d0fbd0835a4d9) | small | MIT | 8 | train |
| 38 | [MxCorpIn/Repolyze](https://github.com/MxCorpIn/Repolyze/tree/042469ec176dbf322320348a865eea3d52b5ced6) | popular | MIT | 1 | unused |
| 39 | [Naggin/moneyzin](https://github.com/Naggin/moneyzin/tree/e669c889dcdf9debd62ad17987d5884e7594ba5d) | small | MIT | 1 | train |
| 40 | [senbo1/chat0](https://github.com/senbo1/chat0/tree/7257573ac4cee6d06495bec4f00adbd8cc2f5001) | popular | MIT | 2 | unused |
| 41 | [drali9696/hgh](https://github.com/drali9696/hgh/tree/64ee90e5b6a38113ed19c9145fb19cdb6036c67f) | small | MIT | 2 | train |
| 42 | [RanitDERIA/Chefini](https://github.com/RanitDERIA/Chefini/tree/81f0af6cc29f82830e80ecd3ed4c6ec34266e02f) | popular | MIT | 5 | unused |
| 43 | [newutopiaexpress/swift-ai-voice-assistant-v2](https://github.com/newutopiaexpress/swift-ai-voice-assistant-v2/tree/298e2b27a49d242ebf436240b721b35b0e76f14c) | small | MIT | 1 | test |
| 44 | [openai/openai-sora-sample-app](https://github.com/openai/openai-sora-sample-app/tree/1bd8b5cd47064cfd55b1ee31c7c8e7a6c558889b) | popular | MIT | 2 | test |
| 45 | [zixing8284/fancy-term](https://github.com/zixing8284/fancy-term/tree/1ef180f6000d90f40b300e96ea52da82a0e85009) | small | MIT | 1 | test |
| 46 | [openshiporg/openfront](https://github.com/openshiporg/openfront/tree/62e5321076707546b20024328f52ce2be5953a97) | popular | MIT | 1 | test |
| 47 | [AlbertCJC/openclaude](https://github.com/AlbertCJC/openclaude/tree/edc5b6ec5f167bcc85d9b0975f90115a0b74b554) | small | MIT | 2 | test |
| 48 | [heysagnik/diy-analytics](https://github.com/heysagnik/diy-analytics/tree/a72b94d804a31e8da31e3b2641e41864ca0ea53c) | popular | MIT | 1 | test |
| 49 | [ProofPal/stellar-proof](https://github.com/ProofPal/stellar-proof/tree/464d683548054833df94e85d050fde352c822a2e) | small | MIT | 2 | unused |

Code excerpts from these repos appear in this dataset under their licenses; see `NOTICE.md`.
