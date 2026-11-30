#!/usr/bin/env node
// version: 2.1.0
//
// A status line for coding agents that answers five questions at a glance:
//
//   whose budget        👤 account                    -> shown first, kept longest
//   where am I          📁 project   🌿 branch        -> am I working in the right place?
//   with what           🤖 model · effort · advisor   -> the levers that decide consumption
//   what does it cost   🧠 context   ❄ cold cache     -> how heavy is the next message?
//   what is left        🟢 5h · 7d                    -> can I push harder or should I slow down?
//
// Two rules shape everything below. Every segment must lead to a decision, or it is not
// shown. And colour means "look here": in normal conditions the line is almost entirely
// grey, so anything that lights up deserves attention.
//
// Claude Code pipes a JSON document on stdin and shows the first line printed on stdout.
// https://code.claude.com/docs/en/statusline

import { execFileSync, spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const RESET = '\x1b[0m';
const DIM = '\x1b[2m';
const YELLOW = '\x1b[33m';
const RED = '\x1b[31m';
const dim = s => `${DIM}${s}${RESET}`;
const paint = (color, s) => (color ? `${color}${s}${RESET}` : s);
function lineText(value) {
  if (typeof value !== 'string') return '';
  const clean = value.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/[\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]/g, ' ')
    .replace(/[\ud800-\udfff]/gu, '\ufffd')
    .trim();
  // Codex rejects isolated surrogates in the resource JSON. Count whole code points.
  return clean.match(/^.{0,512}/u)[0];
}

// ---- formatting ---------------------------------------------------------------------------

