import { strict as assert } from 'node:assert';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { parseUnifiedDiff } from '../src/checklist/diff.js';
import { CHECKLIST_FILE, checklistSchema, globToRegExp, loadChecklist, matchRules, verifyChecklist } from '../src/checklist/rules.js';
import { checklist, checklistVerify, type ChecklistDeps } from '../src/commands/checklist.js';

const DIFF = [
  'diff --git a/db/migrations/20260101_add_table.js b/db/migrations/20260101_add_table.js',
  'new file mode 100644',
  'index 0000000..1111111',
  '--- /dev/null',
  '+++ b/db/migrations/20260101_add_table.js',
  '@@ -0,0 +1,3 @@',
  '+exports.up = (knex) => knex.raw(`',
  '+  CREATE TABLE widgets (id uuid, org_id uuid)',
  '+`);',
  'diff --git a/src/routes/widgets.ts b/src/routes/widgets.ts',
  'index 2222222..3333333 100644',
  '--- a/src/routes/widgets.ts',
  '+++ b/src/routes/widgets.ts',
  '@@ -10,3 +10,4 @@ router.get(',
  ' const a = 1;',
  '-const rows = await db("widgets");',
  '+const rows = await db("widgets").where({ org_id: orgId });',
  '+logger.info("loaded", { count: rows.length });',
  ' return rows;',
  'diff --git a/docs/old name.md b/docs/new name.md',
  'similarity index 90%',
  'rename from docs/old name.md',
  'rename to docs/new name.md',
  'diff --git a/src/legacy.ts b/src/legacy.ts',
  'deleted file mode 100644',
  'index 4444444..0000000',
  '--- a/src/legacy.ts',
  '+++ /dev/null',
  '@@ -1,2 +0,0 @@',
  '-export const x = 1;',
  '-export const y = 2;',
  '',
].join('\n');

const CHECKLIST = checklistSchema.parse({
  base: 'origin/development',
  rules: [
    { id: 'migrations', title: 'Migrations are expand-only', ref: 'docs/rules.md #1', when: [{ paths: ['db/migrations/**'] }] },
    { id: 'tenant-queries', title: 'Every tenant query filters by org', ref: 'docs/rules.md #2', when: [{ paths: ['src/routes/**'], addedLine: 'db\\(' }] },
    { id: 'new-tables', title: 'New tables need row-level security', ref: 'docs/rules.md #3', when: [{ addedLine: 'CREATE TABLE', paths: ['db/migrations/**'], status: ['added'] }] },
    { id: 'docs', title: 'Docs index stays current', ref: 'docs/rules.md #4', when: [{ paths: ['docs/**/*.md', 'README.md'] }] },
    { id: 'removed-code', title: 'Removed modules leave no callers', ref: 'docs/rules.md #5', when: [{ paths: ['src/**'], status: ['deleted'] }] },
    { id: 'marketing', title: 'Marketing copy rules', ref: 'docs/rules.md #6', when: [{ paths: ['web/src/{pages,content}/**'] }] },
  ],
  examples: [
    { name: 'a migration', changes: ['db/migrations/x.js'], expect: ['migrations'], expectNot: ['tenant-queries'] },
    { name: 'a route that queries', changes: ['src/routes/a.ts: const r = await db("t")'], expect: ['tenant-queries'] },
    { name: 'copy', changes: ['web/src/content/site.ts'], expect: ['marketing'] },
  ],
});

describe('parseUnifiedDiff', () => {
  const files = parseUnifiedDiff(DIFF);

  it('reads each file with its change kind', () => {
    assert.deepEqual(files.map((f) => [f.path, f.status]), [
      ['db/migrations/20260101_add_table.js', 'added'],
      ['src/routes/widgets.ts', 'modified'],
      ['docs/new name.md', 'renamed'],
      ['src/legacy.ts', 'deleted'],
    ]);
    assert.equal(files[2]!.oldPath, 'docs/old name.md');
  });

  it('numbers added lines in the new file', () => {
    assert.deepEqual(files[1]!.addedLines, [
      { line: 11, text: 'const rows = await db("widgets").where({ org_id: orgId });' },
      { line: 12, text: 'logger.info("loaded", { count: rows.length });' },
    ]);
    assert.equal(files[0]!.addedLines.length, 3);
    assert.equal(files[3]!.addedLines.length, 0);
  });

  it('handles an empty diff and CRLF line endings', () => {
    assert.deepEqual(parseUnifiedDiff(''), []);
    assert.equal(parseUnifiedDiff(DIFF.replace(/\n/g, '\r\n'))[1]!.addedLines[0]!.text, 'const rows = await db("widgets").where({ org_id: orgId });');
  });
});

describe('globToRegExp', () => {
  it('matches across and within directories as globs do', () => {
    assert.ok(globToRegExp('db/migrations/**').test('db/migrations/a/b.js'));
    assert.ok(globToRegExp('src/**/*.ts').test('src/a.ts'));
    assert.ok(globToRegExp('src/**/*.ts').test('src/x/y/a.ts'));
    assert.ok(!globToRegExp('src/*.ts').test('src/x/a.ts'));
    assert.ok(globToRegExp('web/src/{pages,content}/**').test('web/src/content/a.ts'));
    assert.ok(!globToRegExp('web/src/{pages,content}/**').test('web/src/hooks/a.ts'));
    assert.ok(!globToRegExp('a.ts').test('aXts'), 'a dot is literal');
  });
});

