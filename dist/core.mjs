/**
 * Core search, outline, edit, cache, and spill utilities for agy-turbo.
 */
import { execFile } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, statSync, unlinkSync, watch, writeFileSync, chmodSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const DEFAULT_INLINE_BYTES = 6400;
export const MAX_INLINE_BYTES = 8400;
export const MAX_SPILL_BYTES = 2 * 1024 * 1024;
export const MAX_SPILL_FILES = 20;

export function getCacheDir() {
  return process.env.AGY_TURBO_CACHE_DIR || join(homedir(), '.gemini', 'cache', 'agy-turbo');
}

export function getSpillDir() {
  return join(getCacheDir(), 'spills');
}

export function resolveRgBinary() {
  const candidates = [
    process.env.AGY_TURBO_RG,
    join(homedir(), '.local', 'bin', 'rg'),
    '/opt/homebrew/bin/rg',
    '/usr/local/bin/rg',
    'rg'
  ].filter(Boolean);
  for (const cand of candidates) {
    if (cand === 'rg') return 'rg';
    try {
      if (existsSync(cand)) return cand;
    } catch { }
  }
  return null;
}

export class LruCache {
  constructor(maxEntries = 256) {
    this.maxEntries = maxEntries;
    this.map = new Map();
    this.hits = 0;
    this.misses = 0;
  }

  get(key) {
    if (!this.map.has(key)) {
      this.misses += 1;
      return undefined;
    }
    const entry = this.map.get(key);
    this.map.delete(key);
    this.map.set(key, entry);
    this.hits += 1;
    return entry;
  }

  set(key, value) {
    if (this.map.has(key)) this.map.delete(key);
    this.map.set(key, value);
    if (this.map.size > this.maxEntries) {
      const oldest = this.map.keys().next().value;
      this.map.delete(oldest);
    }
  }

  clear() {
    this.map.clear();
  }

  stats() {
    const total = this.hits + this.misses;
    return {
      entries: this.map.size,
      maxEntries: this.maxEntries,
      hits: this.hits,
      misses: this.misses,
      hitRate: total > 0 ? Number(((this.hits / total) * 100).toFixed(1)) : 0
    };
  }
}

export class WorkspaceIndex {
  constructor(maxWatchers = 4) {
    this.maxWatchers = maxWatchers;
    this.watchers = new Map();
    this.treeCache = new LruCache(64);
    this.fileListCache = new LruCache(64);
  }

  _canWatch(dir) {
    const abs = resolve(dir);
    if (abs === '/' || abs === resolve(homedir()) || !existsSync(abs)) return false;
    try {
      return statSync(abs).isDirectory();
    } catch {
      return false;
    }
  }

  isWatched(dir) {
    return this.watchers.has(resolve(dir));
  }

  ensureWatch(dir, onInvalidate) {
    const abs = resolve(dir);
    if (!this._canWatch(abs)) return false;
    if (this.watchers.has(abs)) {
      const existing = this.watchers.get(abs);
      this.watchers.delete(abs);
      this.watchers.set(abs, existing);
      return true;
    }
    if (this.watchers.size >= this.maxWatchers) {
      const oldestKey = this.watchers.keys().next().value;
      const oldestWatcher = this.watchers.get(oldestKey);
      this.watchers.delete(oldestKey);
      try { oldestWatcher?.close(); } catch { }
    }
    try {
      const watcher = watch(abs, { recursive: true }, (_eventType, filename) => {
        const name = String(filename || '').replace(/\\/g, '/');
        if (name.startsWith('.git/') || name === '.git' || name.includes('node_modules/')) return;
        this.invalidate(abs);
        try { onInvalidate?.(abs); } catch { }
      });
      watcher.unref?.();
      this.watchers.set(abs, watcher);
      return true;
    } catch {
      return false;
    }
  }

  invalidate(dir) {
    const abs = resolve(dir);
    this.treeCache.clear();
    this.fileListCache.clear();
    if (this.watchers.has(abs)) {
      const w = this.watchers.get(abs);
      this.watchers.delete(abs);
      this.watchers.set(abs, w);
    }
  }

  async getFileList(dir, rgBin) {
    const abs = resolve(dir);
    const ttl = this.isWatched(abs) ? 120_000 : 5_000;
    const cached = this.fileListCache.get(abs);
    if (cached && (Date.now() - cached.ts) < ttl) {
      return { files: cached.files, cached: true };
    }
    let files = [];
    if (rgBin) {
      const args = ['--files', '--hidden', '--glob', '!.git/**', '--glob', '!node_modules/**'];
      const { stdout } = await execFileAsync(rgBin, args, { cwd: abs, timeout: 10000, maxBuffer: 4 * 1024 * 1024 }).catch((e) => ({ stdout: e.stdout || '' }));
      files = stdout.split('\n').filter(Boolean);
    } else {
      files = walkFilesFallback(abs).map((f) => relative(abs, f));
    }
    this.fileListCache.set(abs, { ts: Date.now(), files });
    return { files, cached: false };
  }

