import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  TYPE_INVALID_EXIT, mutatedSource, newDiagnostics, prepare, projectStrict, readLedger, reconcile, sha256, typecheck, wrapTest,
} from "../bin/prefilter.mjs";
import { parseArgs, score, verdict } from "../bin/teeth.mjs";

const FIXTURE = fileURLToPath(new URL("../fixtures/typed", import.meta.url));
const FILE = "src/guard.ts";
const ORIGINAL = readFileSync(join(FIXTURE, FILE), "utf8");
const span = (text, needle, replacement, nth = 0) => {
  let at = -1;
  for (let i = 0; i <= nth; i++) at = text.indexOf(needle, at + 1);
  const start = Buffer.byteLength(text.slice(0, at));
  return { span_start: start, span_end: start + Buffer.byteLength(needle), original: needle, replacement };
};

function copy() {
  const dir = mkdtempSync(join(tmpdir(), "teeth-prefilter-test-"));
  cpSync(FIXTURE, dir, { recursive: true });
  return dir;
}

test("parseArgs: --typecheck-prefilter is opt-in", () => {
  assert.equal(parseArgs(["check", "/r"]).typecheckPrefilter, false);
  assert.equal(parseArgs(["check", "/r", "--typecheck-prefilter"]).typecheckPrefilter, true);
});

test("newDiagnostics compares a multiset of (file, code, message) and ignores positions", () => {
  const a = { file: "a.ts", code: 2322, text: "x" };
  const b = { file: "a.ts", code: 2367, text: "y" };
  assert.deepEqual(newDiagnostics([a], [a]), []);
  assert.deepEqual(newDiagnostics([a], [a, b]), [b]);
  assert.deepEqual(newDiagnostics([a], [a, a]), [a]);
  assert.deepEqual(newDiagnostics([a, b], []), []);
});

test("mutatedSource applies UTF-8 byte spans and refuses mismatches", () => {
  const src = "const é = 1;\nif (a > b) return true;\n";
  assert.equal(mutatedSource(src, span(src, ">", ">=")), "const é = 1;\nif (a >= b) return true;\n");
  assert.equal(mutatedSource(src, { ...span(src, ">", ">="), original: "<" }), null);
  assert.equal(mutatedSource(src, { line: 2, operator: "x", status: "killed" }), null);
  assert.equal(mutatedSource(src, { span_start: 5, span_end: 999, replacement: "" }), null);
});

test("projectStrict reads tsconfig with comments and trailing commas", () => {
  assert.equal(projectStrict(FIXTURE), true);
  assert.equal(projectStrict(fileURLToPath(new URL("../fixtures/toothed", import.meta.url))), false);
});