export const formatTokens = n =>
  n >= 1e6 ? `${+(n / 1e6).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : `${n}`;

export const formatDuration = ms => {
  const m = Math.max(0, Math.round(ms / 60000));
  if (m >= 1440) return `${Math.floor(m / 1440)}d${Math.floor((m % 1440) / 60)}h`;
  return m >= 60 ? `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}m` : `${m}m`;
};

// resets_at has been seen as epoch seconds; ISO strings and milliseconds are accepted too,
// so a change of format degrades to a slightly wrong countdown rather than a crash
const toMs = v => {
  if (v == null) return NaN;
  return typeof v === 'number' ? (v > 1e12 ? v : v * 1000) : Date.parse(v);
};

// Visible width in terminal columns, needed to fit the line into COLUMNS: ANSI sequences
// take no space, emoji take two, and the emoji variation selector takes none but turns the
// character before it into a two-column emoji.
const VS16 = String.fromCodePoint(0xfe0f);
export const visibleWidth = s => {
  const cps = [...s.replace(/\x1b\[[0-9;]*m/g, '')];
  let w = 0;
  for (let i = 0; i < cps.length; i++) {
    const c = cps[i];
    if (c === VS16 || /\p{Mn}/u.test(c)) continue;
    w += /\p{Emoji_Presentation}/u.test(c) || cps[i + 1] === VS16 ? 2 : 1;
  }
  return w;
};

// Cuts plain text (never a string with ANSI codes) to at most max columns, marking the cut
// with "…". With middle, the end is kept too: branch names differ mostly in their tail.
export const truncate = (text, max, middle = false) => {
  if (visibleWidth(text) <= max) return text;
  const chars = [...text];
  const take = (list, cols) => {
    const out = [];
    for (const c of list) {
      if (visibleWidth(out.join('') + c) > cols) break;
      out.push(c);
    }
    return out;
  };
  if (!middle) return take(chars, max - 1).join('') + '…';
  const head = take(chars, Math.ceil((max - 1) / 2));
  const tail = take([...chars].reverse(), max - 1 - visibleWidth(head.join(''))).reverse();
  return head.join('') + '…' + tail.join('');
};

// ---- sources ------------------------------------------------------------------------------

// The active profile. transcript_path always lives in <profile>/projects/<slug>/<id>.jsonl,
// which makes it the most reliable clue: CLAUDE_CONFIG_DIR does not always reach the
// status line process.
export function profileDir(data) {
  const tp = data.transcript_path;
  if (tp) {
    const projects = path.dirname(path.dirname(tp));
    if (path.basename(projects) === 'projects') return path.dirname(projects);
  }
  return process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
}

// The account signed in to a profile. An alternative profile keeps .claude.json INSIDE its
// folder; the default one keeps it in the home directory, next to .claude/. The file is
// ~70 KB but parsing it takes under a millisecond, so it is read on every render: no cache
// to go stale, and a /login shows up immediately.
export function accountEmail(profile) {
  for (const p of [path.join(profile, '.claude.json'), `${profile}.json`, path.join(os.homedir(), '.claude.json')]) {
    try {
      return JSON.parse(fs.readFileSync(p, 'utf8')).oauthAccount?.emailAddress || '';
    } catch {}
  }
  return '';
}

// The advisor model, if one is set. Claude Code does not put it in the status line input,
// so it is read from the settings files, the most specific first: project local, project,
// then the profile. A per-session `--advisor` flag leaves no trace there and cannot be seen.
export function advisorModel(profile, dir) {
  const out = [];
  for (let d = dir; d; d = path.dirname(d)) {
    out.push(path.join(d, '.claude', 'settings.local.json'), path.join(d, '.claude', 'settings.json'));
    if (path.dirname(d) === d) break;
  }
  for (const p of [...out, path.join(profile, 'settings.json')]) {
    try {
      const v = JSON.parse(fs.readFileSync(p, 'utf8')).advisorModel;
      if (typeof v === 'string') return v;
    } catch {}
  }
  return '';
}

// An operation left half-way (rebase, merge, ...), read straight from the .git folder
// rather than through a second git process. In a worktree .git is a "gitdir: ..." file.
function gitOperation(dir) {
  for (let d = dir; ; d = path.dirname(d)) {
    const g = path.join(d, '.git');
    let gitDir = null;
    try {
      if (fs.statSync(g).isDirectory()) gitDir = g;
      else gitDir = path.resolve(d, fs.readFileSync(g, 'utf8').match(/gitdir:\s*(.+)/)[1].trim());
    } catch {}
    if (gitDir) {
      const has = f => fs.existsSync(path.join(gitDir, f));
      if (has('rebase-merge') || has('rebase-apply')) return 'REBASE';
      if (has('MERGE_HEAD')) return 'MERGE';
      if (has('CHERRY_PICK_HEAD')) return 'PICK';
      if (has('REVERT_HEAD')) return 'REVERT';
      if (has('BISECT_LOG')) return 'BISECT';
      return '';
    }
    if (path.dirname(d) === d) return '';
  }
}

// Parses `git status --porcelain --branch` (format v1).
export function parseGitStatus(out) {
  const [header = '', ...files] = out.split('\n').filter(Boolean);
  if (!header.startsWith('## ')) return null;
  const spec = header.slice(3).replace(/^No commits yet on /, '');
  const branch = spec.split(/\.\.\.| /)[0];
  return {
    branch: branch === 'HEAD' ? 'detached' : branch,
    ahead: Number(spec.match(/ahead (\d+)/)?.[1] || 0),
    behind: Number(spec.match(/behind (\d+)/)?.[1] || 0),
    gone: spec.includes('[gone]'),
    changes: files.length,
    conflicts: files.filter(l => /^(U.|.U|AA|DD)/.test(l)).length,
  };
}

// --no-optional-locks: without it git status takes index.lock, which can make a git
// command started at the same moment (by you or by Claude) fail.
export function gitInfo(dir, timeout = 1500) {
  let out;
  try {
    out = execFileSync('git', ['--no-optional-locks', 'status', '--porcelain', '--branch'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      cwd: dir,
      env: { ...process.env, LC_ALL: 'C' },
      timeout,
      windowsHide: true,
    });
  } catch {
    return null;
  }
  const info = parseGitStatus(out);
  return info && { ...info, op: gitOperation(dir) };
}

// ---- segments -----------------------------------------------------------------------------
// Each returns { prio, forms } or nothing: forms go from the full text to the most compact
// one that still says something. See fit() for how prio and forms are used. A compact form
// keeps the warnings: red and yellow, ⚡ and ❄ stay until the segment itself goes (of
// several git alarms, the first one).

function segProject(data) {
  const dir = data.workspace?.current_dir || data.cwd || '';
  const projectDir = data.workspace?.project_dir || dir;
  const base = lineText(data.workspace?.repo?.name || path.basename(projectDir) || projectDir) || '?';
  const rel = path.relative(projectDir, dir);
  let where = base;
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
    const parts = rel.split(/[\\/]/);
    where += '/' + lineText(parts.length > 2 ? `${parts[0]}/…/${parts.at(-1)}` : parts.join('/'));
  } else if (rel) {
    where = lineText(path.basename(dir)); // outside the project
  }
  const extra = data.workspace?.added_dirs?.length;
  return {
    prio: 100,
    forms: [`📁 ${where}${extra ? dim(` +${extra}`) : ''}`, `📁 ${base}`, `📁 ${truncate(base, 12)}`],
  };
}

function segBranch(g, worktree) {
  if (!g) return;
  const branch = lineText(g.branch);
  worktree = lineText(worktree);
  // in a worktree the same repository is open in several folders: the name says which
  const name = (branch, wt) => `🌿 ${branch}${worktree ? ` 🌳 ${wt}` : ''}`;
  // Pending changes and ahead/behind are the normal state of work, so they stay grey.
  // Red is kept for what blocks you: conflicts, an operation left half-way, a lost upstream.
  const alarm = [g.op, g.conflicts && `!${g.conflicts}`, g.gone && 'upstream gone'].filter(Boolean);
  const sync = `${g.ahead ? `↑${g.ahead}` : ''}${g.behind ? `↓${g.behind}` : ''}`;
  const state = [g.changes && `*${g.changes}`, sync].filter(Boolean).join(' ');
  const alarmAll = alarm.length ? ' ' + paint(RED, alarm.join(' ')) : '';
  const alarmFirst = alarm.length ? ' ' + paint(RED, alarm[0]) : '';
  const full = name(branch, worktree);
  return {
    prio: 85,
    forms: [
      `${full}${state ? ' ' + dim(state) : ''}${alarmAll}`,
      `${full}${alarmAll}`,
      `${full}${alarmFirst}`,
      name(truncate(branch, 18, true), truncate(worktree, 10, true)) + alarmFirst,
      name(truncate(branch, 10, true), truncate(worktree, 6, true)) + alarmFirst,
    ],
  };
}

function segEngine(data, advisor) {
  const model = lineText(data.model?.display_name || data.model?.id) || '?';
  const extras = [
    data.effort?.level,
    advisor && `advisor ${advisor}`,
    data.thinking?.enabled === false && 'no-think',
    data.output_style?.name && data.output_style.name !== 'default' && data.output_style.name,
  ].map(lineText).filter(Boolean);
  // fast mode costs more: the only engine setting that earns a colour
  const fast = data.fast_mode ? ' ' + paint(YELLOW, '⚡') : '';
  const withExtras = list => `🤖 ${model}${fast}${list.length ? dim(' · ' + list.join(' · ')) : ''}`;
  // the effort is the lever you touch most often, so it is the last extra to go;
  // then the version number of the model, which rarely changes during a session
  return {
    prio: 95,
    forms: [
      withExtras(extras),
      withExtras(extras.slice(0, data.effort?.level ? 1 : 0)),
      `🤖 ${model}${fast}`,
      `🤖 ${model.split(' ')[0]}${fast}`,
    ],
  };
}

function segContext(data) {
  const cw = data.context_window || {};
  const pct = cw.used_percentage;
  if (!Number.isFinite(pct) && !Number.isFinite(cw.used_tokens)) return;
  const u = cw.current_usage;
  const tokens = Number.isFinite(cw.used_tokens) ? cw.used_tokens : (u
    ? (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0)
    : null);
  // Past 200k tokens every message is heavy (and long-context pricing applies); past 70%
  // auto-compact is getting close. Those are the moments to consider /compact or /clear.
  // With a 1M window the percentage alone would stay green long after the first point.
  const color = pct >= 90 ? RED : pct >= 70 || tokens >= 200000 ? YELLOW : '';
  const pctText = Number.isFinite(pct) ? `${Math.floor(pct)}%` : '';
  const size = tokens != null ? paint(color, formatTokens(tokens)) + (pctText ? ` ${dim(pctText)}` : '') : paint(color, pctText);

  // A cold cache means the next message resends the whole context at full price. Worth
  // knowing only when the context is big: that is when /clear beats carrying on.
  const pc = data.prompt_cache;
  const cold = pc?.caching_observed && pc.warm === false && pc.recache_tokens_if_cold >= 50000;
  return {
    prio: 90,
    forms: [
      `🧠 ${size}${cold ? ' ' + paint(YELLOW, `❄ ${formatTokens(pc.recache_tokens_if_cold)}`) : ''}`,
      `🧠 ${size}${cold ? ' ' + paint(YELLOW, '❄') : ''}`,
      `🧠 ${pctText ? paint(color, pctText) : size}${cold ? ' ' + paint(YELLOW, '❄') : ''}`,
    ],
  };
}

const FIVE_HOURS = 5 * 3600e3;
const WEEK = 7 * 24 * 3600e3;

function claudeWindows(rateLimits) {
  return [
    { label: '5h', duration: FIVE_HOURS, used: rateLimits?.five_hour?.used_percentage, reset: rateLimits?.five_hour?.resets_at },
    { label: '7d', duration: WEEK, used: rateLimits?.seven_day?.used_percentage, reset: rateLimits?.seven_day?.resets_at },
  ];
}

export function assessWindows(rateLimits, now = Date.now()) {
  return assessUsage(claudeWindows(rateLimits), now);
}

// On a subscription the real budget is the rate-limit windows. For each one, estimate where
// usage will be at reset if the current pace holds: the window started at resets_at minus
// its length, so projection = used / fraction elapsed.
//   risk < 70   green   you can push harder
//   risk < 100  yellow  keep going like this
//   risk >= 100 red     slow down: at this pace the budget runs out before the reset
function assessUsage(windows, now) {
  return windows
    .filter(w => Number.isFinite(w.used) && w.used >= 0)
    .map(w => {
      const end = toMs(w.reset);
      // an expired window is empty: the next message opens a new one
      const expired = Number.isFinite(end) && end <= now;
      const used = expired ? 0 : w.used;
      let projection = null;
      if (w.duration > 0 && Number.isFinite(end) && !expired) {
        const elapsed = (now - (end - w.duration)) / w.duration;
        // in the first 10% of a window the projection swings too much to mean anything
        if (elapsed >= 0.1 && elapsed < 1) projection = used / elapsed;
      }
      // without a projection, judge on current usage with a more cautious threshold
      const risk = projection ?? used * 1.25;
      const light = risk >= 100 ? 'red' : risk >= 70 ? 'yellow' : 'green';
      return { label: w.label, used, projection, risk, light, resetsInMs: Number.isFinite(end) && !expired ? end - now : null };
    });
}

function segBudget(data, now) {
  const windows = assessUsage(data.usageWindows, now);
  if (!windows.length) {
    if (data.sessionSpend) return { prio: 98, forms: [`💰 ${data.sessionSpend}`] };
    const cost = data.cost?.total_cost_usd;
    return Number.isFinite(cost) ? { prio: 98, forms: [`💰 ${data.cost.estimated ? '~' : ''}$${cost.toFixed(2)}`] } : undefined;
  }
  const COLOR = { green: '', yellow: YELLOW, red: RED };
  const LIGHT = { green: '🟢', yellow: '🟡', red: '🔴' };
  const worst = windows.reduce((a, b) => (a.risk >= b.risk ? a : b));
  const show = (w, withReset) => {
    const c = COLOR[w.light];
    const proj = w.projection != null ? dim('→') + paint(c, `${Math.min(999, Math.round(w.projection))}%`) : '';
    const reset = withReset && w.resetsInMs != null ? dim(` (${formatDuration(w.resetsInMs)})`) : '';
    return `${dim(w.label)} ${paint(c, `${Math.round(w.used)}%`)}${proj}${reset}`;
  };
  const line = (list, withReset) => `${LIGHT[worst.light]} ${list.map(w => show(w, withReset)).join(dim(' · '))}`;
  // both windows for as long as they fit, then the one that decides the light
  return {
    prio: 98,
    forms: [line(windows, true), line(windows, false), line([worst], true), line([worst], false)],
  };
}

// Whose budget is being spent, shown first. With several profiles open in different windows
// this is the only way to tell them apart; the part before the @ is enough.
function segAccount(profile, email) {
  const name = lineText(path.basename(profile));
  const standard = !name || name === '.claude';
  const id = [lineText(email).split('@')[0], standard ? '' : name].filter(Boolean).join(' · ');
  if (!id) return;
  // in a profile name only what follows ".claude" tells it from the others
  const short = standard ? id : name;
  const tiny = standard ? truncate(id, 8) : truncate(name.replace(/^\.claude[-_.]?/, '') || name, 8, true);
  return { prio: 97, forms: [`👤 ${dim(id)}`, `👤 ${dim(short)}`, `👤 ${dim(tiny)}`] };
}

function segSession(name) {
  name = lineText(name);
  if (!name) return;
  return { prio: 60, forms: [`🔖 ${name}`, `🔖 ${truncate(name, 14)}`, `🔖 ${truncate(name, 9)}`] };
}

// A newer release, with the command that installs it. The most dispensable segment: it
// shortens first and goes before anything else does.
function segUpdate(latest, claude) {
  if (!latest) return;
  const version = `🆕 ${dim(`v${latest}`)}`;
  const forms = claude ? [`🆕 ${dim(`v${latest} /statusline-update`)}`, version, '🆕'] : [version, '🆕'];
  return { prio: 30, forms };
}

// ---- updates ------------------------------------------------------------------------------

const REPO = 'hybrid2102/agents-statusline';
const SELF = fileURLToPath(import.meta.url);
const CHECK_EVERY_MS = 24 * 3600e3;
const NO_CHECK_ENV = 'STATUSLINE_NO_UPDATE_CHECK';

export const parseVersion = text => text.match(/^\/\/ version: (\d+\.\d+\.\d+)$/m)?.[1] ?? null;

export const isNewer = (a, b) => {
  const [x, y] = [a, b].map(v => v.split('.').map(Number));
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
};

// The changelog sections of the releases after `current`, newest first, so that an update
// can say what it brings.
export function changesSince(changelog, current) {
  return changelog
    .split(/^(?=## \[)/m)
    .filter(s => {
      const v = s.match(/^## \[(\d+\.\d+\.\d+)\]/)?.[1];
      return v && (!current || isNewer(v, current));
    })
    .map(s => s.trim())
    .join('\n\n');
}

// The result of the last check lives next to the script, so every profile shares it.
const cacheFile = file => path.join(path.dirname(file), 'statusline-update.json');
const readCache = file => {
  try {
    return JSON.parse(fs.readFileSync(cacheFile(file), 'utf8'));
  } catch {
    return {};
  }
};
const writeCache = (file, cache) => fs.writeFileSync(cacheFile(file), JSON.stringify(cache) + '\n');

// The version a render should advertise, or null. The status line must never wait for the
// network, so at most once a day it starts a detached `--check-update` and shows what the
// previous check found. checkedAt is written before the check starts: renders arrive
// every few hundred milliseconds, and each would otherwise start its own.
export function updateAvailable(now, { file = SELF, start = startCheck } = {}) {
  if (process.env[NO_CHECK_ENV]) return null;
  const cache = readCache(file);
  if (!(cache.checkedAt <= now && now - cache.checkedAt < CHECK_EVERY_MS)) {
    try {
      writeCache(file, { ...cache, checkedAt: now });
      start(file);
    } catch {}
  }
  if (!cache.latest) return null;
  let current;
  try {
    current = parseVersion(fs.readFileSync(file, 'utf8'));
  } catch {}
  return current && isNewer(cache.latest, current) ? cache.latest : null;
}

function startCheck(file) {
  spawn(process.execPath, [file, '--check-update'], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
}

async function download(get, url, what) {
  const res = await get(url, {
    headers: { 'User-Agent': 'agents-statusline', Accept: 'application/vnd.github+json' },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`could not download ${what} (HTTP ${res.status})`);
  return Buffer.from(await res.arrayBuffer());
}

async function latestRelease(get) {
  const json = JSON.parse(await download(get, `https://api.github.com/repos/${REPO}/releases/latest`, 'the release list'));
  const version = String(json.tag_name || '').match(/^v(\d+\.\d+\.\d+)$/)?.[1];
  if (!version) throw new Error(`unexpected latest release "${json.tag_name}"`);
  return { tag: json.tag_name, version };
}