  async getTreeAndScripts(dir, rgBin) {
    const abs = resolve(dir);
    const ttl = this.isWatched(abs) ? 120_000 : 5_000;
    const cached = this.treeCache.get(abs);
    if (cached && (Date.now() - cached.ts) < ttl) {
      return { output: cached.output, cached: true };
    }
    const { files } = await this.getFileList(abs, rgBin);
    const dirs = new Map();
    const topFiles = [];
    for (const f of files) {
      const norm = f.replace(/\\/g, '/');
      const parts = norm.split('/');
      if (parts.length === 1) {
        topFiles.push(parts[0]);
      } else {
        const key = parts.length >= 3 ? `${parts[0]}/${parts[1]}` : parts[0];
        dirs.set(key, (dirs.get(key) || 0) + 1);
      }
    }
    const dirLines = Array.from(dirs.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 30)
      .map(([d, n]) => `${d}/ (${n})`);
    const markers = [];
    const pkgPath = join(abs, 'package.json');
    if (existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
        const scripts = Object.keys(pkg.scripts || {});
        if (scripts.length) markers.push(`npm scripts: ${scripts.slice(0, 12).join(', ')}`);
      } catch { }
    }
    for (const m of ['Makefile', 'pyproject.toml', 'Cargo.toml', 'go.mod']) {
      if (existsSync(join(abs, m))) {
        if (m === 'Makefile') {
          try {
            const mk = readFileSync(join(abs, m), 'utf8');
            const targets = Array.from(mk.matchAll(/^([A-Za-z0-9_.-]+):/gm)).map((x) => x[1]).slice(0, 10);
            markers.push(`Makefile targets: ${targets.join(', ') || 'present'}`);
          } catch {
            markers.push('Makefile');
          }
        } else {
          markers.push(m);
        }
      }
    }
    const output = [
      `root: ${abs} (${files.length} files${this.isWatched(abs) ? ', FSEvents-watched' : ''})`,
      markers.length ? `project: ${markers.join(' | ')}` : '',
      topFiles.length ? `top_files: ${topFiles.slice(0, 20).join(', ')}` : '',
      dirLines.length ? `dirs(<=2lvl):\n${dirLines.join('\n')}` : ''
    ].filter(Boolean).join('\n');
    this.treeCache.set(abs, { ts: Date.now(), output });
    return { output, cached: false };
  }

  stats() {
    return {
      watchedWorkspaces: Array.from(this.watchers.keys()),
      treeCache: this.treeCache.stats(),
      fileListCache: this.fileListCache.stats()
    };
  }

  closeAll() {
    for (const w of this.watchers.values()) {
      try { w.close(); } catch { }
    }
    this.watchers.clear();
  }
}

export function stripAnsi(text) {
  return String(text || '').replace(/\x1B\[[0-9;]*[a-zA-Z]/g, '');
}

export function foldHeadTail(text, maxBytes = MAX_INLINE_BYTES) {
  const clean = stripAnsi(text);
  const buf = Buffer.from(clean, 'utf8');
  if (buf.length <= maxBytes) return { text: clean, truncated: false, totalBytes: buf.length };

  const spillDir = getSpillDir();
  mkdirSync(spillDir, { recursive: true });
  const spillFile = join(spillDir, `spill-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.txt`);
  writeFileSync(spillFile, buf.subarray(0, MAX_SPILL_BYTES));
  rotateSpills(spillDir);

  const headBudget = Math.floor(maxBytes * 0.48);
  const tailBudget = Math.floor(maxBytes * 0.42);
  const head = buf.subarray(0, headBudget).toString('utf8');
  const tail = buf.subarray(buf.length - tailBudget).toString('utf8');
  const omitted = buf.length - headBudget - tailBudget;
  return {
    text: `${head}\n... [truncated ${omitted} bytes; full output saved: ${spillFile}] ...\n${tail}`,
    truncated: true,
    totalBytes: buf.length,
    spillFile
  };
}

export function rotateSpills(spillDir = getSpillDir()) {
  try {
    if (!existsSync(spillDir)) return 0;
    const files = readdirSync(spillDir)
      .map((name) => {
        const full = join(spillDir, name);
        const st = statSync(full);
        return { full, mtimeMs: st.mtimeMs, size: st.size };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    let freed = 0;
    for (let i = MAX_SPILL_FILES; i < files.length; i += 1) {
      unlinkSync(files[i].full);
      freed += files[i].size;
    }
    return freed;
  } catch {
    return 0;
  }
}

export function assertInsideCwd(targetPath, cwd) {
  const root = realpathSync(resolve(cwd || process.cwd()));
  const rawAbs = isAbsolute(targetPath) ? resolve(targetPath) : resolve(root, targetPath);
  if (process.env.AGY_TURBO_ALLOW_OUTSIDE_CWD === '1') return rawAbs;

  const rel = relative(root, rawAbs);
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`Path escapes workspace cwd: ${targetPath}`);
  }
  const parts = rel.split(/[\\/]/);
  if (parts.includes('.git')) {
    throw new Error(`Refusing to modify .git metadata: ${targetPath}`);
  }
  // Check nearest existing ancestor for symlink escape
  let cur = rawAbs;
  while (!existsSync(cur)) {
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  if (existsSync(cur)) {
    const realExisting = realpathSync(cur);
    const realRel = relative(root, realExisting);
    if (realRel.startsWith('..') || isAbsolute(realRel)) {
      throw new Error(`Symlink target escapes workspace cwd: ${targetPath}`);
    }
  }
  return rawAbs;
}

const READONLY_GIT_SUBCMDS = new Set([
  'status', 'diff', 'log', 'show', 'branch', 'rev-parse',
  'ls-files', 'ls-tree', 'blame', 'shortlog', 'describe',
  'tag', 'remote', 'grep', 'rev-list', 'cat-file'
]);

function splitShellArgs(str) {
  const args = [];
  let cur = '';
  let quote = null;
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur) { args.push(cur); cur = ''; }
    } else {
      cur += ch;
    }
  }
  if (cur) args.push(cur);
  return args;
}