describe('matchRules', () => {
  const matches = matchRules(CHECKLIST, parseUnifiedDiff(DIFF));
  const ids = matches.map((m) => m.id);

  it('fires the rules the change touches, in checklist order, and no others', () => {
    assert.deepEqual(ids, ['migrations', 'tenant-queries', 'new-tables', 'docs', 'removed-code']);
  });

  it('says why each rule fired', () => {
    const tenant = matches.find((m) => m.id === 'tenant-queries')!;
    assert.deepEqual(tenant.reasons, ['src/routes/widgets.ts:11 adds a line matching /db\\(/']);
    assert.deepEqual(matches.find((m) => m.id === 'migrations')!.reasons, ['db/migrations/20260101_add_table.js (added)']);
  });

  it('matches a rename by its old path too', () => {
    const cl = checklistSchema.parse({ rules: [{ id: 'old', title: 't', ref: 'r', when: [{ paths: ['docs/old name.md'] }] }] });
    assert.deepEqual(matchRules(cl, parseUnifiedDiff(DIFF)).map((m) => m.id), ['old']);
  });

  it('matches an added line ignoring case only when the condition says so', () => {
    const files = parseUnifiedDiff(DIFF);
    const exact = checklistSchema.parse({ rules: [{ id: 'a', title: 't', ref: 'r', when: [{ addedLine: 'create table' }] }] });
    const loose = checklistSchema.parse({ rules: [{ id: 'a', title: 't', ref: 'r', when: [{ addedLine: 'create table', ignoreCase: true }] }] });
    assert.equal(matchRules(exact, files).length, 0);
    assert.equal(matchRules(loose, files).length, 1);
  });

  it('caps the reasons it lists', () => {
    const many = Array.from({ length: 6 }, (_, i) => ({ path: `docs/${i}.md`, status: 'modified' as const, addedLines: [] }));
    const docs = matchRules(CHECKLIST, many).find((m) => m.id === 'docs')!;
    assert.equal(docs.reasons.length, 4);
    assert.equal(docs.reasons.at(-1), 'and 3 more');
  });
});

describe('checklist examples (verify)', () => {
  it('passes when every example fires what it expects', () => {
    assert.ok(verifyChecklist(CHECKLIST).every((r) => r.ok));
  });

  it('accepts an example that only lists what must not fire, and refuses one that lists nothing', () => {
    const quiet = checklistSchema.parse({ ...CHECKLIST, examples: [{ name: 'docs only', changes: ['notes/x.txt'], expectNot: ['migrations'] }] });
    assert.ok(verifyChecklist(quiet)[0]!.ok);
    assert.throws(() => checklistSchema.parse({ ...CHECKLIST, examples: [{ name: 'empty', changes: ['x'] }] }));
  });

  it('reports a rule that did not fire, one that should not have, and an unknown id', () => {
    const bad = checklistSchema.parse({
      ...CHECKLIST,
      examples: [{ name: 'wrong', changes: ['db/migrations/x.js'], expect: ['docs', 'nope'], expectNot: ['migrations'] }],
    });
    const [r] = verifyChecklist(bad);
    assert.equal(r!.ok, false);
    assert.deepEqual(r!.missing, ['docs', 'nope (no such rule)']);
    assert.deepEqual(r!.unexpected, ['migrations']);
  });
});

async function repoWith(content: unknown): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'fsa-repo-'));
  await mkdir(join(dir, 'agents'));
  await writeFile(join(dir, CHECKLIST_FILE), typeof content === 'string' ? content : JSON.stringify(content));
  return dir;
}

describe('loading a checklist', () => {
  it('rejects a duplicate id, a bad pattern, and a condition with neither paths nor addedLine', async () => {
    const rule = { id: 'a', title: 't', ref: 'r', when: [{ paths: ['x'] }] };
    await assert.rejects(loadChecklist(await repoWith({ rules: [rule, rule] })), /used twice/);
    await assert.rejects(loadChecklist(await repoWith({ rules: [{ ...rule, when: [{ addedLine: '(' }] }] })), SyntaxError);
    await assert.rejects(loadChecklist(await repoWith({ rules: [{ ...rule, when: [{ status: ['added'] }] }] })), /needs "paths" or "addedLine"/);
  });
});

