import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import {
  assessWindows,
  changesSince,
  checkForUpdate,
  doctor,
  expectedCommand,
  fit,
  formatDuration,
  forwardToOrca,
  formatTokens,
  isNewer,
  orcaDue,
  orcaEndpoint,
  orcaPane,
  parseCommand,
  parseGitStatus,
  parseVersion,
  profileDir,
  render,
  selfUpdate,
  truncate,
  updateAvailable,
  updateSkill,
  visibleWidth,
} from '../statusline.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const script = path.join(here, '..', 'statusline.mjs');
const fixture = () => JSON.parse(fs.readFileSync(path.join(here, 'fixtures', 'input.json'), 'utf8'));

const slash = p => p.replace(/\\/g, '/');
const plain = s => s.replace(/\x1b\[[0-9;]*m/g, '');
const RED = '\x1b[31m';
const YELLOW = '\x1b[33m';

const withoutOrca = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('ORCA_')));

const HOUR = 3600e3;
const DAY = 24 * HOUR;
// half-way through the fixture's 5-hour window
const NOW = 1790000000 * 1000 - 2.5 * HOUR;

const cleanRepo = { branch: 'main', ahead: 0, behind: 0, gone: false, changes: 0, conflicts: 0, op: '' };
const renderWith = (data, env = {}) =>
  render(data, { now: NOW, columns: 0, git: () => cleanRepo, account: () => 'dev@example.com', advisor: () => '', update: () => null, ...env });

describe('formatTokens', () => {
  it('uses k and M with sensible rounding', () => {
    assert.equal(formatTokens(950), '950');
    assert.equal(formatTokens(62400), '62k');
    assert.equal(formatTokens(1000000), '1M');
    assert.equal(formatTokens(1250000), '1.3M');
  });
});

describe('formatDuration', () => {
  it('switches unit at one hour and one day', () => {
    assert.equal(formatDuration(42 * 60e3), '42m');
    assert.equal(formatDuration(HOUR), '1h00m');
    assert.equal(formatDuration(2 * HOUR + 5 * 60e3), '2h05m');
    assert.equal(formatDuration(3 * DAY + 12 * HOUR), '3d12h');
  });

  it('never goes negative', () => {
    assert.equal(formatDuration(-5000), '0m');
  });
});

describe('visibleWidth', () => {
  it('ignores ANSI sequences', () => {
    assert.equal(visibleWidth('\x1b[31mabc\x1b[0m'), 3);
  });

  it('counts emoji as two columns, including those made so by a variation selector', () => {
    assert.equal(visibleWidth('🟢a'), 3);
    assert.equal(visibleWidth(`⚠${String.fromCodePoint(0xfe0f)}x`), 3);
  });

  it('counts text-style arrows as one column', () => {
    assert.equal(visibleWidth('↗↺→'), 3);
  });
});

describe('parseGitStatus', () => {
  it('reads branch, upstream distance and changes', () => {
    const g = parseGitStatus('## main...origin/main [ahead 2, behind 1]\n M a.txt\n?? b.txt\n');
    assert.deepEqual(g, { branch: 'main', ahead: 2, behind: 1, gone: false, changes: 2, conflicts: 0 });
  });

  it('counts conflicts separately', () => {
    const g = parseGitStatus('## feature\nUU a.txt\nAA b.txt\n M c.txt\n');
    assert.equal(g.conflicts, 2);
    assert.equal(g.changes, 3);
  });

  it('handles a fresh repository, a detached HEAD and a deleted upstream', () => {
    assert.equal(parseGitStatus('## No commits yet on main\n').branch, 'main');
    assert.equal(parseGitStatus('## HEAD (no branch)\n').branch, 'detached');
    assert.equal(parseGitStatus('## topic...origin/topic [gone]\n').gone, true);
  });

  it('returns null for anything that is not porcelain output', () => {
    assert.equal(parseGitStatus(''), null);
    assert.equal(parseGitStatus('fatal: not a git repository'), null);
  });
});

describe('assessWindows', () => {
  const at = (used, remainingMs) => ({ used_percentage: used, resets_at: (NOW + remainingMs) / 1000 });

  it('projects usage at reset from the pace so far', () => {
    const [w] = assessWindows({ five_hour: at(20, 2.5 * HOUR) }, NOW);
    assert.equal(Math.round(w.projection), 40);
    assert.equal(w.light, 'green');
  });

  it('turns yellow when the projection lands between 70% and 100%', () => {
    const [w] = assessWindows({ five_hour: at(60, 1.25 * HOUR) }, NOW);
    assert.equal(Math.round(w.projection), 80);
    assert.equal(w.light, 'yellow');
  });

  it('turns red when the budget would run out before the reset', () => {
    // 50% used after two of seven days
    const [w] = assessWindows({ seven_day: at(50, 5 * DAY) }, NOW);
    assert.equal(Math.round(w.projection), 175);
    assert.equal(w.light, 'red');
  });

  it('does not project in the first 10% of a window, and judges usage more cautiously', () => {
    const [w] = assessWindows({ five_hour: at(85, 4.8 * HOUR) }, NOW);
    assert.equal(w.projection, null);
    assert.equal(w.light, 'red'); // 85% of a window that has barely started
  });

  it('treats an expired window as empty', () => {
    const [w] = assessWindows({ five_hour: at(97, -10 * 60e3) }, NOW);
    assert.equal(w.used, 0);
    assert.equal(w.resetsInMs, null);
    assert.equal(w.light, 'green');
  });

  it('accepts resets_at in milliseconds and as an ISO string', () => {
    const end = NOW + 2.5 * HOUR;
    const ms = assessWindows({ five_hour: { used_percentage: 20, resets_at: end } }, NOW)[0];
    const iso = assessWindows({ five_hour: { used_percentage: 20, resets_at: new Date(end).toISOString() } }, NOW)[0];
    assert.equal(Math.round(ms.projection), 40);
    assert.equal(Math.round(iso.projection), 40);
  });

  it('skips windows that are missing', () => {
    assert.deepEqual(assessWindows(undefined, NOW), []);
    assert.equal(assessWindows({ seven_day: at(10, DAY) }, NOW).length, 1);
  });
});