const IGNORED_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', '.next', '.nuxt', '.cache', '__pycache__', '.venv']);

function walkFilesFallback(dir, results = [], maxFiles = 5000) {
  if (results.length >= maxFiles) return results;
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return results; }
  for (const ent of entries) {
    if (results.length >= maxFiles) break;
    if (IGNORED_DIRS.has(ent.name)) continue;
    const full = join(dir, ent.name);
    if (ent.isDirectory()) walkFilesFallback(full, results, maxFiles);
    else if (ent.isFile()) results.push(full);
  }
  return results;
}

function globToRegex(globPattern) {
  const esc = String(globPattern || '*')
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '.__DOUBLESTAR__.')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
    .replace(/\.__DOUBLESTAR__\./g, '.*');
  return new RegExp(`(^|/)${esc}$`);
}

function buildSymbolRegex(name) {
  const esc = String(name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return `(?:export\\s+|async\\s+|public\\s+|private\\s+|def\\s+|fn\\s+|func\\s+|function\\s+|class\\s+|interface\\s+|type\\s+|struct\\s+|enum\\s+|const\\s+|let\\s+|var\\s+)?\\b${esc}\\b\\s*(?:[=(:<{]|$)`;
}

const ENCLOSING_HEADER_RE = /^\s*(?:export\s+(?:default\s+)?)?(?:async\s+)?(?:function|class|interface|type|enum|def|func|fn|pub\s+fn|describe|it|test|app\.\w+|router\.\w+|fastify\.\w+|server\.\w+|(?:const|let|var)\s+[A-Za-z0-9_$]+\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z0-9_$]+)\s*=>)/;