export async function checkForUpdate({ get = fetch, file = SELF, now = Date.now() } = {}) {
  const { version } = await latestRelease(get);
  writeCache(file, { checkedAt: now, latest: version });
  return version;
}

// A script that does not run must never replace one that does: the candidate renders a
// sample input before it goes in.
function smokeTest(candidate) {
  const r = spawnSync(process.execPath, [candidate], {
    input: '{"model":{"display_name":"update-check"}}',
    encoding: 'utf8',
    env: { ...process.env, [NO_CHECK_ENV]: '1' },
    timeout: 10000,
    windowsHide: true,
  });
  if (!r.stdout?.includes('update-check')) throw new Error(`the new version does not run: ${(r.stderr || '').trim() || 'no output'}`);
}

// Replaces this script with the latest release, after checking it against the release's
// SHA256SUMS.txt, its own version line and a test run. Returns a report for the user.
export async function selfUpdate({ get = fetch, file = SELF, test = smokeTest, now = Date.now() } = {}) {
  const current = parseVersion(fs.readFileSync(file, 'utf8'));
  const release = await latestRelease(get);
  writeCache(file, { checkedAt: now, latest: release.version });
  if (current && !isNewer(release.version, current)) {
    return current === release.version
      ? `The status line is up to date (version ${current}).`
      : `The installed status line (${current}) is newer than the latest release (${release.version}); left unchanged.`;
  }

  const base = `https://github.com/${REPO}/releases/download/${release.tag}/`;
  const [script, sums] = await Promise.all([
    download(get, base + 'statusline.mjs', 'statusline.mjs'),
    download(get, base + 'SHA256SUMS.txt', 'SHA256SUMS.txt'),
  ]);
  const expected = sums.toString('utf8').match(/^([0-9a-f]{64}) +statusline\.mjs$/m)?.[1];
  if (!expected) throw new Error('SHA256SUMS.txt has no line for statusline.mjs');
  if (crypto.createHash('sha256').update(script).digest('hex') !== expected) {
    throw new Error('the download does not match SHA256SUMS.txt');
  }
  if (parseVersion(script.toString('utf8')) !== release.version) {
    throw new Error(`the downloaded script does not say version ${release.version}`);
  }

  // .mjs, or node would read the candidate as CommonJS and reject its imports
  const candidate = path.join(path.dirname(file), 'statusline.new.mjs');
  fs.writeFileSync(candidate, script);
  try {
    test(candidate);
    const backup = `${file}.bak-${current || 'unversioned'}`;
    fs.copyFileSync(file, backup);
    // On Windows a render reading the file at that instant makes the rename fail
    for (let attempt = 1; ; attempt++) {
      try {
        fs.renameSync(candidate, file);
        break;
      } catch (err) {
        if (attempt === 5) throw err;
        await new Promise(r => setTimeout(r, 200));
      }
    }
    let changes = '';
    try {
      const log = await download(get, `https://raw.githubusercontent.com/${REPO}/${release.tag}/CHANGELOG.md`, 'the changelog');
      changes = changesSince(log.toString('utf8'), current);
    } catch {}
    return [
      `Updated the status line from ${current || 'an unversioned copy'} to ${release.version}. ` +
        `The previous version is saved as ${path.basename(backup)}; the new one shows from the next refresh.`,
      changes || `What changed: https://github.com/${REPO}/blob/main/CHANGELOG.md`,
    ].join('\n\n');
  } finally {
    fs.rmSync(candidate, { force: true });
  }
}

