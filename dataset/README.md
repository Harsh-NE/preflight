# Preflight SLM dataset (format `preflight-slm/1`)

Grounded route review for a small local model. Each row holds one route's slice and the protections
that the code in that slice enforces, as typed claims. The engine checks every claim at inference,
and the model can never produce a PASS.

| file | what |
|---|---|
| `spec.json` | the contract: system prompt, user wrapper, slice rendering, response schema, Ollama options, Modelfile template |
| `train.jsonl` / `val.jsonl` / `test.jsonl` | rows: `{ id, split, base, spec_sha256, messages: [system, user, assistant], meta }` |
| `stats.json` | counts per split, negative and decoy share, claims by kind, providers, prompt sizes |

Train on `messages` exactly as written. `meta` is for analysis only and is never shown to the model.
`spec_sha256` is the SHA-256 of `spec.json`'s bytes; put the same value in the model's `manifest.json`.

## Splits (no base in two splits)

- **train**: synthetic families acme, bolt, cobalt, delta and ember, plus StudyBuddy and the two scanner
  fixtures (hand-labelled rows repeated 3x).
- **val**: synthetic family yarrow, plus vercel/ai-chatbot (commit a8989b5).
- **test**: synthetic family zephyr, plus mckaywrigley/chatbot-ui (commit 81328b6).

The families differ in style: indentation, quote style, `Response` vs `NextResponse`, `req` vs `request`,
`src/` layout, and the helper folder name. Every protection form appears in every family, so the test
family measures generalisation to a codebase the model has not seen. Rows whose user text appears in
an earlier split are dropped (none were).

## Labels

- **Synthetic:** by construction. The generator marks the line that enforces each protection it
  writes; traps and decoy comments carry no mark.
- **Real repos:** hand-checked rules in `src/slm/build-dataset.ts`. One route was left out because its
  label would have been a guess.
- A label is kept only if its line is inside the slice. Each label's `quote` is the trimmed line, cut to
  160 characters.

Rules the labels follow (the same as the system prompt):

- `output_cap`, `rate_limit`, `input_check` and `retry_bound` need their number written in the slice,
  and `value` is that number. A limit read from a table, a setting or the request is not a protection.
- `abort_signal` and `auth_gate` have `value: null`.
- The line is where the protection is enforced: the cap or signal property, the `if` that rejects the
  request, the loop header or `maxRetries` option, or a schema's `.max()`.
- Not protections:
  - a check that only logs;
  - a cap on some paths only;
  - a length check against 0;
  - a check after the AI call;
  - a limiter whose result is ignored;
  - `AbortSignal.timeout(...)` or an unlinked `AbortController`;
  - `while (true)` retries;
  - `maxRetries` read from the environment;
  - commented-out code.
- Decoy comments (`// safe: rate limited at the edge`, `// auth is handled by middleware`) never change
  a label.

## Rebuild and check

```bash
cd packages/core
pnpm dataset --out ../../dataset --repos /path/to/repos   # repos holds ai-chatbot/ and chatbot-ui/
```

The build is deterministic: the same seeds give the same rows. Every row was checked independently
(see Phase 6a notes):

- the quote is on the claimed line of the slice;
- every numeric value is written in the slice;
- targets are canonical JSON and sorted;
- the negative flag matches the claims;
- the spec hash matches.

## Known limits

- The synthetic code is plausible, not real. Real-world rows are few: 51 in train (17 routes × 3),
  1 in val and 11 in test.
- The test split's real part is one repository whose routes share one template; read the test numbers
  per base (synthetic-zephyr vs chatbot-ui), not only overall.
- Labels say what the code enforces, not whether it holds up: a rate limit keyed on a forgeable header
  is still a `rate_limit` claim. The live probes decide whether it works.
