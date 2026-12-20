// Latency of the --typecheck-prefilter check, measured on a real mutant report.
// usage: TEETH_MUTANT=/path/to/mutant node scan/prefilter-bench.mjs [fixture-dir] [file] [test-cmd] [rounds]
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { mutatedSource, newDiagnostics, typecheck } from "../bin/prefilter.mjs";

const here = fileURLToPath(new URL("..", import.meta.url));
const [fixture = join(here, "fixtures/typed"), file = "src/guard.ts",
  test = "node --experimental-strip-types --test src/guard.test.ts", rounds = "5"] = process.argv.slice(2);
const OPS = "cond-boundary-gt,cond-boundary-lt,logical-and-to-or,logical-or-to-and,equality-strict-to-loose-neg,inequality-to-equality,return-true-to-false,return-false-to-true";
const mutant = process.env.TEETH_MUTANT || "mutant";
const report = JSON.parse(execFileSync(mutant, ["run", "--repo", resolve(fixture), "--file", file, "--operators", OPS,
  "--test", test, "--json", "--concurrency", "1"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }));
const original = readFileSync(join(fixture, file), "utf8");
const work = mkdtempSync(join(tmpdir(), "teeth-bench-"));
const q = (xs, p) => +xs.slice().sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(p * xs.length))].toFixed(1);
try {
  cpSync(fixture, work, { recursive: true });
  const baseline = await typecheck(work, file);
  const warm = [], rows = [];
  for (const m of report.mutants) {
    writeFileSync(join(work, file), mutatedSource(original, m));
    const times = [];
    let added = [];
    for (let i = 0; i < Number(rounds); i++) {
      const r = await typecheck(work, file);
      times.push(r.ms);
      added = newDiagnostics(baseline.diagnostics, r.diagnostics);
    }
    warm.push(...times);
    // one test-command run on the same mutant for comparison
    const t = performance.now();
    spawnSync("sh", ["-c", test], { cwd: work, stdio: "ignore" });
    const testMs = performance.now() - t;
    rows.push({ line: m.line, operator: m.operator, typeInvalid: added.length > 0, checkP50Ms: q(times, 0.5), testMs: +testMs.toFixed(1), code: added[0]?.code ?? null });
  }
  writeFileSync(join(work, file), original);
  // cold: a fresh node process per check, as the shim runs inside mutant
  const cold = [];
  for (let i = 0; i < Number(rounds); i++) {
    const t = performance.now();
    execFileSync(process.execPath, ["-e", `import(${JSON.stringify(join(here, "bin/prefilter.mjs"))}).then(m => m.typecheck(".", ${JSON.stringify(file)}))`], { cwd: work });
    cold.push(performance.now() - t);
  }
  console.table(rows);
  console.log(JSON.stringify({ engine: "@tsrs/wasm@7.1.0", node: process.version, mutants: rows.length,
    typeInvalid: rows.filter((r) => r.typeInvalid).length,
    warmCheckMs: { p50: q(warm, 0.5), p95: q(warm, 0.95), n: warm.length },
    coldProcessMs: { p50: q(cold, 0.5), max: q(cold, 1), n: cold.length },
    testCommandMs: { p50: q(rows.map((r) => r.testMs), 0.5) } }));
} finally {
  rmSync(work, { recursive: true, force: true });
}