// ---- configuration check ------------------------------------------------------------------

// Every CLI runs this one file, so an update reaches all of them; what can fall behind is
// each CLI's own configuration, e.g. a command format a later release changed. --doctor
// checks every CLI that already points at the status line and repairs, with a backup,
// only the statusLine command and the /statusline-update skill. It never configures a CLI
// from scratch and never turns anything on or off: the rest is reported for the user.

const UPDATE_PROMPT =
  "Above is the report of the status line's self-update, followed by a check of each CLI's configuration. " +
  'Tell the user in one or two sentences whether it was updated, and from which version to which. ' +
  'If it lists changes, summarize them in a few bullet points. ' +
  'Then report the configuration check: name the CLIs that are fine in one line, and list what was repaired ' +
  'and what the user still has to do. Run no other command.';

// Antigravity CLI on Windows runs statusLine.command through cmd /c, which cannot take a
// quoted path, nor an unquoted one with these characters.
const CMD_UNSAFE = /[\s&^%!()]/;

const slashes = p => p.replace(/\\/g, '/');

// The command the installer writes for this script and CLI, or null when no command can
// work (Antigravity on Windows with an unsafe path; the installer then uses an 8.3 path).
export function expectedCommand(script, provider, platform = process.platform) {
  const p = slashes(script);
  let cmd;
  if (platform !== 'win32') cmd = `node '${p.replace(/'/g, `'\\''`)}'`;
  else if (provider === 'antigravity') cmd = CMD_UNSAFE.test(p) ? null : `node ${p}`;
  else cmd = `node "${p}"`;
  return cmd && (provider === 'claude' ? cmd : `${cmd} --provider ${provider}`);
}

// node <script> <args>, with the script path double-, single- or not quoted. null when
// the command does not run a statusline.mjs with node.
export function parseCommand(command) {
  const m = String(command).match(
    /^\s*(?:"[^"]*\bnode(?:\.exe)?"|\S*\bnode(?:\.exe)?)\s+(?:"([^"]*)"|'((?:[^']|'\\'')*)'|(\S+))\s*(.*)$/i,
  );
  if (!m) return null;
  const file = m[1] ?? m[2]?.replace(/'\\''/g, "'") ?? m[3];
  if (path.basename(slashes(file)).toLowerCase() !== 'statusline.mjs') return null;
  return { file, quoted: m[3] === undefined, rest: m[4].trim() };
}

function samePath(a, b, platform) {
  try {
    const [x, y] = [a, b].map(p => fs.realpathSync(p));
    return platform === 'win32' ? x.toLowerCase() === y.toLowerCase() : x === y;
  } catch {
    return false;
  }
}

// Only a command whose script no longer exists may be pointed at this one. A script that
// exists is left alone even when it is a copy of this one: the check may be running from
// a download, a test or a working copy, and must never take over a working setup.
const isGone = file => !fs.existsSync(file);

function onPath(name, env, platform) {
  const dirs = String(env.PATH ?? env.Path ?? '').split(path.delimiter).filter(Boolean);
  const exts = platform === 'win32' ? String(env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean) : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      try {
        if (fs.statSync(path.join(dir, name + ext.toLowerCase())).isFile()) return true;
      } catch {}
    }
  }
  return false;
}

function backupOf(file, now) {
  const p = n => String(n).padStart(2, '0');
  const base = `${file}.bak-${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`;
  for (let suffix = 0; ; suffix++) {
    const backup = suffix ? `${base}-${suffix}` : base;
    try {
      fs.copyFileSync(file, backup, fs.constants.COPYFILE_EXCL);
      return backup;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
  }
}

const readText = file => {
  const text = fs.readFileSync(file, 'utf8');
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
};

// statusLine in a settings.json (Claude Code, Copilot, Antigravity).
// state: missing | none | foreign | ok | fixed | problem
function checkStatusLine(file, provider, o) {
  const notes = [];
  let text, settings;
  try {
    text = readText(file);
  } catch (err) {
    if (err.code === 'ENOENT') return { state: 'missing', notes };
    return { state: 'problem', notes: [`cannot read ${o.show(file)}: ${err.message}`] };
  }
  try {
    settings = text.trim() ? JSON.parse(text) : {};
  } catch {
    return { state: 'problem', notes: [`${o.show(file)} is not valid JSON; left untouched`] };
  }
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
    return { state: 'problem', notes: [`${o.show(file)} is not a JSON object; left untouched`] };
  }
  const sl = settings.statusLine;
  if (!sl || typeof sl !== 'object' || Array.isArray(sl) || typeof sl.command !== 'string') return { state: 'none', notes };
  const cmd = parseCommand(sl.command);
  if (!cmd) return { state: 'foreign', notes };
  if (provider === 'antigravity' && sl.enabled === false) notes.push('the status line is turned off: run /statusline enable in agy');

  const target = cmd.file.replace(/^~(?=[\\/])/, o.home);
  const rest = provider === 'claude' ? '' : `--provider ${provider}`;
  const works =
    sl.type === 'command' &&
    cmd.rest === rest &&
    samePath(target, o.script, o.platform) &&
    !(provider === 'antigravity' && o.platform === 'win32' && cmd.quoted);
  if (works) return { state: 'ok', notes };

  const command = expectedCommand(o.script, provider, o.platform);
  if (!command) {
    notes.unshift(`the command cannot be repaired automatically because the script path contains spaces or special characters; run the installer with -ScriptDir set to a simple path`);
    return { state: 'problem', notes };
  }
  if (!samePath(target, o.script, o.platform) && !isGone(target)) {
    notes.unshift(`statusLine runs another statusline.mjs (${cmd.file}), not this one (${slashes(o.script)}); left untouched`);
    return { state: 'problem', notes };
  }
  if (!o.fix) {
    notes.unshift(`statusLine.command should be: ${command}`);
    return { state: 'problem', notes };
  }
  const backup = backupOf(fs.realpathSync(file), o.now);
  settings.statusLine = { ...sl, type: 'command', command };
  fs.writeFileSync(file, JSON.stringify(settings, null, 2) + '\n');
  notes.unshift(`repaired statusLine.command (was: ${sl.command}; backup: ${path.basename(backup)})`);
  return { state: 'fixed', notes };
}

export function updateSkill(command) {
  const update = `${command} --update`;
  return [
    '---',
    'name: statusline-update',
    'description: Update the Claude Code status line to its latest release',
    'disable-model-invocation: true',
    `allowed-tools: Bash(${update}) PowerShell(${update})`,
    '---',
    '',
    `!\`${update}\``,
    '',
    UPDATE_PROMPT,
  ].join('\n');
}

