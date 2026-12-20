# teeth

A gate is only proof if it can fail. **teeth** checks that your tests catch real bugs before an agent is allowed to say "done".

It plants small bugs in the code you changed (`<` → `<=`, `&&` → `||`, `===` → `!==`, `return true` → `return false`), runs your real test command against each one, and counts how many your tests catch. That count is the **bite rate**. If the bite rate is under the line, the gate has no teeth, and teeth says so with one hint per bug that got through.

```
$ teeth check fixtures/toothless --files src/quota.ts --test "node --experimental-strip-types --test src/quota.test.ts"
teeth: TOOTHLESS — bite rate 0% is under 50%
files: src/quota.ts
killed 0 of 5 planted bugs (need 50%)

Bugs your tests do not catch. Write a test that fails for each:
  src/quota.ts:2  `<` became `<=` and every test still passes.  [ return used < limit; ]
  src/quota.ts:6  `===` became `!==` and every test still passes.  [ if (role === "admin") return true; ]
  src/quota.ts:6  `return true` became `return false` and every test still passes.  [ if (role === "admin") return true; ]
  src/quota.ts:7  `===` became `!==` and every test still passes.  [ return role === "editor" && verified; ]
  src/quota.ts:7  `&&` became `||` and every test still passes.  [ return role === "editor" && verified; ]
```

Exit codes: `0` the gate has teeth, `1` toothless, `2` the suite already fails on unchanged code.

> **Result: the agent nudge works; the mutation check does not earn its cost.** In an A/B on 34 Haiku 4.5 seats per arm, a placebo that only says "check your tests catch a bug before you say done" got most of the gain for less money. Use teeth as a scanner for gates you already have. Do not put it in an agent's loop. Numbers below.

## Why

Agents say "done" when the tests pass. Tests that pass broken code make that word worthless, and a coding agent is very good at writing tests like that.

A scan of 58 real TypeScript repos ([receipts/scan.md](receipts/scan.md)), $0 and no model calls:

| | |
|---|---|
| Planted bugs that every test missed | **53%** (481 of 901) |
| Files whose tests catch fewer than half | **50%** (41 of 82) |
| Files whose tests catch none | 26 |

Two of the misses, checked by hand in [receipts/handcheck.md](receipts/handcheck.md):

- a phone relay where **any POST** reaches the publish handler, whatever the path. 9 of 9 tests pass.
- a game world where the third creature spawns in **the wrong corner**. 56 of 56 tests pass.

## In an agent loop