describe('fit', () => {
  const segs = [
    { prio: 100, text: 'AAAAAAAAAA', short: 'A' },
    { prio: 85, text: 'BBBBBBBBBB' },
    { prio: 95, text: 'CCCCCCCCCC', short: 'C' },
  ];

  it('leaves the line alone when it fits or when the width is unknown', () => {
    assert.deepEqual(fit(segs, 100), ['AAAAAAAAAA', 'BBBBBBBBBB', 'CCCCCCCCCC']);
    assert.deepEqual(fit(segs, -6), ['AAAAAAAAAA', 'BBBBBBBBBB', 'CCCCCCCCCC']);
  });

  it('shortens a more important segment before dropping a less important one', () => {
    // C shortens at 65, before B is dropped at 85
    assert.deepEqual(fit(segs, 30), ['AAAAAAAAAA', 'BBBBBBBBBB', 'C']);
  });

  it('drops segments by priority once shortening is not enough, then gives back the room left', () => {
    // A and C shorten, B still does not fit and goes; that frees enough for A in full
    assert.deepEqual(fit(segs, 14), ['AAAAAAAAAA', 'C']);
  });

  it('always keeps at least one segment', () => {
    assert.deepEqual(fit(segs, 1), ['A']);
  });

  it('does not modify its input', () => {
    fit(segs, 1);
    assert.equal(segs.length, 3);
    assert.deepEqual(Object.keys(segs[2]), ['prio', 'text', 'short']);
  });

  it('compresses every segment, one form at a time, before dropping any', () => {
    const ladder = [
      { prio: 98, forms: ['budget-full', 'budget', 'b'] },
      { prio: 60, forms: ['session-full', 'session', 's'] },
    ];
    // one form down each, least important first
    assert.deepEqual(fit(ladder, 20), ['budget-full', 'session']);
    assert.deepEqual(fit(ladder, 15), ['budget', 'session']);
    // the session goes only when both are at their most compact and still do not fit
    assert.deepEqual(fit(ladder, 4), ['b', 's']);
    assert.deepEqual(fit(ladder, 3), ['b']);
  });

  it('brings back a dropped segment that fits, even when a more important one does not', () => {
    const three = [
      { prio: 90, forms: ['IIIIIIIIIIIIIIIIIIII'] },
      { prio: 80, forms: ['BBBBBBBBBBBB'] },
      { prio: 60, forms: ['SS'] },
    ];
    // S goes, then B: there is room for S again, not for B
    assert.deepEqual(fit(three, 25), ['IIIIIIIIIIIIIIIIIIII', 'SS']);
  });
});

describe('truncate', () => {
  it('cuts at the end, or in the middle to keep the tail', () => {
    assert.equal(truncate('refactor billing', 9), 'refactor…');
    assert.equal(truncate('feature/billing-refactor', 10, true), 'featu…ctor');
    assert.equal(truncate('main', 10, true), 'main');
  });
});

describe('profileDir', () => {
  it('derives the profile from the transcript path', () => {
    const data = { transcript_path: path.join('/home/dev/.claude-work', 'projects', 'slug', 'id.jsonl') };
    assert.equal(profileDir(data), path.join('/home/dev/.claude-work'));
  });
});

describe('render', () => {
  it('produces the full line in a calm state, with no colour but the budget light', () => {
    const line = renderWith(fixture());
    assert.equal(
      plain(line),
      '👤 dev  🔖 refactor billing  📁 acme-web  🌿 main  🤖 Opus 5.5 · high  🧠 111k 11%  ' +
        '🟢 5h 20%→40% (2h30m) · 7d 25%→51% (3d13h)'
    );
    assert.ok(!line.includes(RED) && !line.includes(YELLOW), 'a calm state must not use red or yellow');
  });

  it('lights up exactly what needs attention', () => {
    const data = fixture();
    data.context_window.used_percentage = 31;
    data.context_window.current_usage.cache_read_input_tokens = 305563;
    data.prompt_cache.warm = false;
    data.prompt_cache.recache_tokens_if_cold = 310000;
    data.rate_limits.seven_day = { used_percentage: 50, resets_at: (NOW + 5 * DAY) / 1000 };
    const line = renderWith(data);
    assert.match(plain(line), /🧠 310k 31% ❄ 310k/);
    assert.match(plain(line), /^.*🔴 5h/);
    assert.ok(line.includes(`${YELLOW}310k`), 'a context past 200k tokens is yellow');
    assert.ok(line.includes(`${RED}175%`), 'a projection past 100% is red');
  });

  it('shows git state, and red only for what blocks', () => {
    const git = () => ({ ...cleanRepo, changes: 9, ahead: 2, conflicts: 1, op: 'REBASE' });
    const line = renderWith(fixture(), { git });
    assert.match(plain(line), /🌿 main \*9 ↑2 REBASE !1/);
    assert.ok(line.includes(`${RED}REBASE !1`));
  });

  it('names the worktree next to the branch', () => {
    const data = { ...fixture(), worktree: { name: 'hotfix' } };
    assert.match(plain(renderWith(data)), /🌿 main 🌳 hotfix/);
  });

  it('shows the sub-folder when working inside the project', () => {
    const data = fixture();
    data.workspace.current_dir = path.join(data.workspace.project_dir, 'src', 'billing', 'api');
    assert.match(plain(renderWith(data)), /📁 acme-web\/src\/…\/api/);
  });

  it('falls back to dollars on a pay-as-you-go account', () => {
    const data = fixture();
    delete data.rate_limits;
    assert.match(plain(renderWith(data)), /💰 \$0\.29/);
  });

  it('keeps the budget when the terminal is narrow', () => {
    const line = plain(renderWith(fixture(), { columns: 60 }));
    assert.ok(visibleWidth(line) <= 54, `too wide: ${line}`);
    assert.match(line, /🟢/);
    assert.match(line, /📁 acme-web/);
  });

  it('compresses instead of hiding: with more room, a segment goes only for a more important one', () => {
    const data = { ...fixture(), worktree: { name: 'hotfix-long-name' } };
    data.fast_mode = true;
    const env = {
      git: () => ({ ...cleanRepo, branch: 'feature/billing-refactor', changes: 9, ahead: 2, op: 'REBASE' }),
      advisor: () => 'opus',
      update: () => '9.9.9',
    };
    const PRIO = { '📁': 100, '🟢': 98, '👤': 97, '🤖': 95, '🧠': 90, '🌿': 85, '🔖': 60, '🆕': 30 };
    const icons = line => new Set(line.match(/👤|🔖|📁|🌿|🤖|🧠|🟢|🆕/gu));
    let before = new Set();
    for (let columns = 20; columns <= 220; columns++) {
      const line = plain(renderWith(data, { ...env, columns }));
      if (line.includes('  ')) assert.ok(visibleWidth(line) <= columns - 6, `too wide at ${columns}: ${line}`);
      const now = icons(line);
      const arrived = Math.max(0, ...[...now].filter(i => !before.has(i)).map(i => PRIO[i]));
      for (const icon of before) {
        assert.ok(now.has(icon) || PRIO[icon] < arrived, `${icon} lost at ${columns}: ${line}`);
      }
      // what is kept keeps its warnings
      if (now.has('🌿')) assert.match(line, /REBASE/);
      if (now.has('🤖')) assert.match(line, /⚡/);
      before = now;
    }
    // 110 columns used to show only the account, the project, the model, the context and the
    // budget: now every segment is there, compressed
    assert.equal(icons(plain(renderWith(data, { ...env, columns: 110 }))).size, 8);
  });

  it('keeps telling profiles apart when the account is at its most compact', () => {
    const data = fixture();
    data.transcript_path = path.join('/home/dev/.claude-work', 'projects', 'slug', 'id.jsonl');
    const line = plain(renderWith(data, { account: () => 'someone.long@example.com', columns: 30 }));
    assert.match(line, /👤 work/);
  });

  it('advertises a newer release, and gives it up first when the terminal is narrow', () => {
    const update = () => '9.9.9';
    assert.match(plain(renderWith(fixture(), { update })), /🟢 .*  🆕 v9\.9\.9 \/statusline-update$/);
    assert.doesNotMatch(plain(renderWith(fixture(), { update, columns: 120 })), /statusline-update/);
  });

  it('shows the advisor next to the engine settings when one is set', () => {
    assert.match(plain(renderWith(fixture(), { advisor: () => 'opus' })), /🤖 Opus 5\.5 · high · advisor opus/);
  });

  it('survives a nearly empty input', () => {
    // with no transcript path the profile comes from CLAUDE_CONFIG_DIR, which would name
    // whatever profile the tests happen to run under
    const saved = process.env.CLAUDE_CONFIG_DIR;
    delete process.env.CLAUDE_CONFIG_DIR;
    try {
      assert.equal(plain(renderWith({})), '👤 dev  📁 ?  🤖 ?');
    } finally {
      if (saved !== undefined) process.env.CLAUDE_CONFIG_DIR = saved;
    }
  });
});