function expandEnclosingBlocks(matchLines, cwd) {
  const fileCache = new Map();
  const seenBlocks = new Set();
  const blocks = [];
  for (const raw of matchLines) {
    if (blocks.length >= 12) break;
    const m = raw.match(/^(.+?):(\d+):/);
    if (!m) continue;
    const rel = m[1].replace(/^\.\//, '');
    const hitLine = Number(m[2]);
    const full = resolve(cwd, rel);
    let lines = fileCache.get(full);
    if (!lines) {
      try {
        lines = readFileSync(full, 'utf8').split(/\r?\n/);
        fileCache.set(full, lines);
      } catch {
        continue;
      }
    }
    let start = Math.max(1, hitLine - 15);
    for (let i = hitLine; i >= Math.max(1, hitLine - 40); i -= 1) {
      if (ENCLOSING_HEADER_RE.test(lines[i - 1])) {
        start = i;
        break;
      }
    }
    let end = Math.min(lines.length, start + 29);
    let depth = 0;
    let sawBrace = false;
    for (let i = start; i <= Math.min(lines.length, start + 35); i += 1) {
      const l = lines[i - 1];
      for (const ch of l) {
        if (ch === '{') { depth += 1; sawBrace = true; }
        else if (ch === '}') depth -= 1;
      }
      if (sawBrace && depth <= 0 && i >= hitLine) {
        end = i;
        break;
      }
      end = i;
    }
    const key = `${rel}:${start}-${end}`;
    if (seenBlocks.has(key)) continue;
    seenBlocks.add(key);
    const snippet = lines.slice(start - 1, end).map((l, idx) => `${start + idx}: ${l}`).join('\n');
    blocks.push(`=== ${rel}:L${start}-L${end} (match @L${hitLine}) ===\n${snippet}`);
  }
  return blocks.join('\n\n');
}

async function findRelatedFiles(pattern, cwd, rgBin, maxResults = 40) {
  const rawPat = String(pattern || '').trim();
  if (!rawPat) throw new Error('related query requires a target filename or path');
  let relTarget = rawPat;
  let absTarget = isAbsolute(rawPat) ? resolve(rawPat) : resolve(cwd, rawPat);
  if (!existsSync(absTarget)) {
    let allFiles = [];
    if (rgBin) {
      const res = await execFileAsync(rgBin, ['--files', '--hidden', '--glob', '!.git/**', '--glob', '!node_modules/**'], { cwd, timeout: 5000 }).catch(() => ({ stdout: '' }));
      allFiles = res.stdout.split('\n').filter(Boolean);
    } else {
      allFiles = walkFilesFallback(cwd).map((f) => relative(cwd, f));
    }
    const needle = rawPat.toLowerCase();
    const hit = allFiles.find((f) => f.toLowerCase() === needle) || allFiles.find((f) => f.toLowerCase().endsWith(`/${needle}`) || f.toLowerCase().includes(needle));
    if (!hit) return `Target not found for related search: ${rawPat}`;
    relTarget = hit;
    absTarget = resolve(cwd, hit);
  } else {
    relTarget = relative(cwd, absTarget) || basename(absTarget);
  }

  const text = readFileSync(absTarget, 'utf8');
  const outgoing = new Set();
  for (const m of text.matchAll(/(?:import\s+[\s\S]*?\s+from\s+|import\s+|require\(\s*)['"]([^'"]+)['"]/g)) {
    if (m[1].startsWith('.')) outgoing.add(m[1]);
  }
  for (const m of text.matchAll(/^\s*from\s+(\.[.\w]*)\s+import/gm)) {
    outgoing.add(m[1]);
  }

  const base = basename(relTarget);
  const stem = base.replace(/\.[^.]+$/, '');
  let incoming = [];
  let tests = [];
  if (rgBin) {
    const [incRes, testRes] = await Promise.all([
      execFileAsync(rgBin, ['-l', '--fixed-strings', '--glob', '!.git/**', '--glob', '!node_modules/**', '--', stem, '.'], { cwd, timeout: 5000 }).catch(() => ({ stdout: '' })),
      execFileAsync(rgBin, ['--files', '--glob', '!.git/**', '--glob', '!node_modules/**', '--glob', `*${stem}*.{test,spec}.*`, '--glob', `*test*${stem}*`], { cwd, timeout: 5000 }).catch(() => ({ stdout: '' }))
    ]);
    incoming = incRes.stdout.split('\n').map((s) => s.replace(/^\.\//, '')).filter((s) => s && s !== relTarget).slice(0, 12);
    tests = testRes.stdout.split('\n').filter((s) => s && s !== relTarget).slice(0, 10);
  }

  let coChanged = [];
  const gitRes = await execFileAsync('git', ['log', '-n', '15', '--name-only', '--pretty=format:', '--', relTarget], { cwd, timeout: 5000 }).catch(() => null);
  if (gitRes?.stdout) {
    const counts = new Map();
    for (const line of gitRes.stdout.split('\n').map((s) => s.trim()).filter(Boolean)) {
      if (line === relTarget) continue;
      counts.set(line, (counts.get(line) || 0) + 1);
    }
    coChanged = Array.from(counts.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, Math.min(8, maxResults))
      .map(([f, n]) => `${f} (${n}x)`);
  }

  return [
    `target: ${relTarget}`,
    `outgoing_imports: ${outgoing.size ? Array.from(outgoing).slice(0, 15).join(', ') : '(none)'}`,
    `incoming_refs: ${incoming.length ? incoming.join(', ') : '(none)'}`,
    `tests: ${tests.length ? tests.join(', ') : '(none)'}`,
    `git_cochange: ${coChanged.length ? coChanged.join(', ') : '(none)'}`
  ].join('\n');
}

export async function runSearchQuery(q, defaultCwd, searchCache, workspaceIndex = null, outlineCache = null) {
  const cwd = resolve(q.path ? (isAbsolute(q.path) ? q.path : join(defaultCwd, q.path)) : defaultCwd);
  const type = q.type || 'text';
  const maxResults = Math.min(Math.max(Number(q.maxResults || 40), 1), 200);
  const outputMode = q.outputMode || 'content';
  const enclosing = Boolean(q.enclosing);
  const hydrate = Boolean(q.hydrate);
  const cacheKey = JSON.stringify({ cwd, type, pattern: q.pattern, glob: q.glob, fileType: q.fileType, caseSensitive: q.caseSensitive !== false, outputMode, maxResults, sortBy: q.sortBy, enclosing, hydrate });

  if (type !== 'git') {
    workspaceIndex?.ensureWatch(cwd, () => searchCache?.clear());
  }
  const cacheTtlMs = (type !== 'git' && workspaceIndex?.isWatched(cwd)) ? 120_000 : 5_000;

  const t0 = performance.now();
  const cached = searchCache?.get(cacheKey);
  if (cached && (Date.now() - cached.ts) < cacheTtlMs) {
    return { ...cached.data, cached: true, elapsedMs: Number((performance.now() - t0).toFixed(3)) };
  }

  let output = '';
  let engineOverride = null;
  let hydratedCount = 0;
  const rgBin = resolveRgBinary();

  if (type === 'tree') {
    const res = await (workspaceIndex
      ? workspaceIndex.getTreeAndScripts(cwd, rgBin)
      : new WorkspaceIndex(0).getTreeAndScripts(cwd, rgBin));
    output = res.output;
    engineOverride = res.cached ? 'fsevents-tree-cache' : 'fsevents-tree-scan';
  } else if (type === 'related') {
    output = await findRelatedFiles(q.pattern, cwd, rgBin, maxResults);
  } else if (type === 'git') {
    const tokens = splitShellArgs(String(q.pattern || 'status --short'));
    const sub = tokens[0] || '';
    if (!READONLY_GIT_SUBCMDS.has(sub)) {
      throw new Error(`Disallowed git subcommand (read-only only): ${sub}`);
    }
    if (tokens.some((t) => t === '--exec' || t.startsWith('--upload-pack') || t === '-c' || (sub === 'tag' && (t === '-d' || t === '--delete')))) {
      throw new Error(`Unsafe git option in read-only query`);
    }
    const { stdout } = await execFileAsync('git', tokens, { cwd, timeout: 10000, maxBuffer: 2 * 1024 * 1024 });
    output = stdout.trim();
  } else if (type === 'glob' || type === 'fuzzy') {
    let files = [];
    if (workspaceIndex) {
      const listRes = await workspaceIndex.getFileList(cwd, rgBin);
      files = listRes.files.slice();
      if (listRes.cached) engineOverride = 'fsevents-filelist-cache';
      if (type === 'glob' && q.pattern && q.pattern !== '*') {
        const re = globToRegex(q.pattern.includes('*') ? q.pattern : `*${q.pattern}*`);
        files = files.filter((f) => re.test(f));
      }
    } else if (rgBin) {
      const args = ['--files', '--hidden', '--glob', '!.git/**', '--glob', '!node_modules/**'];
      if (type === 'glob' && q.pattern && q.pattern !== '*') {
        const cleanGlob = q.pattern.includes('*') ? q.pattern : `*${q.pattern}*`;
        args.push('--glob', cleanGlob);
      }
      const { stdout } = await execFileAsync(rgBin, args, { cwd, timeout: 10000, maxBuffer: 4 * 1024 * 1024 }).catch((e) => ({ stdout: e.stdout || '' }));
      files = stdout.split('\n').filter(Boolean);
    } else {
      files = walkFilesFallback(cwd).map((f) => relative(cwd, f));
      if (type === 'glob' && q.pattern && q.pattern !== '*') {
        const re = globToRegex(q.pattern);
        files = files.filter((f) => re.test(f));
      }
    }
    if (type === 'fuzzy' && q.pattern) {
      const needle = String(q.pattern).toLowerCase();
      files = files.filter((f) => f.toLowerCase().includes(needle));
    }
    if (q.sortBy === 'mtime') {
      files = files
        .map((f) => {
          try { return { f, m: statSync(join(cwd, f)).mtimeMs }; } catch { return { f, m: 0 }; }
        })
        .sort((a, b) => b.m - a.m)
        .map((x) => x.f);
    } else {
      files.sort();
    }
    output = files.slice(0, maxResults).join('\n');
  } else {
    const pattern = type === 'symbol' ? buildSymbolRegex(q.pattern) : String(q.pattern || '');
    const isRegex = type === 'regex' || type === 'symbol';
    if (rgBin) {
      const args = [
        '-j', '8',
        '--no-heading',
        '--line-number',
        '--color=never',
        '--hidden',
        '--glob', '!.git/**',
        '--glob', '!node_modules/**',
        '--glob', '!*.min.{js,css,mjs,cjs}',
        '--glob', '!*.map',
        '--max-filesize', '1M'
      ];
      if (!isRegex) args.push('--fixed-strings');
      if (q.caseSensitive === false) args.push('-i');
      if (q.multiline) args.push('-U');
      if (q.contextLines && Number(q.contextLines) > 0) args.push('-C', String(Math.min(Number(q.contextLines), 10)));
      if (q.glob) args.push('--glob', q.glob);
      if (q.fileType) args.push('-t', q.fileType);
      if (outputMode === 'files_with_matches') args.push('-l');
      else if (outputMode === 'count') args.push('-c');
      args.push('--', pattern, '.');
      const res = await execFileAsync(rgBin, args, { cwd, timeout: 10000, maxBuffer: 4 * 1024 * 1024 })
        .catch((err) => (err.code === 1 ? { stdout: '' } : Promise.reject(err)));
      const lines = (res.stdout || '').split('\n').filter(Boolean).slice(0, maxResults);
      output = (enclosing && outputMode === 'content' && lines.length)
        ? (expandEnclosingBlocks(lines, cwd) || lines.join('\n'))
        : lines.join('\n');
    } else {
      const files = walkFilesFallback(cwd);
      const flags = `${q.caseSensitive === false ? 'i' : ''}${q.multiline ? 's' : ''}`;
      const re = new RegExp(isRegex ? pattern : pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), flags);
      const out = [];
      for (const full of files) {
        if (out.length >= maxResults) break;
        let text;
        try { text = readFileSync(full, 'utf8'); } catch { continue; }
        const rel = relative(cwd, full);
        if (outputMode === 'files_with_matches') {
          if (re.test(text)) out.push(rel);
        } else {
          const lines = text.split(/\r?\n/);
          for (let i = 0; i < lines.length && out.length < maxResults; i += 1) {
            if (re.test(lines[i])) out.push(`${rel}:${i + 1}:${lines[i].slice(0, 200)}`);
          }
        }
      }
      output = (enclosing && outputMode === 'content' && out.length)
        ? (expandEnclosingBlocks(out, cwd) || out.join('\n'))
        : out.join('\n');
    }
  }

  if (hydrate && output && output !== '(no matches)' && ['text', 'regex', 'symbol', 'glob', 'fuzzy'].includes(type)) {
    const matchedFiles = [];
    const seen = new Set();
    for (const line of output.split('\n')) {
      let f = '';
      if (line.startsWith('=== ')) {
        const m = line.match(/^=== (.+?):L\d+/);
        if (m) f = m[1];
      } else if (type === 'glob' || type === 'fuzzy' || outputMode === 'files_with_matches') {
        f = line.trim();
      } else {
        const m = line.match(/^(.+?):\d+:/);
        if (m) f = m[1];
      }
      f = f.replace(/^\.\//, '');
      if (f && !seen.has(f)) {
        seen.add(f);
        matchedFiles.push(f);
        if (matchedFiles.length >= 3) break;
      }
    }
    if (matchedFiles.length) {
      const hydrated = await extractOutlinesParallel(matchedFiles, cwd, outlineCache, { mode: 'outline' });
      const blocks = hydrated
        .filter((h) => !h.error && h.symbols.length)
        .map((h) => `-- ${h.path} (${h.cached ? 'L1' : 'parsed'}) --\n${h.symbols.slice(0, 12).join('\n')}`);
      if (blocks.length) {
        hydratedCount = blocks.length;
        output = `${output}\n\n[hydrated_outlines]\n${blocks.join('\n\n')}`;
      }
    }
  }

  const data = {
    output: output || '(no matches)',
    elapsedMs: Number((performance.now() - t0).toFixed(2)),
    engine: engineOverride || (type === 'git' ? 'git' : (type === 'related' ? 'related-graph' : (rgBin ? 'rg-arm64' : 'node-fallback'))),
    cached: false,
    hydratedCount
  };
  searchCache?.set(cacheKey, { ts: Date.now(), data });
  return data;
}

const OUTLINE_PATTERNS = [
  /^\s*(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s+([A-Za-z0-9_$]+)\s*\(/,
  /^\s*(?:export\s+(?:default\s+)?)?(?:abstract\s+)?class\s+([A-Za-z0-9_$]+)/,
  /^\s*(?:export\s+)?(?:interface|type|enum)\s+([A-Za-z0-9_$]+)/,
  /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z0-9_$]+)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z0-9_$]+)\s*=>/,
  /^\s*(?:app|router|fastify|server)\.(get|post|put|patch|delete|use|route)\s*\(\s*['"`]([^'"`]+)/,
  /^\s*(?:describe|it|test)\s*\(\s*['"`]([^'"`]+)/,
  /^\s*<(template|script|style)(?:\s[^>]*)?>/i,
  /^\s*([.#@][A-Za-z0-9_.:@ ()-]+)\s*\{/,
  /^\s*(?:async\s+)?def\s+([A-Za-z0-9_]+)\s*\(/,
  /^\s*func\s+(?:\([^)]+\)\s*)?([A-Za-z0-9_]+)\s*\(/,
  /^\s*(?:pub\s+)?(?:async\s+)?fn\s+([A-Za-z0-9_]+)/,
  /^\s*(?:pub\s+)?(?:struct|enum|trait|impl|protocol)\s+([A-Za-z0-9_:<>\s]+)/,
  /^\s*(?:public|private|protected)\s+(?:static\s+)?(?:async\s+)?[A-Za-z0-9_<>\[\]]+\s+([A-Za-z0-9_]+)\s*\(/,
  /^(#{1,4})\s+(.+?)\s*$/
];

function parseSymbolsFromLines(lines, abs, outlineCache, cacheKey) {
  const symbols = [];
  const ext = extname(abs).toLowerCase();
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (ext === '.json' && /^  "([^"]+)":/.test(line)) {
      const m = line.match(/^  "([^"]+)":/);
      symbols.push({ line: i + 1, name: m[1], sig: line.trim().slice(0, 100) });
      continue;
    }
    if ((ext === '.yml' || ext === '.yaml') && /^([A-Za-z0-9_.-]+):\s*(?:#.*)?$/.test(line)) {
      const m = line.match(/^([A-Za-z0-9_.-]+):/);
      symbols.push({ line: i + 1, name: m[1], sig: line.trim().slice(0, 100) });
      continue;
    }
    for (const pat of OUTLINE_PATTERNS) {
      const m = line.match(pat);
      if (m) {
        const name = m[2] ? `${m[1]} ${m[2]}` : m[1];
        symbols.push({ line: i + 1, name: name.trim(), sig: line.trim().slice(0, 110) });
        break;
      }
    }
  }
  outlineCache?.set(cacheKey, { symbols, totalLines: lines.length });
  return symbols;
}

function extractImportsFromLines(lines) {
  const imports = new Set();
  for (let i = 0; i < Math.min(lines.length, 120); i += 1) {
    const m = lines[i].match(/(?:import\s+[\s\S]*?\s+from\s+|import\s+|require\(\s*)['"]([^'"]+)['"]/) ||
              lines[i].match(/^\s*from\s+([.\w]+)\s+import/);
    if (m) imports.add(m[1]);
  }
  return Array.from(imports).slice(0, 20);
}

export function extractOutline(filePath, cwd, outlineCache, { mode = 'outline', ranges = null } = {}) {
  const abs = isAbsolute(filePath) ? resolve(filePath) : resolve(cwd || process.cwd(), filePath);
  const st = statSync(abs);
  const cacheKey = `${abs}:${st.mtimeMs}:${st.size}:${mode}`;
  const entry = outlineCache?.get(cacheKey);
  const fromCache = Boolean(entry);
  let symbols = entry?.symbols;
  let totalLines = entry?.totalLines;

  const lines = (!symbols || (ranges && ranges.length)) ? readFileSync(abs, 'utf8').split(/\r?\n/) : null;
  if (!symbols) {
    symbols = parseSymbolsFromLines(lines, abs, outlineCache, cacheKey);
    totalLines = lines.length;
  }

  let sliceText = '';
  if (ranges && ranges.length && lines) {
    const parts = [];
    for (const [start, end] of ranges.slice(0, 5)) {
      const s = Math.max(1, Number(start || 1));
      const e = Math.min(lines.length, Math.min(s + 119, Number(end || s + 60)));
      parts.push(`-- L${s}-${e} --\n` + lines.slice(s - 1, e).map((l, idx) => `${s + idx}: ${l}`).join('\n'));
    }
    sliceText = parts.join('\n');
  }

  return {
    path: filePath,
    lines: totalLines,
    bytes: st.size,
    cached: fromCache,
    symbols: symbols.slice(0, 50).map((s) => (mode === 'skeleton' ? `L${s.line} ${s.sig}` : `L${s.line} ${s.name}`)),
    ...(sliceText ? { slices: sliceText } : {})
  };
}

export async function extractOutlinesParallel(paths, cwd, outlineCache, { mode = 'outline', includeImports = false } = {}) {
  return Promise.all((paths || []).map(async (filePath) => {
    try {
      const abs = isAbsolute(filePath) ? resolve(filePath) : resolve(cwd || process.cwd(), filePath);
      const st = await stat(abs);
      const cacheKey = `${abs}:${st.mtimeMs}:${st.size}:${mode}`;
      const entry = outlineCache?.get(cacheKey);
      let fromCache = Boolean(entry);
      let symbols = entry?.symbols;
      let totalLines = entry?.totalLines;
      let imports = entry?.imports;

      if (!symbols || (includeImports && !imports)) {
        const raw = await readFile(abs, 'utf8');
        const lines = raw.split(/\r?\n/);
        if (!symbols) {
          symbols = parseSymbolsFromLines(lines, abs, outlineCache, cacheKey);
          totalLines = lines.length;
        }
        if (includeImports) {
          imports = extractImportsFromLines(lines);
          outlineCache?.set(cacheKey, { symbols, totalLines, imports });
        }
      }
      return {
        path: filePath,
        lines: totalLines,
        bytes: st.size,
        cached: fromCache,
        symbols: symbols.slice(0, 50).map((s) => (mode === 'skeleton' ? `L${s.line} ${s.sig}` : `L${s.line} ${s.name}`)),
        ...(includeImports ? { imports: imports || [] } : {})
      };
    } catch (err) {
      return { path: filePath, error: err.message, symbols: [] };
    }
  }));
}

function makeCompactDiff(beforeLines, afterLines) {
  const out = [];
  const max = Math.max(beforeLines.length, afterLines.length);
  for (let i = 0; i < max && out.length < 30; i += 1) {
    if (beforeLines[i] !== afterLines[i]) {
      const from = Math.max(0, i - 1);
      if (beforeLines[i] !== undefined) out.push(`- L${i + 1}: ${beforeLines[i]}`);
      if (afterLines[i] !== undefined) out.push(`+ L${i + 1}: ${afterLines[i]}`);
      if (out.length === 0 && from < i) out.push(`  L${from + 1}: ${beforeLines[from]}`);
    }
  }
  return out.join('\n');
}

export function applyTurboEdits({ edits, cwd, bestEffort = false, dryRun = false, diff = false }, cachesToClear = []) {
  const staged = [];
  const errors = [];

  for (const entry of edits) {
    try {
      const abs = assertInsideCwd(entry.path, cwd);
      if (typeof entry.create === 'string') {
        if (existsSync(abs) && !entry.overwrite) {
          throw new Error(`File exists (set overwrite: true): ${entry.path}`);
        }
        staged.push({ abs, rel: entry.path, before: existsSync(abs) ? readFileSync(abs, 'utf8') : '', after: entry.create, isCreate: true });
        continue;
      }

      if (!existsSync(abs)) throw new Error(`File not found: ${entry.path}`);
      const raw = readFileSync(abs, 'utf8');
      const eol = raw.includes('\r\n') ? '\r\n' : '\n';
      let content = raw.replace(/\r\n/g, '\n');

      for (const hunk of entry.hunks || []) {
        const target = String(hunk.target).replace(/\r\n/g, '\n');
        const replacement = String(hunk.replacement).replace(/\r\n/g, '\n');
        if (!target) throw new Error(`Empty hunk target in ${entry.path}`);

        if (hunk.replaceAll) {
          if (!content.includes(target)) throw new Error(`Target not found in ${entry.path}: ${target.slice(0, 60)}`);
          content = content.split(target).join(replacement);
        } else if (hunk.startLine || hunk.endLine) {
          const lines = content.split('\n');
          const s = Math.max(1, Number(hunk.startLine || 1));
          const e = Math.min(lines.length, Number(hunk.endLine || lines.length));
          const slice = lines.slice(s - 1, e).join('\n');
          if (slice.includes(target)) {
            const updatedSlice = slice.replace(target, replacement);
            content = [...lines.slice(0, s - 1), ...updatedSlice.split('\n'), ...lines.slice(e)].join('\n');
          } else {
            // Auto-recover if globally unique within <=50 lines
            const firstIdx = content.indexOf(target);
            const secondIdx = firstIdx >= 0 ? content.indexOf(target, firstIdx + 1) : -1;
            if (firstIdx >= 0 && secondIdx === -1) {
              const hitLine = content.slice(0, firstIdx).split('\n').length;
              if (Math.abs(hitLine - s) <= 50 || Math.abs(hitLine - e) <= 50) {
                content = content.slice(0, firstIdx) + replacement + content.slice(firstIdx + target.length);
                continue;
              }
            }
            throw new Error(`Target not found near L${s}-${e} in ${entry.path}`);
          }
        } else {
          const idx = content.indexOf(target);
          if (idx < 0) throw new Error(`Target not found in ${entry.path}: ${target.slice(0, 60)}`);
          if (content.indexOf(target, idx + 1) >= 0) {
            throw new Error(`Ambiguous target (appears multiple times) in ${entry.path}; pass startLine/endLine or replaceAll`);
          }
          content = content.slice(0, idx) + replacement + content.slice(idx + target.length);
        }
      }

      const finalOut = eol === '\r\n' ? content.replace(/\n/g, '\r\n') : content;
      staged.push({ abs, rel: entry.path, before: raw, after: finalOut, isCreate: false });
    } catch (err) {
      errors.push({ path: entry.path, error: err.message });
      if (!bestEffort) {
        return { ok: false, committed: [], errors, dryRun };
      }
    }
  }

  if (!dryRun) {
    for (const item of staged) {
      mkdirSync(dirname(item.abs), { recursive: true });
      const tmp = `${item.abs}.agy-turbo-tmp-${process.pid}`;
      writeFileSync(tmp, item.after, 'utf8');
      try {
        if (!item.isCreate && existsSync(item.abs)) {
          const mode = lstatSync(item.abs).mode & 0o777;
          chmodSync(tmp, mode);
        }
      } catch { }
      renameSync(tmp, item.abs);
    }
    for (const c of cachesToClear) c?.clear();
  }

  return {
    ok: errors.length === 0,
    dryRun,
    committed: staged.map((s) => ({
      path: s.rel,
      bytes: Buffer.byteLength(s.after, 'utf8'),
      ...(diff ? { diff: makeCompactDiff(s.before.split(/\r?\n/), s.after.split(/\r?\n/)) } : {})
    })),
    errors
  };
}