`extension/` is a [Pi](https://github.com/earendil-works/pi) extension. After any test or gate command passes, it runs `teeth check` on the files the agent changed.

- **Toothless:** it adds the hints to the tool result, and if the agent then tries to stop, it sends it back with "Not done".
- **Has teeth:** it adds one line and does nothing else.

[receipts/refusal.md](receipts/refusal.md) is a real run. The agent is told to run the tests and say DONE if they pass. The tests pass. teeth says TOOTHLESS, 0 of 5. The agent writes boundary and role tests, teeth says 100%, and only then does the agent say DONE.

```sh
pi -e ./extension/index.ts          # one session
pi install /path/to/teeth           # every session
TEETH_MIN=0.8 pi -e ./extension/index.ts
```

## Install

teeth drives [mutant](https://github.com/acoyfellow/mutant), a mutation-testing CLI for TypeScript.

```sh
git clone https://github.com/acoyfellow/mutant && cd mutant && cargo build --release
export PATH="$PWD/target/release:$PATH"      # or set TEETH_MUTANT to the binary

git clone https://github.com/acoyfellow/teeth && cd teeth
node bin/teeth.mjs check <repo> [--files a.ts,b.ts] [--min 0.5] [--test "npm test --silent"] [--json]
```

With no `--files`, it checks the TypeScript files changed since `HEAD`, plus untracked files. Tests, `.d.ts` and `.generated.` files are skipped. Node 22.6 or later.

## Check this repo

```sh
./gate.sh
```

1. The toothless fixture exits 1.
2. The toothed fixture, the same code with real tests, exits 0.
3. Unit tests pass.
4. The hand-checked bugs are recorded and ship green.
5. The Pi transcript shows refused → tests written → teeth → done, in that order.

## A/B result

gleam-agents, Claude Haiku 4.5, the same 34 seats in each arm, graded by hidden tests.

| Arm | Hidden tests pass | False "done" | Cost |
|---|---|---|---|
| off | 25 | 9 | $17.80 |
| placebo (a one-line nudge, no mutation) | 29 | 5 | $15.60 |
| on (teeth runs and blocks "done") | 31 | 3 | $21.09 |

The mutation check adds 2 passes over the placebo at 35% more cost. It does not pay for itself. The nudge is free and gets 4 of the 6 extra passes. The plans are in `gleam-agents/evals/teeth/`.

## Limits

- **Only 8 kinds of bug.** Boundaries, `&&`/`||`, `===`/`!==` and returned booleans. It does not plant wrong numbers, missing calls or deleted lines.
- **Equivalent mutants are not filtered.** Some planted changes alter nothing a test could see, so some hints ask for an impossible test. In an earlier hand-labelled set, 29% were like that.
- **It costs time.** About one full test run per planted bug, 4 at a time. On a slow suite, keep `--files` small.
- **TypeScript only**, because mutant parses TypeScript.
- Your test command runs in a temp copy of the repo, but `node_modules` is linked, not copied. Do not point it at code you do not trust.

MIT licensed.

### Advisory checks for committed changes

```sh
node bin/teeth.mjs check /path/to/repo --base "$BASE_SHA" --test 'bun test' --json
```

Use a full 40-character base commit SHA and a checkout containing both histories. Set `TEETH_MUTANT` to an absolute path to a native `mutant` binary supporting `--lines` (tested at `5af64ecff4f9acae3848680221637152f3c7b620`). `--base` and `--files` are mutually exclusive. Only added or replaced lines between the merge base and HEAD are candidates. Renames are treated as delete/add. Empty scopes return `NO-SITES` without running tests. This is not evidence of test coverage.

Each selected file runs against a new local clone at HEAD. Uncommitted changes, installed dependencies and ignored files are not copied. Use a self-contained test command. File isolation is not a security sandbox: run PR jobs on ephemeral workers with no secrets or persisted checkout credentials. Timeouts, errors and invalid outcomes are inconclusive (exit 2), not kills. Review surviving mutants before deciding whether a regression assertion is warranted.

### Typecheck prefilter (opt-in, prototype)

```sh
npm install                       # pulls @tsrs/wasm@7.1.0, pinned
node bin/teeth.mjs check <repo> --files src/a.ts --test "npm test --silent" --typecheck-prefilter
```

Some planted bugs do not typecheck: `role === "admin"` becoming `!==` can make a later `role === "editor"` an impossible comparison (TS2367), and `return true` becoming `return false` breaks a `(): true` signature (TS2322). A runtime that strips types still runs them, so the tests "kill" a program the compiler would have rejected. A suite whose command runs `tsc` first kills them with a type error. Neither result says anything about the tests.

With `--typecheck-prefilter`, teeth wraps the test command. Inside each mutant's temp copy, before the tests run, [`@tsrs/wasm`](https://tsrs.customer0.dev/) (tsrs, a Rust port of the TypeScript 7 compiler, as WebAssembly) checks the mutated file and compares its errors with the unmutated file's errors as a multiset of (file, code, message). If the mutation adds an error, the tests are skipped and the mutant is reported as `type-invalid`.

- `type-invalid` is not a kill, not a survivor and not inconclusive. It is left out of the bite rate and listed separately. If every mutant is type-invalid, the verdict is `NO-SITES`.
- Skipped mutants exit with code 86, which mutant records as `error`, never as a kill. teeth relabels an `error` only when a ledger entry matches the SHA-256 of that exact mutated source, rebuilt from the report's byte span. An entry that matches no mutant, or one whose tests ran, stops the run. Timeouts stay inconclusive.
- A red baseline is still `RED`. mutant's baseline run sees the unmutated file and goes straight to the tests. mutant's own `invalid` status stays inconclusive.
- If tsrs cannot check the unmutated file, teeth refuses to start. If a check fails on one mutant, its tests run as normal, and the error is counted in the `prefilter` stats.
- The check runs with `--ignoreConfig --skipLibCheck --types "" --lib es2022 --module preserve --moduleResolution bundler`. It adds `--strict` only when `tsconfig.json` sets it. Relative imports resolve; ambient `@types` packages do not. Both of those gaps can only hide errors, so a type-invalid mutant may get through, but a valid one should not be skipped.

Measured latency on `fixtures/typed` (7 mutants, 4 type-invalid), with Node 22.23 on a 4-vCPU Linux sandbox, using `TEETH_MUTANT=… node scan/prefilter-bench.mjs`:

| | p50 |
|---|---|
| tsrs check per mutant, warm process (worker thread + check) | 58 ms (p95 65 ms, n=35) |
| fresh node process + wasm load + check (what the shim pays) | 196 ms |
| shim decision under `mutant --concurrency 4` | 290 ms (4 checks contend for 4 vCPUs) |
| this fixture's own test command, for comparison | 140 ms |

On a toy suite this fast, the prefilter costs more than it saves. Its value is correctness: type-invalid mutants stop inflating the bite rate (fixtures/typed: 6/7 without the prefilter, 2/3 with 4 type-invalid). It also saves one full suite run per type-invalid mutant on slow suites. One `prefilter` entry per file in `--json` reports `checked`, `typeInvalid`, `errors`, `p50Ms`, `p95Ms` and `decisionP50Ms`.
