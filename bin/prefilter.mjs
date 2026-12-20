#!/usr/bin/env node
// Opt-in typecheck prefilter (`teeth check --typecheck-prefilter`).
//
// mutant materializes each mutant in a temp copy of the repo and runs the test command there. With the prefilter on,
// teeth wraps the test command with this file. Before the tests run, it typechecks the mutated source with
// @tsrs/wasm (a Rust port of tsc compiled to WebAssembly) and compares the diagnostics with those of the unmutated
// source. If the mutation adds a type error, the tests are skipped, the mutant is recorded in a ledger, and teeth
// later relabels that mutant `type-invalid`: excluded from the bite rate, never counted as a kill. Anything
// unexpected in a mutant (tsrs crashed, unreadable source) fails open: the tests run as if the prefilter were off,
// and the error is recorded and reported.
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const TYPE_INVALID_EXIT = 86;
export const TSRS_VERSION = "7.1.0";

export const sha256 = (data) => createHash("sha256").update(data).digest("hex");

let tscPromise;
async function loadTsc() {
  tscPromise ??= (async () => {
    const { version } = (await import("@tsrs/wasm/package.json", { with: { type: "json" } })).default;
    if (version !== TSRS_VERSION) throw new Error(`@tsrs/wasm ${version} installed, ${TSRS_VERSION} required`);
    return (await import("@tsrs/wasm")).tsc;
  })();
  return tscPromise;
}

// Best-effort read of `compilerOptions.strict` so the check is no stricter than the project.
export function projectStrict(root) {
  const path = join(root, "tsconfig.json");
  if (!existsSync(path)) return false;
  try {
    const text = readFileSync(path, "utf8")
      .replace(/("(?:[^"\\]|\\.)*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (_, str) => str ?? "")
      .replace(/,(\s*[}\]])/g, "$1");
    return JSON.parse(text)?.compilerOptions?.strict === true;
  } catch {
    return false;
  }
}

export function tscArgs(file, strict) {
  return [
    file, "--ignoreConfig", "--noEmit", "--pretty", "false", "--skipLibCheck",
    "--target", "es2022", "--lib", "es2022",
    "--module", "preserve", "--moduleResolution", "bundler", "--allowImportingTsExtensions", "--types", "",
    ...(strict ? ["--strict"] : []),
  ];
}

// Typecheck one file (and whatever it imports) on the real file system under `root`.
export async function typecheck(root, file) {
  const tsc = await loadTsc();
  const started = performance.now();
  const result = await tsc(tscArgs(file, projectStrict(root)), { cwd: resolve(root), diagnostics: "json" });
  const ms = performance.now() - started;
  if (result.exitCode > 4) throw new Error(`tsrs crashed (exit ${result.exitCode}): ${result.stderr.slice(-200)}`);
  const diagnostics = (result.diagnostics ?? [])
    .filter((d) => d.category === 1)
    .map((d) => ({ file: d.fileName ? relativeTo(root, d.fileName) : null, code: d.code, text: flatten(d) }));
  return { ms, diagnostics };
}

const relativeTo = (root, path) => {
  const base = resolve(root) + "/";
  return path.startsWith(base) ? path.slice(base.length) : path;
};
const flatten = (d) => [d.text, ...(d.messageChain ?? []).map(flatten)].join(" ");
const key = (d) => `${d.file}\u0000${d.code}\u0000${d.text}`;

// Diagnostics present after the mutation but not before, compared as a multiset of (file, code, message):
// positions shift when `>` becomes `>=`, so they are ignored.
export function newDiagnostics(baseline, mutated) {
  const remaining = new Map();
  for (const d of baseline) remaining.set(key(d), (remaining.get(key(d)) ?? 0) + 1);
  const added = [];
  for (const d of mutated) {
    const left = remaining.get(key(d)) ?? 0;
    if (left > 0) remaining.set(key(d), left - 1);
    else added.push(d);
  }
  return added;
}