// The /statusline-update skill of a Claude profile: created when missing, rewritten when
// it is an older version of ours, reported when it was written by hand.
function checkSkill(dir, o) {
  const skillDir = path.join(dir, 'skills', 'statusline-update');
  const file = path.join(skillDir, 'SKILL.md');
  const want = updateSkill(expectedCommand(o.script, 'claude', o.platform) ?? '');
  let have = null;
  try {
    have = readText(file).replace(/\r\n/g, '\n');
  } catch {}
  if (have === want) return null;
  if (have !== null && !(/^name: statusline-update$/m.test(have) && have.includes('statusline.mjs'))) {
    return { fixed: false, note: `${o.show(file)} was written by hand; left untouched` };
  }
  const runs = have && parseCommand(have.match(/^!`(.*?)\s+--update`$/m)?.[1] ?? '');
  if (runs) {
    const target = runs.file.replace(/^~(?=[\\/])/, o.home);
    if (!samePath(target, o.script, o.platform) && !isGone(target)) {
      return { fixed: false, note: `/statusline-update runs another statusline.mjs (${runs.file}); left untouched` };
    }
  }
  if (!o.fix) return { fixed: false, note: `/statusline-update ${have === null ? 'is missing' : 'is out of date'}` };
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(file, want);
  // skills/ is often a link into a repository: say where the file really is
  const real = fs.realpathSync(file);
  const resolved = path.resolve(file);
  const linked = o.platform === 'win32' ? real.toLowerCase() !== resolved.toLowerCase() : real !== resolved;
  const where = linked ? ` (it lives in ${o.show(real)})` : '';
  return { fixed: true, note: `${have === null ? 'installed' : 'updated'} /statusline-update${where}` };
}

function claudeProfiles(o) {
  const dirs = [];
  if (o.env.CLAUDE_CONFIG_DIR) dirs.push(path.resolve(o.env.CLAUDE_CONFIG_DIR));
  try {
    for (const name of fs.readdirSync(o.home).sort()) {
      if (name.startsWith('.claude')) dirs.push(path.join(o.home, name));
    }
  } catch {}
  // profiles often share settings.json or skills/ through links: check each file once
  const groups = new Map();
  for (const dir of dirs) {
    const settings = path.join(dir, 'settings.json');
    let key;
    try {
      if (!fs.statSync(dir).isDirectory()) continue;
      key = fs.realpathSync(settings);
    } catch {
      continue;
    }
    if (o.platform === 'win32') key = key.toLowerCase();
    const group = groups.get(key) ?? { dirs: [], settings };
    if (!group.dirs.includes(dir)) group.dirs.push(dir);
    groups.set(key, group);
  }
  return [...groups.values()];
}

