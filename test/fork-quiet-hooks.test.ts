import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BRAND_ENV } from '../src/brand.js';
import { GRAFT_PROMPT_HOOK, GRAFT_SESSION_START_ALL } from '../src/claude/hooks.js';
import { writeNote } from '../src/notes/notes.js';
import { tmpRepo } from './helpers.js';

function runHook(event: 'prompt' | 'session-start', input: object, dir: string, extra: NodeJS.ProcessEnv = {}): string {
  const home = mkdtempSync(join(tmpdir(), 'quiet-hooks-home-'));
  const output = join(home, 'stdout.json');
  const env = { ...process.env, ...extra, HOME: home, USERPROFILE: home, TRAIL_HOME: join(home, '.trail'), CLAUDE_PROJECT_DIR: dir };
  for (const key of [GRAFT_PROMPT_HOOK, GRAFT_SESSION_START_ALL]) if (extra[key] === undefined) delete env[key];
  const result = spawnSync(
    process.execPath,
    ['--import', 'tsx', '-e', "import { writeFileSync } from 'node:fs'; import { main } from './src/claude/hooks.ts'; let out = ''; const write = process.stdout.write.bind(process.stdout); process.stdout.write = (chunk, ...rest) => typeof chunk === 'string' ? ((out += chunk), true) : write(chunk, ...rest); try { await main(process.argv[1]); } finally { writeFileSync(process.env.GRAFT_TEST_OUTPUT, out); }", event],
    { cwd: process.cwd(), encoding: 'utf8', env: { ...env, GRAFT_TEST_STDIN: JSON.stringify(input), GRAFT_TEST_OUTPUT: output } },
  );
  assert.equal(result.status, 0, result.stderr);
  return readFileSync(output, 'utf8');
}

// Same repo, note and brand as the enabled test below, so only the opt-in keeps it silent.
test('prompt is silent and writes no session by default', () => {
  const dir = tmpRepo('quiet-prompt-off');
  spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  writeNote(dir, { title: 'DNS changes go through the infra repo', body: '## Decided\nNever edit records by hand.\n', author: 'Priya', date: '2026-10-07', touches: [] });
  assert.equal(runHook('prompt', { session_id: 'off', prompt: 'dns' }, dir, { [BRAND_ENV]: 'trail' }), '');
  assert.equal(existsSync(join(dir, 'graft', '.cache', 'session', 'off.json')), false);
});

test('prompt emits its existing learning context when enabled', () => {
  const dir = tmpRepo('quiet-prompt-on');
  spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  writeNote(dir, { title: 'DNS changes go through the infra repo', body: '## Decided\nNever edit records by hand.\n', author: 'Priya', date: '2026-10-07', touches: [] });
  const out = runHook('prompt', { session_id: 'on', prompt: 'dns' }, dir, { [BRAND_ENV]: 'trail', [GRAFT_PROMPT_HOOK]: '1' });
  assert.ok(out, 'enabled prompt emitted output');
  assert.match(JSON.parse(out).hookSpecificOutput.additionalContext, /DNS changes go through the infra repo/);
});

// Guidance is on disk, as in the startup test below, so only the fresh-start rule keeps these silent.
test('non-startup session starts emit no context', () => {
  const dir = mkdtempSync(join(tmpdir(), 'quiet-session-off-'));
  mkdirSync(join(dir, 'graft'), { recursive: true });
  writeFileSync(join(dir, 'graft', 'INDEX.md'), '# Fresh-start guidance\n');
  for (const source of ['compact', 'resume', 'clear'] as const)
    assert.equal(runHook('session-start', { session_id: 'quiet-hooks', source }, dir), '', source);
});

test('startup and source-less session starts retain their guidance', () => {
  const dir = mkdtempSync(join(tmpdir(), 'quiet-session-on-'));
  mkdirSync(join(dir, 'graft'), { recursive: true });
  writeFileSync(join(dir, 'graft', 'INDEX.md'), '# Fresh-start guidance\n');
  for (const source of ['startup', undefined] as const) {
    const out = runHook('session-start', { session_id: 'quiet-hooks', ...(source === undefined ? {} : { source }) }, dir);
    assert.ok(out, `${source ?? 'missing source'} emitted output`);
    assert.match(JSON.parse(out).hookSpecificOutput.additionalContext, /Fresh-start guidance/);
  }
});

test('GRAFT_SESSION_START_ALL restores compact guidance', () => {
  const dir = mkdtempSync(join(tmpdir(), 'quiet-session-all-'));
  mkdirSync(join(dir, 'graft'), { recursive: true });
  writeFileSync(join(dir, 'graft', 'INDEX.md'), '# Compact guidance\n');
  const out = runHook('session-start', { session_id: 'quiet-hooks', source: 'compact' }, dir, { [GRAFT_SESSION_START_ALL]: '1' });
  assert.ok(out, 'enabled compact session start emitted output');
  assert.match(JSON.parse(out).hookSpecificOutput.additionalContext, /Compact guidance/);
});