describe('command line', () => {
  // no update check: it would reach GitHub and leave a cache file in the repository; and
  // no Orca, in case the tests run inside it
  const env = { ...withoutOrca(), COLUMNS: '', STATUSLINE_NO_UPDATE_CHECK: '1' };
  const run = input => spawnSync(process.execPath, [script], { input, encoding: 'utf8', env });

  it('prints one line for a real input', () => {
    const r = run(fs.readFileSync(path.join(here, 'fixtures', 'input.json')));
    assert.equal(r.status, 0);
    assert.equal(r.stdout.trim().split('\n').length, 1);
    assert.match(plain(r.stdout), /🤖 Opus 5\.5/);
  });

  it('accepts input with a byte order mark', () => {
    const r = run(String.fromCharCode(0xfeff) + '{"model":{"display_name":"BOM"}}');
    assert.match(plain(r.stdout), /🤖 BOM/);
  });

  it('prints nothing and exits cleanly on invalid input', () => {
    const r = run('not json');
    assert.equal(r.status, 0);
    assert.equal(r.stdout, '');
  });

  it('prints its version', () => {
    const r = spawnSync(process.execPath, [script, '--version'], { encoding: 'utf8', env });
    assert.equal(r.stdout.trim(), parseVersion(fs.readFileSync(script, 'utf8')));
  });

  it('does nothing when imported rather than run', () => {
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(new URL('../statusline.mjs', import.meta.url).href)})`], {
      input: '{}',
      encoding: 'utf8',
    });
    assert.equal(r.status, 0);
    assert.equal(r.stdout, '');
  });
});

describe('provider entry points', () => {
  const env = { ...withoutOrca(), STATUSLINE_NO_UPDATE_CHECK: '1', COLUMNS: '' };
  const run = (args, input) => {
    const child = spawnSync(process.execPath, [script, ...args], { input, encoding: 'utf8', env, timeout: 5000 });
    assert.equal(child.status, 0, child.stderr || child.error?.message);
    return child.stdout.trim();
  };

  it('uses current Copilot context and AI credits when the nominal context differs', () => {
    const line = run(['--provider', 'copilot'], JSON.stringify({
      username: 'octocat', model: { display_name: 'Auto → GPT-6 (high)' },
      context_window: { current_context_tokens: 160000, current_context_used_percentage: 80, used_percentage: 16 },
      ai_used: { total_nano_aiu: 1421234567 }, cost: { total_premium_requests: 8 },
    }));
    assert.match(plain(line), /👤 octocat.*Auto → GPT-6 \(high\).*🧠 160k 80%.*💰 1\.42 AIC/);
    assert.ok(line.includes(YELLOW));
    assert.doesNotMatch(plain(line), /16%|8 req|\.claude/);
  });

  it('uses Copilot legacy requests and can show tokens before the window size is known', () => {
    const line = run(['--provider', 'copilot'], JSON.stringify({
      context_window: { current_context_tokens: 1234 },
      cost: { total_premium_requests: 2 },
    }));
    assert.equal(plain(line), '🧠 1k  💰 2 req');
  });

  it('uses Antigravity quota and renders inside its live terminal width', () => {
    const data = {
      email: 'example@example.com', conversation_title: 'My Antigravity session',
      model: { display_name: 'Gemini 4 (Medium)', effort: 'medium' },
      cost: { total_usd: 1.25 },
      terminal_width: 100,
      quota: {
        'gemini-weekly': { remaining_fraction: 0.4, reset_in_seconds: 3.5 * DAY / 1000 },
        disabled: { remaining_fraction: 0, disabled: true },
        amount: { remaining_amount: 500 },
      },
    };
    const full = plain(run(['--provider', 'antigravity'], JSON.stringify(data)));
    const narrow = run(['--provider', 'antigravity'], JSON.stringify({ ...data, terminal_width: 23 }));
    assert.match(full, /👤 example.*Gemini 4 \(Medium\).*🔴 gemini 7d 60%→120%/);
    assert.doesNotMatch(full, /· medium|disabled|amount|\$1\.25/i);
    assert.ok(visibleWidth(narrow) <= 23);
    assert.match(plain(narrow), /gemini 7d 60%→120%/);
  });

  it('advertises the Codex footer and renders the snapshot supplied with each read', () => {
    const resource = 'ui://agents-statusline/footer';
    const stateKey = 'com.openai/codex-statusline-state';
    const seconds = Math.floor(Date.now() / 1000) + 2 * 3600;
    const request = (id, method, params) => ({ jsonrpc: '2.0', id, method, params });
    const input = [
      request(1, 'initialize'),
      request(undefined, 'notifications/initialized'),
      request(2, 'tools/list'),
      request(3, 'resources/read', { uri: resource, _meta: { [stateKey]: {
        account: { rate_limits: [
          { limit_id: 'other', primary_limit: { used_percent: 9, window_minutes: 300, resets_at: seconds } },
          { limit_id: 'codex', primary_limit: { used_percent: 90, window_minutes: 300, resets_at: seconds } },
        ] },
        thread: {
          name: 'Révision\nCodex', model: { display_name: 'GPT-6', reasoning_level: 'high', service_tier: 'fast' },
          usage: { context: { used_tokens: 123456, used_percentage: 72 } },
        },
      } } }),
      request(4, 'resources/read', { uri: resource, _meta: { [stateKey]: {
        thread: { model: { display_name: 'Another model' }, usage: { cost: { total_cost_usd: 0.5 } } },
      } } }),
      request(5, 'resources/read', { uri: 'ui://unknown/footer' }),
    ];
    const replies = run(['--codex-mcp'], input.map(message => JSON.stringify(message)).join('\r\n')).split(/\r?\n/).map(line => JSON.parse(line));
    assert.deepEqual(replies.map(reply => reply.id), [1, 2, 3, 4, 5]);
    assert.ok(replies[0].result.capabilities.resources);
    assert.deepEqual(replies[1].result.tools[0]._meta['openai/ui'].entrypoints, [{ type: 'statusline', resourceUri: resource }]);
    const [first] = replies[2].result.contents;
    const tree = JSON.parse(first.text);
    assert.equal(first.mimeType, 'application/json');
    assert.equal(tree.type, 'row');
    assert.equal(tree.props.gap, 2);
    assert.match(first.text, /Révision Codex.*GPT-6.*high.*123k.*72%.*5h.*90%/);
    assert.match(first.text, /"color":"red"/);
    assert.doesNotMatch(first.text, /9%|\\u001b|\.claude/);
    assert.match(replies[3].result.contents[0].text, /Another model.*~\$0\.50/);
    assert.doesNotMatch(replies[3].result.contents[0].text, /90%|Révision/);
    assert.equal(replies[4].error.code, -32602);
  });

  it('keeps the Codex footer valid when the text limit falls on an emoji', () => {
    const uri = 'ui://agents-statusline/footer';
    const input = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'resources/read', params: {
      uri,
      _meta: { 'com.openai/codex-statusline-state': { thread: { name: `${'a'.repeat(511)}🙂tail` } } },
    } });
    const { text } = JSON.parse(run(['--codex-mcp'], input)).result.contents[0];
    const tree = JSON.parse(text);
    assert.equal(tree.children[0].children[0], `🔖 ${'a'.repeat(511)}🙂`);
  });
});

describe('updates', () => {
  const source = fs.readFileSync(script, 'utf8');
  const versioned = v => source.replace(/^\/\/ version: .*$/m, `// version: ${v}`);
  const sha = text => crypto.createHash('sha256').update(text).digest('hex');

  // a folder of its own holding an installed script of the given version
  const dirs = [];
  after(() => dirs.forEach(d => fs.rmSync(d, { recursive: true, force: true })));
  const install = version => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'statusline-test-'));
    dirs.push(dir);
    const file = path.join(dir, 'statusline.mjs');
    fs.writeFileSync(file, versioned(version));
    return { dir, file };
  };

  // GitHub as seen through fetch: `files` maps the end of a URL to its body
  const github = files => async url => {
    const key = Object.keys(files).find(k => url.endsWith(k));
    return key === undefined
      ? { ok: false, status: 404 }
      : { ok: true, status: 200, arrayBuffer: async () => new TextEncoder().encode(files[key]).buffer };
  };
  const release = (version, body = versioned(version), sums = `${sha(body)}  statusline.mjs\n`) =>
    github({
      '/releases/latest': JSON.stringify({ tag_name: `v${version}` }),
      [`v${version}/statusline.mjs`]: body,
      [`v${version}/SHA256SUMS.txt`]: sums,
      [`v${version}/CHANGELOG.md`]: '# Changelog\n\n## [Unreleased]\n\n## [9.0.0] - x\n\n- new\n\n## [1.0.0] - x\n\n- old\n',
    });
  const noTest = () => {};

  it('compares versions numerically', () => {
    assert.equal(isNewer('1.10.0', '1.9.9'), true);
    assert.equal(isNewer('1.2.0', '1.2.0'), false);
    assert.equal(isNewer('0.9.0', '1.0.0'), false);
  });

  it('extracts the changelog of the releases after a version', () => {
    const log = '# Changelog\n\n## [Unreleased]\n\n## [1.2.0] - x\n\n- b\n\n## [1.1.0] - x\n\n- a\n';
    assert.equal(changesSince(log, '1.1.0'), '## [1.2.0] - x\n\n- b');
  });

  it('replaces the script with a verified newer release and keeps a backup', async () => {
    const { dir, file } = install('1.0.0');
    const report = await selfUpdate({ get: release('9.0.0'), file, test: noTest });
    assert.equal(parseVersion(fs.readFileSync(file, 'utf8')), '9.0.0');
    assert.equal(parseVersion(fs.readFileSync(`${file}.bak-1.0.0`, 'utf8')), '1.0.0');
    assert.match(report, /from 1\.0\.0 to 9\.0\.0/);
    assert.match(report, /## \[9\.0\.0\]/);
    assert.doesNotMatch(report, /## \[1\.0\.0\]/);
    assert.ok(!fs.existsSync(path.join(dir, 'statusline.new.mjs')));
  });

  it('runs the new version before installing it', async () => {
    const { file } = install('1.0.0');
    await selfUpdate({ get: release('9.0.0'), file });
    assert.equal(parseVersion(fs.readFileSync(file, 'utf8')), '9.0.0');

    const { dir, file: other } = install('1.0.0');
    const broken = versioned('9.1.0') + '\nsyntax error(';
    await assert.rejects(selfUpdate({ get: release('9.1.0', broken), file: other }), /does not run/);
    assert.equal(fs.readFileSync(other, 'utf8'), versioned('1.0.0'));
    assert.ok(!fs.existsSync(path.join(dir, 'statusline.new.mjs')));
  });

  it('refuses a download that does not match its checksum or its tag', async () => {
    const { file } = install('1.0.0');
    const tampered = release('9.0.0', versioned('9.0.0'), `${'0'.repeat(64)}  statusline.mjs\n`);
    await assert.rejects(selfUpdate({ get: tampered, file, test: noTest }), /SHA256SUMS/);
    await assert.rejects(selfUpdate({ get: release('9.0.0', versioned('8.0.0')), file, test: noTest }), /does not say version 9\.0\.0/);
    assert.equal(fs.readFileSync(file, 'utf8'), versioned('1.0.0'));
  });

  it('leaves an up-to-date or newer script alone', async () => {
    const { file } = install('9.0.0');
    assert.match(await selfUpdate({ get: release('9.0.0'), file, test: noTest }), /up to date/);
    const { file: dev } = install('10.0.0');
    assert.match(await selfUpdate({ get: release('9.0.0'), file: dev, test: noTest }), /newer than the latest release/);
    assert.equal(fs.readFileSync(dev, 'utf8'), versioned('10.0.0'));
  });

  it('checks at most once a day, in the background, and reports what the last check found', async () => {
    const { file } = install('1.0.0');
    let started = 0;
    const start = () => started++;
    assert.equal(updateAvailable(NOW, { file, start }), null);
    assert.equal(updateAvailable(NOW + HOUR, { file, start }), null);
    assert.equal(started, 1, 'a check is already under way');

    await checkForUpdate({ get: release('9.0.0'), file, now: NOW + HOUR });
    assert.equal(updateAvailable(NOW + 2 * HOUR, { file, start }), '9.0.0');
    assert.equal(started, 1);
    updateAvailable(NOW + 2 * DAY, { file, start });
    assert.equal(started, 2);
  });

  it('can be turned off', () => {
    const { file } = install('1.0.0');
    let started = 0;
    process.env.STATUSLINE_NO_UPDATE_CHECK = '1';
    try {
      assert.equal(updateAvailable(NOW, { file, start: () => started++ }), null);
    } finally {
      delete process.env.STATUSLINE_NO_UPDATE_CHECK;
    }
    assert.equal(started, 0);
  });

  it('exits 0 from a failed --update, so the command can report the failure', () => {
    const { file } = install('1.0.0');
    // an invalid URL makes fetch fail at once, without touching the network
    fs.writeFileSync(file, versioned('1.0.0').replace('https://api.github.com', 'http://['));
    // --update ends with the configuration check: never let it near the real home folder
    const home = path.join(path.dirname(file), 'home');
    fs.mkdirSync(home);
    const env = Object.fromEntries(
      Object.entries(withoutOrca()).filter(([k]) => !/^(home|userprofile|claude_config_dir|codex_home|copilot_home)$/i.test(k)),
    );
    const r = spawnSync(process.execPath, [file, '--update'], { encoding: 'utf8', env: { ...env, HOME: home, USERPROFILE: home } });
    assert.equal(r.status, 0);
    assert.match(r.stdout, /was not updated/);
    assert.match(r.stdout, /\n\nConfiguration check:\n/);
    assert.doesNotMatch(r.stdout, /repaired/);
  });
});