// mutant reports UTF-8 byte spans; rebuild the exact mutated source to match ledger entries.
export function mutatedSource(original, mutant) {
  const { span_start: start, span_end: end, replacement, original: text } = mutant;
  if (!Number.isInteger(start) || !Number.isInteger(end) || typeof replacement !== "string") return null;
  const bytes = Buffer.from(original, "utf8");
  if (start < 0 || end < start || end > bytes.length) return null;
  if (typeof text === "string" && bytes.subarray(start, end).toString("utf8") !== text) return null;
  return Buffer.concat([bytes.subarray(0, start), Buffer.from(replacement, "utf8"), bytes.subarray(end)]).toString("utf8");
}

const quote = (s) => `'${String(s).replaceAll("'", `'\\''`)}'`;

export function wrapTest(test, ledger, file) {
  return [process.execPath, fileURLToPath(import.meta.url), "--ledger", ledger, "--file", file, "--", test].map(quote).join(" ");
}

// Run once per file before mutant starts: record the unmutated source and its diagnostics. Synchronous (a child
// process) so `check` stays synchronous and runs inside `inCheckout`.
export function prepare(root, file) {
  const ledger = mkdtempSync(join(tmpdir(), "teeth-prefilter-"));
  const done = spawnSync(process.execPath, [fileURLToPath(import.meta.url), "--prepare", "--ledger", ledger, "--file", file],
    { cwd: root, encoding: "utf8" });
  if (done.status !== 0) {
    rmSync(ledger, { recursive: true, force: true });
    throw new Error(`typecheck prefilter could not check unmutated ${file}: ${(done.stderr || String(done.error)).slice(-400)}`);
  }
  return ledger;
}

async function prepareHere(ledger, file) {
  const source = readFileSync(file);
  const { ms, diagnostics } = await typecheck(".", file);
  // A global (fileless) error means tsrs did not check the source at all; refuse rather than pass everything.
  const global = diagnostics.find((d) => d.file === null);
  if (global) throw new Error(`tsrs reported TS${global.code}: ${global.text}`);
  writeFileSync(join(ledger, "baseline.json"), JSON.stringify({ file, sha: sha256(source), ms, diagnostics }));
}

export function readLedger(ledger) {
  const baseline = JSON.parse(readFileSync(join(ledger, "baseline.json"), "utf8"));
  const checks = readdirSync(ledger)
    .filter((name) => /^check-[a-f0-9]{64}\.json$/.test(name))
    .map((name) => JSON.parse(readFileSync(join(ledger, name), "utf8")));
  return { baseline, checks };
}

// The shim exits TYPE_INVALID_EXIT, which mutant reports as `error` (only exit 1 is a kill), so even without this
// step a skipped mutant is inconclusive, never a kill. Here those errors are relabelled `type-invalid` when a ledger
// entry proves tsrs found a new type error in exactly that mutated source. A type-invalid entry that matches no
// mutant, or matches one whose tests evidently ran (killed/survived), is an integrity failure.
export function reconcile(report, originalSource, { baseline, checks }) {
  const invalid = new Map(checks.filter((c) => c.status === "type-invalid").map((c) => [c.sha, c]));
  const matched = new Set();
  const mutants = report.mutants.map((m) => {
    const source = mutatedSource(originalSource, m);
    const entry = source === null ? undefined : invalid.get(sha256(source));
    if (!entry) return m;
    matched.add(entry.sha);
    if (m.status === "killed" || m.status === "survived") {
      throw new Error(`typecheck prefilter skipped ${m.operator} at line ${m.line} but mutant reports it ${m.status}`);
    }
    if (m.status !== "error") return m;
    const first = entry.diagnostics[0];
    return { ...m, status: "type-invalid", detail: first ? `TS${first.code}: ${first.text}` : "type error" };
  });
  const unmatched = [...invalid.keys()].filter((sha) => !matched.has(sha));
  if (unmatched.length) {
    throw new Error(`typecheck prefilter skipped ${unmatched.length} mutant(s) that the report does not identify; refusing to count them`);
  }
  const sorted = (field) => checks.filter((c) => typeof c[field] === "number").map((c) => c[field]).sort((a, b) => a - b);
  const quantile = (xs, q) => (xs.length ? +xs[Math.min(xs.length - 1, Math.floor(q * xs.length))].toFixed(1) : null);
  const ms = sorted("ms"), total = sorted("sinceStartMs");
  const pick = (q) => quantile(ms, q);
  const stats = {
    engine: `@tsrs/wasm@${TSRS_VERSION}`,
    baselineMs: +baseline.ms.toFixed(1),
    checked: checks.length,
    typeInvalid: checks.filter((c) => c.status === "type-invalid").length,
    errors: checks.filter((c) => c.status === "error").length,
    p50Ms: pick(0.5),
    p95Ms: pick(0.95),
    maxMs: ms.length ? +ms[ms.length - 1].toFixed(1) : null,
    // wall time from shim process start to the run/skip decision (node startup + wasm load + check)
    decisionP50Ms: quantile(total, 0.5),
    decisionMaxMs: total.length ? +total[total.length - 1].toFixed(1) : null,
  };
  return { ...report, mutants, prefilter: stats };
}

function parseShimArgs(argv) {
  if (argv[0] === "--prepare") argv = [...argv.slice(1), "--", ""];
  const sep = argv.indexOf("--");
  if (sep < 0) throw new Error("usage: prefilter.mjs --ledger DIR --file REL -- TEST...");
  const head = argv.slice(0, sep);
  const get = (flag) => {
    const i = head.indexOf(flag);
    if (i < 0 || !head[i + 1]) throw new Error(`missing ${flag}`);
    return head[i + 1];
  };
  if (argv.length !== sep + 2) throw new Error("the test command must be one argument after --");
  return { ledger: get("--ledger"), file: get("--file"), test: argv[sep + 1] };
}

function runTests(test) {
  const done = spawnSync("sh", ["-c", test], { stdio: "inherit" });
  if (done.error) {
    process.stderr.write(`teeth prefilter: ${done.error.message}\n`);
    process.exit(1);
  }
  if (done.signal) process.kill(process.pid, done.signal);
  process.exit(done.status ?? 1);
}

async function shim() {
  const argv = process.argv.slice(2);
  const { ledger, file, test } = parseShimArgs(argv);
  if (argv[0] === "--prepare") return prepareHere(ledger, file);
  let baseline;
  let sha;
  try {
    baseline = JSON.parse(readFileSync(join(ledger, "baseline.json"), "utf8"));
    sha = sha256(readFileSync(file));
  } catch (error) {
    process.stderr.write(`teeth prefilter: ${error.message}; running tests\n`);
    return runTests(test);
  }
  // mutant's baseline run sees the unmutated file: nothing to check.
  if (sha === baseline.sha) return runTests(test);
  const record = (entry) => writeFileSync(join(ledger, `check-${sha}.json`), JSON.stringify({ sha, file, ...entry }));
  let result;
  try {
    result = await typecheck(".", file);
  } catch (error) {
    record({ status: "error", error: String(error?.message ?? error) });
    return runTests(test);
  }
  const added = newDiagnostics(baseline.diagnostics, result.diagnostics);
  if (added.some((d) => d.file === null)) {
    record({ status: "error", error: `tsrs reported a global error: TS${added[0].code}` });
    return runTests(test);
  }
  if (!added.length) {
    record({ status: "valid", ms: result.ms, sinceStartMs: performance.now(), diagnostics: [] });
    return runTests(test);
  }
  record({ status: "type-invalid", ms: result.ms, sinceStartMs: performance.now(), diagnostics: added });
  process.stderr.write(`teeth prefilter: type-invalid mutant, tests skipped (TS${added[0].code}: ${added[0].text})\n`);
  process.exit(TYPE_INVALID_EXIT);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await shim();