test("tsrs flags type-invalid mutants and passes valid ones", async () => {
  const dir = copy();
  try {
    const base = await typecheck(dir, FILE);
    assert.deepEqual(base.diagnostics, []);
    const cases = [
      [span(ORIGINAL, "return true", "return false"), 2322],
      [span(ORIGINAL, "===", "!=="), 2367],
      [span(ORIGINAL, "&&", "||"), 18048],
      [span(ORIGINAL, "<", "<="), null],
      [span(ORIGINAL, ">", ">="), null],
    ];
    for (const [edit, code] of cases) {
      writeFileSync(join(dir, FILE), mutatedSource(ORIGINAL, edit));
      const added = newDiagnostics(base.diagnostics, (await typecheck(dir, FILE)).diagnostics);
      assert.deepEqual(added.map((d) => d.code), code ? [code] : [], `${edit.original} -> ${edit.replacement}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function shim(dir, ledger, testCommand) {
  const wrapped = wrapTest(testCommand, ledger, FILE);
  return spawnSync("sh", ["-c", wrapped], { cwd: dir, encoding: "utf8" });
}

test("shim: type-invalid mutant skips the test with a non-kill exit and a ledger entry", () => {
  const dir = copy();
  const ledger = prepare(dir, FILE);
  try {
    const edit = span(ORIGINAL, "return true", "return false");
    const source = mutatedSource(ORIGINAL, edit);
    writeFileSync(join(dir, FILE), source);
    const done = shim(dir, ledger, "touch ran-tests; exit 0");
    assert.equal(done.status, TYPE_INVALID_EXIT);
    assert.notEqual(done.status, 1, "exit 1 would be a kill in mutant");
    assert.equal(existsSync(join(dir, "ran-tests")), false);
    const { checks } = readLedger(ledger);
    assert.equal(checks.length, 1);
    assert.equal(checks[0].sha, sha256(source));
    assert.equal(checks[0].status, "type-invalid");
    assert.equal(checks[0].diagnostics[0].code, 2322);
    assert.ok(checks[0].ms > 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(ledger, { recursive: true, force: true });
  }
});

test("shim: valid mutants and the unmutated baseline run the real test command, quoting intact", () => {
  const dir = copy();
  const ledger = prepare(dir, FILE);
  try {
    let done = shim(dir, ledger, "printf '%s' 'a b' > out; exit 1");
    assert.equal(done.status, 1);
    assert.equal(readFileSync(join(dir, "out"), "utf8"), "a b");
    assert.equal(readLedger(ledger).checks.length, 0, "baseline source is not re-checked");
    writeFileSync(join(dir, FILE), mutatedSource(ORIGINAL, span(ORIGINAL, "<", "<=")));
    done = shim(dir, ledger, "exit 0");
    assert.equal(done.status, 0);
    assert.deepEqual(readLedger(ledger).checks.map((c) => c.status), ["valid"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(ledger, { recursive: true, force: true });
  }
});

test("shim fails open: a missing ledger runs the tests", () => {
  const dir = copy();
  try {
    const done = shim(dir, join(dir, "no-such-ledger"), "exit 0");
    assert.equal(done.status, 0);
    assert.match(done.stderr, /running tests/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("prepare refuses when tsrs cannot check the unmutated file", () => {
  const dir = copy();
  try {
    assert.throws(() => prepare(dir, "src/missing.ts"), /could not check/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const invalidEdit = span(ORIGINAL, "return true", "return false");
const ledgerWith = (checks) => ({ baseline: { ms: 1 }, checks });
const entry = (edit, status = "type-invalid") =>
  ({ sha: sha256(mutatedSource(ORIGINAL, edit)), status, ms: 50, sinceStartMs: 120, diagnostics: [{ file: FILE, code: 2322, text: "t" }] });

test("reconcile relabels only the prefilter's own error exits as type-invalid", () => {
  const validEdit = span(ORIGINAL, "<", "<=");
  const report = { file: FILE, mutants: [
    { line: 13, operator: "return-true-to-false", status: "error", ...invalidEdit },
    { line: 17, operator: "cond-boundary-lt", status: "survived", ...validEdit },
  ] };
  const out = reconcile(report, ORIGINAL, ledgerWith([entry(invalidEdit), entry(validEdit, "valid")]));
  assert.deepEqual(out.mutants.map((m) => m.status), ["type-invalid", "survived"]);
  assert.match(out.mutants[0].detail, /TS2322/);
  assert.equal(out.prefilter.checked, 2);
  assert.equal(out.prefilter.typeInvalid, 1);
  assert.equal(out.prefilter.p50Ms, 50);
});

test("reconcile leaves timeouts inconclusive and never invents kills", () => {
  const report = { file: FILE, mutants: [{ line: 13, operator: "x", status: "timeout", ...invalidEdit }] };
  const out = reconcile(report, ORIGINAL, ledgerWith([entry(invalidEdit)]));
  assert.equal(out.mutants[0].status, "timeout");
  const s = score([out]);
  assert.equal(s.killed, 0);
  assert.equal(verdict(s, 0).label, "INCONCLUSIVE");
});

test("reconcile refuses unmatched or contradictory ledger entries", () => {
  const other = span(ORIGINAL, "===", "!==");
  assert.throws(() => reconcile({ file: FILE, mutants: [{ line: 8, operator: "x", status: "error", ...other }] },
    ORIGINAL, ledgerWith([entry(invalidEdit)])), /does not identify/);
  assert.throws(() => reconcile({ file: FILE, mutants: [{ line: 13, operator: "x", status: "error", line: 13 }] },
    ORIGINAL, ledgerWith([entry(invalidEdit)])), /does not identify/);
  for (const status of ["killed", "survived"]) {
    assert.throws(() => reconcile({ file: FILE, mutants: [{ line: 13, operator: "x", status, ...invalidEdit }] },
      ORIGINAL, ledgerWith([entry(invalidEdit)])), new RegExp(status));
  }
});

test("score: type-invalid is neither a kill, a survivor, nor inconclusive", () => {
  const r = score([{ file: "a.ts", mutants: [{ status: "killed" }, { status: "survived" }, { status: "type-invalid" }] }]);
  assert.equal(r.killed, 1);
  assert.equal(r.evaluated, 2);
  assert.equal(r.typeInvalid.length, 1);
  assert.equal(r.inconclusive.length, 0);
  assert.equal(verdict(r, 0.5).label, "TEETH");
  const all = score([{ file: "a.ts", mutants: [{ status: "type-invalid" }] }]);
  assert.equal(all.bite, null);
  assert.equal(verdict(all, 0.5).label, "NO-SITES");
  assert.match(verdict(all, 0.5).reason, /type-invalid/);
  // mutant's own --skip-invalid status stays inconclusive
  assert.equal(verdict(score([{ file: "a.ts", mutants: [{ status: "invalid" }] }]), 0).label, "INCONCLUSIVE");
});

const MUTANT = process.env.TEETH_MUTANT;
test("end to end with a native mutant binary", { skip: !MUTANT && "set TEETH_MUTANT to a native mutant binary" }, () => {
  const teeth = fileURLToPath(new URL("../bin/teeth.mjs", import.meta.url));
  // a nested `node --test` must not report to this runner
  const { NODE_TEST_CONTEXT, ...env } = process.env;
  const run = (...extra) => spawnSync(process.execPath, [teeth, "check", FIXTURE, "--files", FILE, "--json",
    "--test", "node --experimental-strip-types --test src/guard.test.ts", ...extra], { encoding: "utf8", env });
  const off = JSON.parse(run().stdout);
  const on = JSON.parse(run("--typecheck-prefilter").stdout);
  assert.deepEqual([off.killed, off.survived, off.typeInvalid, off.inconclusive.length], [6, 1, 0, 0]);
  assert.deepEqual([on.killed, on.survived, on.typeInvalid, on.inconclusive.length], [2, 1, 4, 0]);
  assert.equal(on.prefilter[0].checked, 7);
  assert.equal(on.prefilter[0].errors, 0);
  assert.equal(on.verdict.label, "TEETH");
});
