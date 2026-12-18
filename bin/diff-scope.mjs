import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function git(repo, ...args) {
  return execFileSync('git', ['--literal-pathspecs', '-C', repo, ...args], {
    encoding: 'utf8', maxBuffer: 32 * 1024 * 1024,
  });
}

export function addedLines(patch) {
  const lines = new Set();
  for (const header of patch.split('\n')) {
    if (!header.startsWith('@@ ')) continue;
    const m = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(header);
    if (!m) throw new Error('Malformed diff hunk');
    const start = Number(m[1]), count = Number(m[2] ?? 1);
    if (!Number.isSafeInteger(start + count) || (count && !start) || count > 10000 || lines.size + count > 10000) {
      throw new Error('Invalid or oversized diff');
    }
    for (let i = 0; i < count; i++) lines.add(start + i);
  }
  return [...lines];
}

export function scope(repo, base, mutable) {
  if (!/^[a-f0-9]{40}$/i.test(base)) throw new Error('--base requires a full commit SHA');
  const head = git(repo, 'rev-parse', 'HEAD').trim();
  const fork = git(repo, 'merge-base', base, head).trim();
  const diff = ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--no-color', '--diff-filter=AMT'];
  const paths = git(repo, ...diff, '--name-only', '-z', fork, head, '--');
  const files = [];
  for (const file of paths.split('\0').filter(mutable)) {
    if (/[\x00-\x1f\x7f*?\[\]�]/u.test(file)) throw new Error('Unsupported source path');
    if (!/^100(644|755) blob /.test(git(repo, 'ls-tree', head, '--', file))) continue;
    const patch = git(repo, ...diff, '--unified=0', '--inter-hunk-context=0', fork, head, '--', file);
    if (/^Binary files /m.test(patch)) throw new Error('Cannot scope binary source');
    const lines = addedLines(patch);
    if (lines.length) files.push({ file, lines });
  }
  return { base, fork, head, files };
}

// Isolate tracked files, not processes. Only run trusted test commands in a disposable job.
export function inCheckout(repo, head, run) {
  const dir = mkdtempSync(join(tmpdir(), 'teeth-'));
  try {
    git(dir, 'clone', '--quiet', '--no-local', '--no-checkout', '--', repo, '.');
    git(dir, 'checkout', '--quiet', '--detach', head);
    return run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