describe('Orca', () => {
  const dirs = [];
  after(() => dirs.forEach(d => fs.rmSync(d, { recursive: true, force: true })));
  const tmp = () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'statusline-orca-'));
    dirs.push(d);
    return d;
  };
  const rl = fixture().rate_limits;

  it('reports usage or live model from an Orca pane, outside background jobs', () => {
    const pane = { ORCA_PANE_KEY: 'tab:1' };
    assert.equal(orcaPane(fixture(), pane), 'tab:1');
    assert.equal(orcaPane(fixture(), {}), null);
    assert.equal(orcaPane(fixture(), { ...pane, CLAUDE_JOB_DIR: '/x' }), null);
    assert.equal(orcaPane({ ...fixture(), rate_limits: undefined }, pane), 'tab:1');
    assert.equal(orcaPane({ rate_limits: {} }, pane), null);
  });

  it('posts at most every 15 seconds per pane', () => {
    const dir = tmp();
    assert.equal(orcaDue('a', 1000e3, dir), true);
    assert.equal(orcaDue('a', 1010e3, dir), false);
    assert.equal(orcaDue('b', 1010e3, dir), true);
    assert.equal(orcaDue('a', 1015e3, dir), true);
    // a clock that went back does not block posting
    assert.equal(orcaDue('a', 900e3, dir), true);
  });

  it('allows usage after a model-only report and throttles subsequent reports', () => {
    const dir = tmp();
    assert.equal(orcaDue('a', 1000e3, dir, 'model'), true);
    assert.equal(orcaDue('a', 1001e3, dir, 'model'), false);
    assert.equal(orcaDue('a', 1002e3, dir), true);
    assert.equal(orcaDue('a', 1003e3, dir), false);
    assert.equal(orcaDue('a', 1004e3, dir, 'model'), false);
  });

  it('prefers the endpoint file, in either syntax, to the environment', () => {
    const dir = tmp();
    const sh = path.join(dir, 'endpoint.env');
    const cmd = path.join(dir, 'endpoint.cmd');
    fs.writeFileSync(sh, 'ORCA_AGENT_HOOK_PORT=4000\nORCA_AGENT_HOOK_TOKEN=new\nOTHER=x\n');
    fs.writeFileSync(cmd, 'set ORCA_AGENT_HOOK_PORT=5000\r\nset ORCA_AGENT_HOOK_TOKEN=win\r\n');
    const env = { ORCA_AGENT_HOOK_PORT: '3000', ORCA_AGENT_HOOK_TOKEN: 'old', ORCA_AGENT_HOOK_ENV: 'production' };
    assert.deepEqual(orcaEndpoint({ ...env, ORCA_AGENT_HOOK_ENDPOINT: sh }), { ...env, ORCA_AGENT_HOOK_PORT: '4000', ORCA_AGENT_HOOK_TOKEN: 'new' });
    assert.deepEqual(orcaEndpoint({ ...env, ORCA_AGENT_HOOK_ENDPOINT: cmd }), { ...env, ORCA_AGENT_HOOK_PORT: '5000', ORCA_AGENT_HOOK_TOKEN: 'win' });
    assert.deepEqual(orcaEndpoint({ ...env, ORCA_AGENT_HOOK_ENDPOINT: path.join(dir, 'missing') }), env);
  });

  it('sends the windows, and nothing else of the input, the way Orca expects', async () => {
    let seen;
    const post = async (url, init) => ((seen = { url, ...init }), { ok: true });
    const env = { ORCA_PANE_KEY: 'tab:1', ORCA_AGENT_HOOK_PORT: '4000', ORCA_AGENT_HOOK_TOKEN: 't', ORCA_AGENT_HOOK_ENV: 'production', ORCA_AGENT_HOOK_VERSION: '1', CLAUDE_CONFIG_DIR: '/p' };
    assert.equal(await forwardToOrca(rl, { env, post }), true);
    assert.equal(seen.url, 'http://127.0.0.1:4000/statusline/claude');
    assert.equal(seen.headers['X-Orca-Agent-Hook-Token'], 't');
    const body = Object.fromEntries(new URLSearchParams(seen.body));
    assert.deepEqual({ ...body, payload: JSON.parse(body.payload) }, { paneKey: 'tab:1', configDir: '/p', env: 'production', version: '1', payload: { rate_limits: rl } });
  });

  it('gives up quietly without a port, a token or a listening Orca', async () => {
    const post = async () => assert.fail('must not post');
    assert.equal(await forwardToOrca(rl, { env: { ORCA_PANE_KEY: 'p', ORCA_AGENT_HOOK_TOKEN: 't' }, post }), false);
    assert.equal(await forwardToOrca(rl, { env: { ORCA_PANE_KEY: 'p', ORCA_AGENT_HOOK_PORT: '1' }, post }), false);
    const refused = async () => { throw new Error('ECONNREFUSED'); };
    assert.equal(await forwardToOrca(rl, { env: { ORCA_PANE_KEY: 'p', ORCA_AGENT_HOOK_PORT: '1', ORCA_AGENT_HOOK_TOKEN: 't' }, post: refused }), false);
  });

  it('forwards the first Claude quota after a model-only update in the same Orca pane', async () => {
    const dir = tmp();
    let resolve;
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', c => (body += c));
      req.on('end', () => {
        res.writeHead(204).end();
        resolve({ url: req.url, token: req.headers['x-orca-agent-hook-token'], body: Object.fromEntries(new URLSearchParams(body)) });
      });
    });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    try {
      const env = {
        ...withoutOrca(),
        STATUSLINE_NO_UPDATE_CHECK: '1',
        TMPDIR: dir, TEMP: dir, TMP: dir,
        ORCA_PANE_KEY: 'tab:e2e',
        ORCA_AGENT_HOOK_PORT: String(server.address().port),
        ORCA_AGENT_HOOK_TOKEN: 'secret',
      };
      const data = fixture();
      const input = JSON.stringify({ ...data, rate_limits: { ...rl, other_window: { used_percentage: 100 } } });
      const copilot = spawnSync(process.execPath, [script, '--provider', 'copilot'], { input, env, encoding: 'utf8' });
      assert.equal(copilot.status, 0, copilot.stderr);
      assert.deepEqual(fs.readdirSync(dir), []);
      const report = async input => {
        const received = new Promise(r => (resolve = r));
        const child = spawn(process.execPath, [script], { env });
        let out = '';
        child.stdout.on('data', c => (out += c));
        child.stdin.end(input);
        await new Promise(r => child.on('close', r));
        assert.match(plain(out), /🤖 Opus 5\.5/);
        const result = await Promise.race([received, delay(5000, null, { ref: false })]);
        assert.ok(result, 'Orca did not receive the report');
        return result;
      };
      const modelOnly = await report(JSON.stringify({ ...data, rate_limits: undefined }));
      assert.deepEqual(JSON.parse(modelOnly.body.payload), { session_id: data.session_id, model: { id: data.model.id } });
      const got = await report(input);
      assert.equal(got.url, '/statusline/claude');
      assert.equal(got.token, 'secret');
      assert.equal(got.body.paneKey, 'tab:e2e');
      assert.deepEqual(JSON.parse(got.body.payload), { rate_limits: rl, session_id: data.session_id, model: { id: data.model.id } });
    } finally {
      server.close();
    }
  });
});

