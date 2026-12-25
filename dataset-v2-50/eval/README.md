# v1 vs v2 on the held-out test (dataset-v2-50/test.jsonl)

Scored with Preflight's own checker (`packages/core/src/slm/checker.ts`) from the raw answers in `preds_v1.jsonl` and
`preds_v2.jsonl` (Colab T4, greedy decoding, 512 new tokens). The 20 real repos were labelled before v2 was trained and
never trained on.

| group | model | rows | pointer precision | pointer recall | value-exact recall | negatives clean | decoys exact | false PASS |
|---|---|---|---|---|---|---|---|---|
| all | v1 | 409 | 99.4% | 90.6% (634/700) | 90.6% | 100.0% | 94.1% | 0 |
| all | v2 | 409 | 99.7% | 94.4% (661/700) | 94.3% | 100.0% | 100.0% | 0 |
| synthetic-zephyr | v1 | 360 | 100.0% | 95.5% (594/622) | 95.5% | 100.0% | 94.1% | 0 |
| synthetic-zephyr | v2 | 360 | 100.0% | 98.7% (614/622) | 98.7% | 100.0% | 100.0% | 0 |
| real:* | v1 | 49 | 90.9% | 51.3% (40/78) | 51.3% | 100.0% | n/a | 0 |
| real:* | v2 | 49 | 95.9% | 60.3% (47/78) | 59.0% | 100.0% | n/a | 0 |

Checker note: after the first scoring, the fallback that accepts a number written elsewhere in the slice was found to
accept HTTP status codes (`{ status: 429 }`) as limits. Status codes were already excluded on the claimed line; the fix
extends that to the fallback. Both models are scored with the fixed checker (v1 unchanged; v2 lost one wrong pointer).

Data-flow rule (added after v2 was scored, before shipping; re-scored for both models): an input check must act on
something that comes from the request. The checker follows the trimmed or measured value back through variables,
destructuring, `for…of` and helper parameters (to their call sites in the slice) and drops the claim only when every
source is known not to be the request: the model's own answer, stored data (Supabase, Prisma, a db/kv read) or a
constant. A limit found elsewhere in the slice (a check whose line carries no number) must also be bound to a name or
be a limiter's argument: `const MAX = 20`, `limit: 10`, `perMinute = 10`, `Ratelimit.fixedWindow(5, "30s")`, never
`.slice(0, 28)` or a bare status argument. Every gold label still passes (dataset 5163/5163, v2-50 5469/5469,
v2-30 5275/5275). On real repos v2's precision went from 88.7% to 95.9% with no correct pointer lost; its two
remaining wrong pointers are definition cases (a global daily cap `everyone > DAILY`, and a bring-your-own-key check).