describe('fsa checklist', () => {
  const lines: string[] = [];
  const print = (l: string) => lines.push(l);

  it('reads the diff from git against the checklist base, and lists the rules', async () => {
    const repo = await repoWith(CHECKLIST);
    let asked = '';
    const deps: ChecklistDeps = { gitDiff: async (_r, base) => ((asked = base), DIFF), readText: async () => '' };
    lines.length = 0;
    assert.equal(await checklist({ repo }, deps, print), 0);
    assert.equal(asked, 'origin/development');
    assert.match(lines[0]!, /4 file\(s\) changed; 5 checklist rule\(s\) apply/);
    assert.ok(lines.some((l) => l.startsWith('- tenant-queries:')));
  });

  it('takes a diff file instead, and prints JSON on request', async () => {
    const repo = await repoWith(CHECKLIST);
    const deps: ChecklistDeps = { gitDiff: async () => { throw new Error('no git'); }, readText: async () => DIFF };
    lines.length = 0;
    await checklist({ repo, diffFile: 'pr.diff', json: true }, deps, print);
    const out = JSON.parse(lines.join('\n')) as { files: number; matches: Array<{ id: string }> };
    assert.equal(out.files, 4);
    assert.equal(out.matches.length, 5);
  });

  it('verify exits 0 when the examples pass and 1 when one fails', async () => {
    lines.length = 0;
    assert.equal(await checklistVerify(await repoWith(CHECKLIST), print), 0);
    assert.match(lines.at(-1)!, /All 3 examples pass/);
    const failing = { ...CHECKLIST, examples: [{ name: 'x', changes: ['README.md'], expect: ['migrations'] }] };
    assert.equal(await checklistVerify(await repoWith(failing), print), 1);
  });
});

describe('pre-review fixes (FS-523)', () => {
  it('reads quoted paths, and does not credit their lines to the previous file', () => {
    const diff = [
      'diff --git a/src/one.ts b/src/one.ts',
      '--- a/src/one.ts',
      '+++ b/src/one.ts',
      '@@ -1 +1,2 @@',
      ' a',
      '+b',
      'diff --git "a/db/migrations/caf\\303\\251.js" "b/db/migrations/caf\\303\\251.js"',
      'new file mode 100644',
      '--- /dev/null',
      '+++ "b/db/migrations/caf\\303\\251.js"',
      '@@ -0,0 +1 @@',
      '+CREATE TABLE x',
      '\\ No newline at end of file',
    ].join('\n');
    const files = parseUnifiedDiff(diff);
    assert.deepEqual(files.map((f) => [f.path, f.status, f.addedLines.length]), [
      ['src/one.ts', 'modified', 1],
      ['db/migrations/café.js', 'added', 1],
    ]);
    assert.deepEqual(matchRules(CHECKLIST, files).map((m) => m.id), ['migrations', 'new-tables']);
  });

  it('reads a path containing " b/" from the ---/+++ lines', () => {
    const diff = ['diff --git a/x b/dir/y.md b/x b/dir/y.md', '--- a/x b/dir/y.md', '+++ b/x b/dir/y.md', '@@ -1 +1 @@', '-old', '+new'].join('\n');
    const [f] = parseUnifiedDiff(diff);
    assert.equal(f!.path, 'x b/dir/y.md');
    assert.equal(f!.status, 'modified');
    assert.equal(f!.oldPath, undefined);
  });

  it('refuses a base that could be read as a git option or a range, from the CLI or the checklist file', async () => {
    const { assertSafeRef } = await import('../src/commands/checklist.js');
    assert.throws(() => assertSafeRef('--output=/tmp/x'), /Not a usable base ref/);
    assert.throws(() => assertSafeRef('main..evil'), /Not a usable base ref/);
    assertSafeRef('origin/development');
    assertSafeRef('5d08254^1');
    assert.throws(() => checklistSchema.parse({ ...CHECKLIST, base: '--output=x' }));
  });

  it('treats each brace choice as a glob', () => {
    assert.ok(globToRegExp('src/{a*,b}.ts').test('src/abc.ts'));
    assert.ok(!globToRegExp('src/{a*,b}.ts').test('src/c.ts'));
  });

  it('lets an example say a file was added or deleted, so kind-limited rules can be verified', () => {
    const ok = checklistSchema.parse({
      ...CHECKLIST,
      examples: [
        { name: 'deleted module', changes: ['[deleted] src/legacy.ts'], expect: ['removed-code'] },
        { name: 'modified module', changes: ['src/legacy.ts'], expectNot: ['removed-code'] },
      ],
    });
    assert.ok(verifyChecklist(ok).every((r) => r.ok));
  });

  it('end to end with real git: an accented filename and the user\'s noprefix setting', async () => {
    const { execFileSync } = await import('node:child_process');
    const { realChecklistDeps } = await import('../src/commands/checklist.js');
    const dir = await mkdtemp(join(tmpdir(), 'fsa-git-'));
    const git = (...a: string[]) => execFileSync('git', ['-C', dir, '-c', 'user.email=t@example.com', '-c', 'user.name=t', ...a]);
    git('init', '-q', '-b', 'main');
    git('config', 'diff.noprefix', 'true');
    git('commit', '-q', '--allow-empty', '-m', 'base');
    await mkdir(join(dir, 'db/migrations'), { recursive: true });
    await writeFile(join(dir, 'db/migrations/café.js'), 'CREATE TABLE x\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'change');
    const files = parseUnifiedDiff(await realChecklistDeps.gitDiff(dir, 'HEAD~1'));
    assert.deepEqual(files.map((f) => [f.path, f.status]), [['db/migrations/café.js', 'added']]);
  });
});