function checkCodex(o) {
  const dir = o.env.CODEX_HOME || path.join(o.home, '.codex');
  const file = path.join(dir, 'config.toml');
  let text;
  try {
    text = readText(file);
  } catch {
    if (!fs.existsSync(dir) && !onPath('codex', o.env, o.platform)) return null;
    return { state: 'none', notes: [] };
  }
  const section = text.match(/^\[mcp_servers\.(?:"agents-statusline"|agents-statusline)\][^\S\n]*\n((?:(?!\[).*\n?)*)/m);
  if (!section) return { state: 'none', notes: [] };
  const body = section[1];
  const notes = [];
  let args = null;
  try {
    args = JSON.parse(body.match(/^\s*args\s*=\s*(\[.*\])\s*$/m)?.[1] ?? 'null');
  } catch {}
  const command = body.match(/^\s*command\s*=\s*"([^"]*)"/m)?.[1];
  if (!/^node(\.exe)?$/i.test(path.basename(command ?? '')) || !Array.isArray(args) || args.length !== 2 || args[1] !== '--codex-mcp') {
    notes.push('the agents-statusline MCP server has an unexpected configuration; left untouched');
  } else if (!samePath(String(args[0]), o.script, o.platform)) {
    notes.push(
      `the MCP server runs ${args[0]}, not ${slashes(o.script)}: run \`codex mcp remove agents-statusline\`, then the installer with -Provider Codex`,
    );
  }
  if (/^\s*enabled\s*=\s*false\s*$/m.test(body)) notes.push('the MCP server is disabled in Codex');
  if (!/^\s*status_line_provider\s*=.*["']agents-statusline["']/m.test(text)) {
    notes.push('not selected yet: choose Agent Statusline in /statusline');
  }
  if (!/^\s*tui_extensions_statusline\s*=\s*true\s*$/m.test(text)) {
    notes.push('enable Custom status line in /experimental, then restart Codex');
  }
  return { state: notes.length ? 'problem' : 'ok', notes };
}

const UNSUPPORTED = ['gemini', 'opencode', 'cursor-agent', 'qwen', 'amp', 'crush', 'goose', 'aider', 'kiro-cli', 'droid', 'kimi'];

// Checks, and with fix repairs, the configuration of every CLI that uses this script.
// Returns a plain-text report.
export function doctor({
  home = os.homedir(),
  env = process.env,
  platform = process.platform,
  script = SELF,
  fix = true,
  now = new Date(),
} = {}) {
  const show = p => {
    const rel = path.relative(home, p);
    return slashes(rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? `~/${rel}` : p);
  };
  const o = { home, env, platform, script, fix, now, show };
  const lines = [];
  const report = (label, state, notes, restart) => {
    const head = {
      ok: 'ok',
      fixed: `repaired${restart ? `; restart ${restart} to apply` : ''}`,
      problem: 'needs attention',
      none: 'not configured (run the installer to add it)',
      foreign: 'uses another status line; left untouched',
    }[state];
    lines.push(`- ${label}: ${head}`, ...notes.map(n => `  - ${n}`));
  };
  const attempt = (label, check) => {
    try {
      check();
    } catch (err) {
      lines.push(`- ${label}: the check failed: ${err.message}`);
    }
  };

  for (const group of claudeProfiles(o)) {
    const label = `Claude Code (${group.dirs.map(show).join(', ')})`;
    attempt(label, () => {
      const r = checkStatusLine(group.settings, 'claude', o);
      if (r.state === 'missing') return;
      if (r.state === 'ok' || r.state === 'fixed') {
        const seen = new Set();
        for (const dir of group.dirs) {
          let key = path.join(dir, 'skills');
          try {
            key = fs.realpathSync(key);
          } catch {}
          if (seen.has(key)) continue;
          seen.add(key);
          const s = checkSkill(dir, o);
          if (!s) continue;
          r.notes.push(s.note);
          if (s.fixed) r.state = 'fixed';
          else if (r.state === 'ok') r.state = 'problem';
        }
      }
      report(label, r.state, r.notes, null);
    });
  }

  attempt('Codex CLI', () => {
    const r = checkCodex(o);
    if (r) report('Codex CLI', r.state, r.notes, null);
  });

  for (const [label, provider, dir, bin, restart] of [
    ['GitHub Copilot CLI', 'copilot', env.COPILOT_HOME || path.join(home, '.copilot'), 'copilot', 'Copilot CLI'],
    ['Antigravity CLI', 'antigravity', path.join(home, '.gemini', 'antigravity-cli'), 'agy', 'agy'],
  ]) {
    attempt(label, () => {
      if (!fs.existsSync(dir) && !onPath(bin, env, platform)) return;
      const r = checkStatusLine(path.join(dir, 'settings.json'), provider, o);
      report(label, r.state === 'missing' ? 'none' : r.state, r.notes, restart);
    });
  }

  const others = UNSUPPORTED.filter(name => onPath(name, env, platform));
  if (others.length) lines.push(`- Also found, not supported by the status line: ${others.join(', ')}`);

  return [
    `Configuration check${fix ? '' : ' (dry run, nothing changed)'}:`,
    ...(lines.length ? lines : ['- no supported CLI found']),
  ].join('\n');
}

// The check of the script now in place, which after an update is the new version: it
// knows the configuration that version expects.
function doctorOfInstalled() {
  const r = spawnSync(process.execPath, [SELF, '--doctor'], {
    encoding: 'utf8',
    env: { ...process.env, [NO_CHECK_ENV]: '1' },
    timeout: 20000,
    windowsHide: true,
  });
  const out = (r.stdout || '').trim();
  return out || `The configuration check did not run: ${(r.stderr || r.error?.message || 'no output').trim()}`;
}

// ---- layout -------------------------------------------------------------------------------

// Every segment opens with its own emoji, which already marks where it starts: a plain gap
// is enough between segments and leaves " · " as the only mark, used inside a segment.
const GAP = '  ';

// When the line does not fit, compress before giving anything up. Every segment moves one
// form down, least important first, then every segment a second form, and so on: a hidden
// segment costs more than a terse one. Only when all of them are at their most compact are
// segments dropped, least important first, and the budget is the last to go. Finally the
// room a step left over goes back, most important first: a drop can free more than needed.
// Segments may also be given as { prio, text, short }.
export function fit(segs, maxWidth) {
  const live = segs.map(s => {
    const forms = [];
    for (const f of s.forms || [s.text, s.short]) {
      if (f && (!forms.length || visibleWidth(f) < visibleWidth(forms.at(-1)))) forms.push(f);
    }
    return { prio: s.prio, forms, level: 0, shown: true };
  });
  const result = () => live.filter(s => s.shown).map(s => s.forms[s.level]);
  const fits = () => {
    const shown = result();
    return shown.reduce((w, f) => w + visibleWidth(f), 0) + GAP.length * (shown.length - 1) <= maxWidth;
  };
  if (maxWidth <= 0 || fits()) return result();

  const byPrio = [...live].sort((a, b) => a.prio - b.prio);
  const depth = Math.max(...live.map(s => s.forms.length));
  const steps = [];
  for (let level = 1; level < depth; level++) {
    for (const s of byPrio) if (level < s.forms.length) steps.push({ s, level });
  }
  for (const s of byPrio) steps.push({ s, drop: true });

  const done = [];
  for (const step of steps) {
    if (fits()) break;
    if (step.drop && live.filter(s => s.shown).length <= 1) break;
    if (step.drop) step.s.shown = false;
    else step.s.level = step.level;
    done.push(step);
  }
  // give back what still fits, in the reverse order: dropped segments first, at their most
  // compact, even a less important one when a more important one is too wide to return.
  // A compression that cannot be undone also keeps the earlier ones of the same segment,
  // since its level no longer matches theirs.
  for (const step of done.reverse()) {
    const { s } = step;
    if (step.drop) {
      s.shown = true;
      if (!fits()) s.shown = false;
    } else if (s.level === step.level) {
      s.level--;
      if (!fits()) s.level++;
    }
  }
  return result();
}

// ---- provider inputs ----------------------------------------------------------------------

function copilotInput(data) {
  const cw = data.context_window;
  const pct = cw?.current_context_used_percentage ?? cw?.used_percentage;
  const tokens = cw?.current_context_tokens;
  const nanoCredits = data.ai_used?.total_nano_aiu;
  const credits = Number.isFinite(nanoCredits) ? nanoCredits / 1e9 : NaN;
  const requests = data.cost?.total_premium_requests;
  const sessionSpend = Number.isFinite(credits) && credits > 0 ? `${credits < 0.01 ? '<0.01' : Math.round(credits * 100) / 100} AIC`
    : !Number.isFinite(credits) && Number.isFinite(requests) && requests > 0 ? `${formatTokens(requests)} req` : '';
  return {
    cwd: data.cwd,
    model: data.model,
    session_name: data.session_name,
    email: data.username,
    context_window: (Number.isFinite(pct) || tokens > 0) && {
      used_percentage: pct,
      used_tokens: tokens,
      current_usage: cw.current_usage,
    },
    sessionSpend,
    usageWindows: [],
  };
}

function antigravityInput(data, now) {
  const windows = Object.entries(data.quota ?? {}).flatMap(([id, bucket]) => {
    const remaining = bucket?.remaining_fraction;
    if (bucket?.disabled || !Number.isFinite(remaining) || remaining < 0 || remaining > 1) return [];
    const weekly = id.endsWith('-weekly');
    const label = lineText(weekly ? `${id.slice(0, -7)} 7d` : id);
    if (!label) return [];
    const seconds = bucket.reset_in_seconds;
    const reset = bucket.reset_time ?? (seconds > 0 ? (now + seconds * 1000) / 1000 : undefined);
    return [{ label: truncate(label, 22), used: 100 * (1 - remaining), reset, duration: weekly ? WEEK : null }];
  });
  const effort = lineText(data.model?.effort);
  const displayName = lineText(data.model?.display_name || data.model?.id);
  return {
    cwd: data.cwd,
    workspace: data.workspace,
    model: data.model,
    effort: effort && !displayName.toLowerCase().endsWith(`(${effort.toLowerCase()})`) ? { level: effort } : undefined,
    session_name: data.conversation_title,
    email: data.email,
    context_window: data.context_window,
    cost: { total_cost_usd: data.cost?.total_usd, estimated: true },
    usageWindows: windows,
    columns: data.terminal_width,
  };
}

function codexInput(state) {
  const thread = state.thread;
  const context = thread?.usage?.context;
  const limits = state.account?.rate_limits;
  // Codex can also report model-specific limits. Keep the main Codex allowance independent.
  const main = Array.isArray(limits) ? limits.find(limit => limit?.limit_id === 'codex') : undefined;
  const windows = [main?.primary_limit, main?.secondary_limit].filter(Boolean).map((limit, index) => {
    const minutes = limit.window_minutes;
    const duration = Number.isFinite(minutes) && minutes > 0 ? minutes * 60e3 : null;
    const label = duration === FIVE_HOURS ? '5h' : duration === WEEK ? '7d'
      : duration ? formatDuration(duration) : `limit ${index + 1}`;
    return { label, used: limit.used_percent, reset: limit.resets_at, duration };
  });
  return {
    cwd: thread?.workspace?.cwd,
    model: thread?.model,
    effort: { level: thread?.model?.reasoning_level },
    fast_mode: thread?.model?.service_tier === 'fast',
    profile: lineText(state.config?.profile),
    session_name: thread?.name,
    context_window: context,
    cost: { total_cost_usd: thread?.usage?.cost?.total_cost_usd, estimated: true },
    usageWindows: windows,
  };
}

// env lets tests replace the clock, width and sources that touch the machine.
function renderParts(input, env, provider) {
  const {
    now = Date.now(),
    git = gitInfo,
    account = accountEmail,
    advisor = advisorModel,
    update = updateAvailable,
  } = env;
  const claude = provider === 'claude';
  const data = claude ? { ...input, usageWindows: claudeWindows(input.rate_limits) }
    : provider === 'copilot' ? copilotInput(input)
    : provider === 'antigravity' ? antigravityInput(input, now)
    : codexInput(input);
  const profile = claude ? profileDir(data) : data.profile || '';
  const dir = data.workspace?.current_dir || data.cwd || '';
  const columns = env.columns ?? (Number.isInteger(data.columns) && data.columns > 0 ? data.columns : Number(process.env.COLUMNS) || 0);

  const segs = [
    segAccount(profile, claude ? account(profile) : data.email),
    segSession(data.session_name),
    (dir || claude) && segProject(data),
    segBranch(dir ? git(dir) : null, data.worktree?.name),
    (data.model?.display_name || data.model?.id || claude) && segEngine(data, claude ? advisor(profile, dir) : ''),
    segContext(data),
    segBudget(data, now),
    segUpdate(update(now), claude),
  ].filter(Boolean);

  // Claude Code puts padding around the status line. Other clients supply their own row.
  return fit(segs, columns > 0 ? Math.max(1, columns - (claude ? 6 : 0)) : 0);
}

export function render(data, env = {}, provider = 'claude') {
  return renderParts(data, env, provider).join(GAP);
}

// ---- Orca ---------------------------------------------------------------------------------

// Orca (https://github.com/stablyai/orca) reads the 5h and 7d windows from the status line
// input instead of polling the usage endpoint. It only installs its own status line when the
// slot is empty, so with this one in place it would go blind: the windows are passed on to
// it, the way its own script does. Orca also uses the session ID to attribute a reading
// and the model ID to follow model switches after SessionStart.
// https://github.com/stablyai/orca/blob/main/src/main/claude/hooks/statusline-script.ts
const ORCA_PATH = '/statusline/claude';
// renders arrive several times a second; Orca's own script posts at most every 15 seconds
const ORCA_EVERY_MS = 15e3;

// The pane to report for, or null when this session does not run inside Orca. Claude
// background jobs inherit the pane of the session that started them, so they are skipped.
export function orcaPane(data, env = process.env) {
  if (!env.ORCA_PANE_KEY || env.CLAUDE_JOB_DIR) return null;
  const rl = data.rate_limits;
  const hasWindows = rl && typeof rl === 'object' && (rl.five_hour || rl.seven_day);
  const hasModel = lineText(data.session_id) && lineText(data.model?.id);
  return hasWindows || hasModel ? env.ORCA_PANE_KEY : null;
}

// A model-only report must not delay the first reading with usage windows. A bare
// timestamp also represents a usage report, so stamps written by older versions still work.
export function orcaDue(pane, now, dir = os.tmpdir(), kind = 'usage') {
  const id = crypto.createHash('sha256').update(pane).digest('hex').slice(0, 16);
  const stamp = path.join(dir, `claude-statusline-orca-${id}`);
  try {
    const [timestamp, lastKind] = fs.readFileSync(stamp, 'utf8').split(' ');
    const last = Number(timestamp);
    const usageAfterModel = kind === 'usage' && lastKind === 'model';
    if (last <= now && now - last < ORCA_EVERY_MS && !usageAfterModel) return false;
  } catch {}
  try {
    fs.writeFileSync(stamp, kind === 'usage' ? String(now) : `${now} model`);
  } catch {}
  return true;
}

// Orca writes its port and token to a file as well, which outlives a restart of Orca, while
// the environment of a running session does not: the file wins when it can be read. Its
// lines are KEY=VALUE, prefixed with "set " on Windows.
export function orcaEndpoint(env = process.env) {
  const out = {};
  for (const k of ['ORCA_AGENT_HOOK_PORT', 'ORCA_AGENT_HOOK_TOKEN', 'ORCA_AGENT_HOOK_ENV', 'ORCA_AGENT_HOOK_VERSION']) {
    if (env[k]) out[k] = env[k];
  }
  if (env.ORCA_AGENT_HOOK_ENDPOINT) {
    try {
      for (const line of fs.readFileSync(env.ORCA_AGENT_HOOK_ENDPOINT, 'utf8').split(/\r?\n/)) {
        const m = /^(?:set\s+)?(ORCA_AGENT_HOOK_[A-Z_]+)=(.*)$/i.exec(line.trim());
        if (m) out[m[1].toUpperCase()] = m[2];
      }
    } catch {}
  }
  return out;
}

// The post itself, run by a detached `--orca-forward` so the render never waits for it.
// Every failure is silent: Orca being closed must not show up on the status line.
export async function forwardToOrca(rateLimits, { env = process.env, post = fetch, sessionId, modelId } = {}) {
  const ep = orcaEndpoint(env);
  if (!env.ORCA_PANE_KEY || !/^\d+$/.test(ep.ORCA_AGENT_HOOK_PORT || '') || !ep.ORCA_AGENT_HOOK_TOKEN) return false;
  const body = new URLSearchParams({
    paneKey: env.ORCA_PANE_KEY,
    configDir: env.CLAUDE_CONFIG_DIR || '',
    env: ep.ORCA_AGENT_HOOK_ENV || '',
    version: ep.ORCA_AGENT_HOOK_VERSION || '',
    payload: JSON.stringify({ rate_limits: rateLimits, session_id: sessionId, model: modelId ? { id: modelId } : undefined }),
  });
  try {
    const res = await post(`http://127.0.0.1:${ep.ORCA_AGENT_HOOK_PORT}${ORCA_PATH}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Orca-Agent-Hook-Token': ep.ORCA_AGENT_HOOK_TOKEN },
      body: body.toString(),
      signal: AbortSignal.timeout(1500),
    });
    return res.ok;
  } catch {
    return false;
  }
}

function startOrcaForward(data, pane) {
  const windows = {};
  for (const name of ['five_hour', 'seven_day']) {
    const window = data.rate_limits?.[name];
    if (!window || typeof window !== 'object') continue;
    const { used_percentage, utilization, resets_at } = window;
    if (!Number.isFinite(used_percentage) && !Number.isFinite(utilization)) continue;
    windows[name] = {
      used_percentage: Number.isFinite(used_percentage) ? used_percentage : undefined,
      utilization: Number.isFinite(utilization) ? utilization : undefined,
      resets_at: typeof resets_at === 'string' || Number.isFinite(resets_at) ? resets_at : undefined,
    };
  }
  const sessionId = lineText(data.session_id) || undefined;
  const modelId = sessionId ? lineText(data.model?.id) || undefined : undefined;
  const hasWindows = Object.keys(windows).length > 0;
  if ((!hasWindows && !modelId) || !orcaDue(pane, Date.now(), os.tmpdir(), hasWindows ? 'usage' : 'model')) return;
  const report = { rateLimits: hasWindows ? windows : undefined, sessionId, modelId };
  spawn(process.execPath, [SELF, '--orca-forward', JSON.stringify(report)], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  }).unref();
}

// ---- Codex MCP transport ------------------------------------------------------------------

const CODEX_URI = 'ui://agents-statusline/footer';
const CODEX_STATE = 'com.openai/codex-statusline-state';
const CODEX_TOOL = {
  name: 'statusline',
  title: 'Agent Statusline',
  description: 'Provides the custom Agent Statusline footer for Codex CLI.',
  inputSchema: { type: 'object', properties: {} },
  _meta: { 'openai/ui': { entrypoints: [{ type: 'statusline', resourceUri: CODEX_URI }] } },
};

function codexTree(state) {
  // A resource read has a one-second deadline and is repeated every second. Leave time
  // for the rest of the render even when Git is slow, and retry on the next read.
  const parts = renderParts(state, { git: dir => gitInfo(dir, 400) }, 'codex');
  if (!parts.length) return null;
  const colors = { 31: 'red', 33: 'yellow' };
  const children = parts.map(part => {
    const spans = part.split(/\x1b\[(\d+)m/g);
    const text = [];
    for (let i = 0; i < spans.length; i += 2) {
      if (!spans[i]) continue;
      const color = colors[spans[i - 1]];
      text.push(color ? { type: 'text', props: { color }, children: [spans[i]] } : spans[i]);
    }
    return { type: 'text', children: text };
  });
  // The resource does not receive the footer width. Let Codex lay out the segments.
  return { type: 'row', props: { gap: GAP.length, wrap: 'wrap' }, children };
}

function startCodexMcp() {
  const version = parseVersion(fs.readFileSync(SELF, 'utf8'));
  const resource = { uri: CODEX_URI, name: 'Agent Statusline footer', mimeType: 'application/json' };
  const handlers = new Map([
    ['initialize', () => ({
      protocolVersion: '2025-06-18',
      capabilities: { tools: {}, resources: {} },
      serverInfo: { name: 'agents-statusline', version },
    })],
    ['ping', () => ({})],
    ['tools/list', () => ({ tools: [CODEX_TOOL] })],
    ['tools/call', params => params?.name === CODEX_TOOL.name && {
      content: [{ type: 'text', text: 'Select Agent Statusline in the Codex /statusline picker.' }],
    }],
    ['resources/list', () => ({ resources: [resource] })],
    ['resources/templates/list', () => ({ resourceTemplates: [] })],
    ['resources/read', params => params?.uri === CODEX_URI && {
      contents: [{ uri: CODEX_URI, mimeType: resource.mimeType, text: JSON.stringify(codexTree(params._meta?.[CODEX_STATE] ?? {})) }],
    }],
  ]);

  createInterface({ input: process.stdin, crlfDelay: Infinity }).on('line', line => {
    if (!line.trim()) return;
    const reply = { jsonrpc: '2.0', id: null };
    let request;
    try { request = JSON.parse(line); } catch {
      reply.error = { code: -32700, message: 'Parse error' };
    }
    if (!reply.error) {
      if (request?.jsonrpc !== '2.0' || typeof request.method !== 'string') {
        reply.error = { code: -32600, message: 'Invalid request' };
      } else if (!Object.hasOwn(request, 'id')) {
        return;
      } else {
        reply.id = request.id;
        const handle = handlers.get(request.method);
        if (!handle) reply.error = { code: -32601, message: 'Method not found' };
        else {
          try {
            const result = handle(request.params);
            if (result) reply.result = result;
            else reply.error = { code: -32602, message: 'Invalid params' };
          } catch {
            reply.error = { code: -32603, message: 'Statusline failed' };
          }
        }
      }
    }
    console.log(JSON.stringify(reply));
  });
}

// ---- entry point --------------------------------------------------------------------------

function isMain() {
  if (!process.argv[1]) return false;
  try {
    const a = fs.realpathSync(process.argv[1]);
    const b = fs.realpathSync(fileURLToPath(import.meta.url));
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
  } catch {
    return false;
  }
}

// --update and --check-update always exit 0: a non-zero exit would abort the
// /statusline-update command before Claude could report what went wrong.
const main = isMain();
const flag = main ? process.argv[2] : undefined;
if (flag === '--version') {
  console.log(parseVersion(fs.readFileSync(SELF, 'utf8')) || 'unversioned');
} else if (flag === '--update') {
  selfUpdate()
    .catch(err => `The status line was not updated: ${err.message}`)
    .then(report => console.log(`${report}\n\n${doctorOfInstalled()}`));
} else if (flag === '--doctor') {
  try {
    console.log(doctor({ fix: process.argv[3] !== '--dry-run' }));
  } catch (err) {
    console.log(`The configuration check failed: ${err.message}`);
  }
} else if (flag === '--check-update') {
  checkForUpdate().catch(() => {});
} else if (flag === '--orca-forward') {
  try {
    const { rateLimits, sessionId, modelId } = JSON.parse(process.argv[3]);
    forwardToOrca(rateLimits, { sessionId, modelId }).catch(() => {});
  } catch {}
} else if (flag === '--codex-mcp') {
  startCodexMcp();
} else if (main) {
  const provider = flag === '--provider' ? process.argv[3] : 'claude';
  if (!['claude', 'copilot', 'antigravity'].includes(provider) || (flag && flag !== '--provider')) {
    console.error('Usage: node statusline.mjs [--provider claude|copilot|antigravity | --codex-mcp | --update | --doctor [--dry-run] | --version]');
    process.exit(1);
  }
  let input = '';
  // if stdin never closes, an empty status line beats a process left hanging
  setTimeout(() => process.exit(0), 3000).unref();
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', chunk => (input += chunk));
  process.stdin.on('end', () => {
    let data;
    try {
      // a leading BOM makes JSON.parse throw
      data = JSON.parse(input.charCodeAt(0) === 0xfeff ? input.slice(1) : input);
    } catch {
      return;
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) return;
    // The debug marker belongs to the active Claude profile.
    try {
      if (provider === 'claude' && fs.existsSync(path.join(profileDir(data), 'statusline.debug'))) {
        fs.writeFileSync(path.join(os.tmpdir(), 'claude-statusline-input.json'), JSON.stringify(data, null, 2));
      }
    } catch {}
    try {
      const line = render(data, {}, provider);
      if (line) console.log(line);
    } catch (err) {
      const dir = path.basename(lineText(data.workspace?.current_dir || data.cwd));
      console.log(`📁 ${dir}${GAP}🤖 ${lineText(data.model?.display_name) || '?'}${GAP}${dim(`⚠ statusline: ${lineText(err.message)}`)}`);
    }
    try {
      const pane = provider === 'claude' && orcaPane(data);
      if (pane) startOrcaForward(data, pane);
    } catch {}
  });
}