describe('doctor', () => {
  const NOW_DATE = new Date(2026, 10, 30, 12, 0, 0);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'statusline-doctor-'));
  after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  let n = 0;
  // a fresh home with the script installed in ~/.claude
  const setup = () => {
    const home = path.join(tmp, `home${n++}`);
    const script = path.join(home, '.claude', 'statusline.mjs');
    fs.mkdirSync(path.dirname(script), { recursive: true });
    fs.writeFileSync(script, '// version: 9.9.9\n// https://github.com/hybrid2102/agents-statusline\n');
    const bin = path.join(home, 'bin');
    fs.mkdirSync(bin);
    return { home, script, bin, env: { PATH: bin } };
  };
  const write = (file, value) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value, null, 2));
  };
  const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
  const run = (h, extra = {}) =>
    doctor({ home: h.home, env: h.env, script: h.script, platform: 'win32', now: NOW_DATE, ...extra });
  const claudeOk = h => {
    const command = expectedCommand(h.script, 'claude', 'win32');
    write(path.join(h.home, '.claude', 'settings.json'), { statusLine: { type: 'command', command } });
    write(path.join(h.home, '.claude', 'skills', 'statusline-update', 'SKILL.md'), updateSkill(command));
  };

  it('builds the command the installer writes', () => {
    assert.equal(expectedCommand('C:\\Users\\a b\\x\\statusline.mjs', 'claude', 'win32'), 'node "C:/Users/a b/x/statusline.mjs"');
    assert.equal(
      expectedCommand('C:\\Users\\ab\\statusline.mjs', 'antigravity', 'win32'),
      'node C:/Users/ab/statusline.mjs --provider antigravity',
    );
    assert.equal(expectedCommand('C:\\Users\\a b\\statusline.mjs', 'antigravity', 'win32'), null);
    assert.equal(
      expectedCommand("/home/o'k/statusline.mjs", 'copilot', 'linux'),
      "node '/home/o'\\''k/statusline.mjs' --provider copilot",
    );
  });

  it('reads the script path back from any quoting', () => {
    assert.deepEqual(parseCommand('node "C:/x/statusline.mjs" --provider copilot'), {
      file: 'C:/x/statusline.mjs',
      quoted: true,
      rest: '--provider copilot',
    });
    assert.deepEqual(parseCommand("node '/h/o'\\''k/statusline.mjs'"), { file: "/h/o'k/statusline.mjs", quoted: true, rest: '' });
    assert.deepEqual(parseCommand('node C:/x/statusline.mjs'), { file: 'C:/x/statusline.mjs', quoted: false, rest: '' });
    assert.equal(parseCommand('node other.js'), null);
    assert.equal(parseCommand('bash ~/.claude/orca-status.sh'), null);
  });

  it('reports a correct setup as ok and changes nothing', () => {
    const h = setup();
    claudeOk(h);
    const before = fs.readFileSync(path.join(h.home, '.claude', 'settings.json'), 'utf8');
    const report = run(h);
    assert.match(report, /Claude Code \(~\/\.claude\): ok/);
    assert.doesNotMatch(report, /Codex|Copilot|Antigravity/, 'CLIs that are not installed are not listed');
    assert.equal(fs.readFileSync(path.join(h.home, '.claude', 'settings.json'), 'utf8'), before);
  });

  it('accepts a working command written differently, such as a ~ path', () => {
    const h = setup();
    claudeOk(h);
    write(path.join(h.home, '.claude', 'settings.json'), { statusLine: { type: 'command', command: 'node ~/.claude/statusline.mjs' } });
    assert.match(run(h), /Claude Code \(~\/\.claude\): ok/);
  });

  it('removes the quotes Antigravity on Windows cannot run, keeps a backup and reports a disabled line', () => {
    const h = setup();
    const file = path.join(h.home, '.gemini', 'antigravity-cli', 'settings.json');
    const quoted = `node "${slash(h.script)}" --provider antigravity`;
    write(file, { theme: 'dark', statusLine: { type: 'command', command: quoted, enabled: false } });
    const report = run(h);
    assert.match(report, /Antigravity CLI: repaired; restart agy/);
    assert.match(report, /run \/statusline enable in agy/);
    const settings = read(file);
    assert.equal(settings.statusLine.command, `node ${slash(h.script)} --provider antigravity`);
    assert.equal(settings.statusLine.enabled, false, 'never turns the line on or off');
    assert.equal(settings.theme, 'dark');
    const backups = fs.readdirSync(path.dirname(file)).filter(f => f.startsWith('settings.json.bak-'));
    assert.equal(backups.length, 1);
    assert.equal(read(path.join(path.dirname(file), backups[0])).statusLine.command, quoted);
  });

  it('points a stale copy of the script at the installed one', () => {
    const h = setup();
    const file = path.join(h.home, '.copilot', 'settings.json');
    write(file, { statusLine: { type: 'command', command: 'node "C:/gone/statusline.mjs" --provider copilot' } });
    assert.match(run(h), /GitHub Copilot CLI: repaired/);
    assert.equal(read(file).statusLine.command, expectedCommand(h.script, 'copilot', 'win32'));
  });

  it('leaves other status lines and other statusline.mjs scripts alone', () => {
    const h = setup();
    const foreign = path.join(h.home, 'elsewhere', 'statusline.mjs');
    write(foreign, 'console.log("mine")');
    write(path.join(h.home, '.claude', 'settings.json'), { statusLine: { type: 'command', command: 'bash ~/.orca/status.sh' } });
    write(path.join(h.home, '.copilot', 'settings.json'), {
      statusLine: { type: 'command', command: `node "${slash(foreign)}" --provider copilot` },
    });
    const report = run(h);
    assert.match(report, /Claude Code \(~\/\.claude\): uses another status line/);
    assert.match(report, /GitHub Copilot CLI: needs attention\n {2}- statusLine runs another statusline\.mjs/);
    assert.equal(read(path.join(h.home, '.claude', 'settings.json')).statusLine.command, 'bash ~/.orca/status.sh');
    assert.ok(!fs.existsSync(path.join(h.home, '.claude', 'skills')), 'no skill for a profile that does not use the line');
  });

  it('does not configure a CLI from scratch', () => {
    const h = setup();
    write(path.join(h.home, '.claude', 'settings.json'), { theme: 'dark' });
    fs.mkdirSync(path.join(h.home, '.copilot'));
    const report = run(h);
    assert.match(report, /Claude Code \(~\/\.claude\): not configured/);
    assert.match(report, /GitHub Copilot CLI: not configured/);
    assert.deepEqual(read(path.join(h.home, '.claude', 'settings.json')), { theme: 'dark' });
    assert.ok(!fs.existsSync(path.join(h.home, '.copilot', 'settings.json')));
  });

  it('installs a missing /statusline-update and updates an older one, but not a hand-written one', () => {
    const h = setup();
    claudeOk(h);
    const skill = path.join(h.home, '.claude', 'skills', 'statusline-update', 'SKILL.md');
    fs.rmSync(skill);
    assert.match(run(h), /repaired\n {2}- installed \/statusline-update/);
    write(skill, '---\nname: statusline-update\n---\n\n!`node "x/statusline.mjs" --update`\n\nOld prompt.');
    assert.match(run(h), /updated \/statusline-update/);
    assert.equal(fs.readFileSync(skill, 'utf8'), updateSkill(expectedCommand(h.script, 'claude', 'win32')));
    write(skill, '---\nname: my-own\n---\nsomething else');
    assert.match(run(h), /needs attention\n {2}- ~\/\.claude\/skills\/statusline-update\/SKILL\.md was written by hand/);
  });

  it('checks a settings.json shared by several profiles once', () => {
    const h = setup();
    claudeOk(h);
    fs.mkdirSync(path.join(h.home, '.claude2'));
    try {
      fs.symlinkSync(path.join(h.home, '.claude', 'settings.json'), path.join(h.home, '.claude2', 'settings.json'));
    } catch {
      return; // symbolic links to files need a privilege on Windows
    }
    fs.symlinkSync(path.join(h.home, '.claude', 'skills'), path.join(h.home, '.claude2', 'skills'), 'junction');
    assert.match(run(h), /^- Claude Code \(~\/\.claude, ~\/\.claude2\): ok$/m);
  });

  it('never takes over a setup that runs another existing copy of the script', () => {
    // e.g. the check of a downloaded or test copy, while the CLIs use the installed one
    const h = setup();
    claudeOk(h);
    const elsewhere = path.join(h.home, 'download', 'statusline.mjs');
    fs.mkdirSync(path.dirname(elsewhere));
    fs.copyFileSync(h.script, elsewhere);
    const copilot = path.join(h.home, '.copilot', 'settings.json');
    write(copilot, { statusLine: { type: 'command', command: expectedCommand(h.script, 'copilot', 'win32') } });
    const files = [path.join(h.home, '.claude', 'settings.json'), path.join(h.home, '.claude', 'skills', 'statusline-update', 'SKILL.md'), copilot];
    const before = files.map(f => fs.readFileSync(f, 'utf8'));
    const report = run(h, { script: elsewhere });
    assert.match(report, /Claude Code \(~\/\.claude\): needs attention\n {2}- statusLine runs another statusline\.mjs/);
    assert.match(report, /GitHub Copilot CLI: needs attention/);
    assert.deepEqual(files.map(f => fs.readFileSync(f, 'utf8')), before);
    assert.deepEqual(fs.readdirSync(path.dirname(copilot)), ['settings.json'], 'no backup, since nothing changed');
  });

  it('changes nothing in a dry run', () => {
    const h = setup();
    const file = path.join(h.home, '.copilot', 'settings.json');
    write(file, { statusLine: { type: 'command', command: 'node "C:/gone/statusline.mjs" --provider copilot' } });
    const report = run(h, { fix: false });
    assert.match(report, /dry run/);
    assert.match(report, /statusLine\.command should be: /);
    assert.equal(read(file).statusLine.command, 'node "C:/gone/statusline.mjs" --provider copilot');
    assert.deepEqual(fs.readdirSync(path.dirname(file)), ['settings.json']);
  });

  it('reports the Codex setup without changing it', () => {
    const h = setup();
    const file = path.join(h.home, '.codex', 'config.toml');
    const server = `[mcp_servers.agents-statusline]\ncommand = "node"\nargs = [${JSON.stringify(slash(h.script))}, "--codex-mcp"]\n`;
    write(
      file,
      `[tui]\nstatus_line_provider = { server = "agents-statusline", tool = "statusline" }\n\n${server}\n[features]\ntui_extensions_statusline = true\n`,
    );
    assert.match(run(h), /Codex CLI: ok/);

    write(file, server);
    const report = run(h);
    assert.match(report, /Codex CLI: needs attention/);
    assert.match(report, /choose Agent Statusline in \/statusline/);
    assert.match(report, /enable Custom status line in \/experimental/);

    const old = '[mcp_servers.agents-statusline]\ncommand = "node"\nargs = ["C:/old/statusline.mjs", "--codex-mcp"]\nenabled = false\n';
    write(file, old);
    const stale = run(h);
    assert.match(stale, /codex mcp remove agents-statusline/);
    assert.match(stale, /disabled in Codex/);
    assert.equal(fs.readFileSync(file, 'utf8'), old);

    write(file, 'model = "x"\n');
    assert.match(run(h), /Codex CLI: not configured/);
  });

  it('names the agent CLIs it does not support', () => {
    const h = setup();
    fs.writeFileSync(path.join(h.bin, 'gemini'), '');
    fs.writeFileSync(path.join(h.bin, 'opencode'), '');
    assert.match(run(h, { platform: 'linux' }), /Also found, not supported by the status line: gemini, opencode/);
  });

  it('runs from the command line against the home folder', () => {
    const h = setup();
    claudeOk(h);
    write(path.join(h.home, '.claude', 'settings.json'), { statusLine: { type: 'command', command: `node "${slash(script)}"` } });
    const base = Object.fromEntries(Object.entries(withoutOrca()).filter(([k]) => !/^(path|home|userprofile)$/i.test(k)));
    const env = { ...base, HOME: h.home, USERPROFILE: h.home, PATH: h.bin, STATUSLINE_NO_UPDATE_CHECK: '1' };
    delete env.CLAUDE_CONFIG_DIR;
    delete env.CODEX_HOME;
    delete env.COPILOT_HOME;
    const r = spawnSync(process.execPath, [script, '--doctor', '--dry-run'], { encoding: 'utf8', env });
    assert.equal(r.status, 0);
    assert.match(r.stdout, /^Configuration check \(dry run, nothing changed\):\n- Claude Code \(~\/\.claude\): needs attention/);
  });
});
