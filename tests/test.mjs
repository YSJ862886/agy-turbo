#!/usr/bin/env node
/**
 * Rigorous automated test & quota-budget audit suite for agy-turbo.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '..');
const SERVER = join(REPO, 'dist', 'server.mjs');
const HOOK = join(REPO, 'dist', 'session-start.mjs');

function walkRepoFiles(dir, out = []) {
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === '.git' || ent.name === 'node_modules') continue;
    const p = join(dir, ent.name);
    if (ent.isDirectory()) walkRepoFiles(p, out);
    else if (ent.isFile()) out.push(p);
  }
  return out;
}

class McpClient {
  constructor(serverPath) {
    this.child = spawn(process.execPath, [serverPath], { stdio: ['pipe', 'pipe', 'pipe'] });
    this.stderr = '';
    this.buf = '';
    this.nextId = 1;
    this.pending = new Map();
    this.child.stderr.on('data', (d) => { this.stderr += d.toString('utf8'); });
    this.child.stdout.on('data', (chunk) => {
      this.buf += chunk.toString('utf8');
      let nl;
      while ((nl = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, nl).trim();
        this.buf = this.buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.id !== undefined && this.pending.has(msg.id)) {
          this.pending.get(msg.id)(msg);
          this.pending.delete(msg.id);
        }
      }
    });
  }

  rpc(method, params = {}, timeoutMs = 10000) {
    const id = this.nextId++;
    return new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error(`RPC timeout: ${method}`)), timeoutMs);
      this.pending.set(id, (msg) => {
        clearTimeout(t);
        if (msg.error) rej(new Error(`${method}: ${msg.error.message}`));
        else res(msg.result);
      });
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  notify(method, params = {}) {
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  }

  async call(name, args) {
    const r = await this.rpc('tools/call', { name, arguments: args });
    return { isError: Boolean(r.isError), text: r.content?.[0]?.text || '' };
  }

  async close() {
    this.child.stdin.end();
    await new Promise((r) => this.child.on('close', r));
  }
}

async function runHook(inputObj) {
  return new Promise((res, rej) => {
    const t0 = performance.now();
    const child = spawn(process.execPath, [HOOK], { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d.toString('utf8'); });
    child.on('close', (code) => {
      try {
        const raw = out.trim();
        res({ code, elapsedMs: performance.now() - t0, bytes: Buffer.byteLength(raw, 'utf8'), json: JSON.parse(raw), raw });
      } catch (e) { rej(e); }
    });
    child.stdin.end(typeof inputObj === 'string' ? inputObj : JSON.stringify(inputObj));
  });
}

async function main() {
  const ws = mkdtempSync('/tmp/agy-turbo-suite-');
  const results = [];
  const pass = (name, detail = '') => results.push({ name, status: 'PASS', detail });

  try {
    // Prepare temp git workspace
    mkdirSync(join(ws, 'src'), { recursive: true });
    mkdirSync(join(ws, '.git'), { recursive: true });
    writeFileSync(join(ws, 'package.json'), JSON.stringify({ name: 'fixture', scripts: { test: 'echo ok', build: 'echo built' } }), 'utf8');
    writeFileSync(join(ws, 'src', 'math.js'), 'export function add(a, b) {\n  return a + b;\n}\nexport function mul(a, b) {\n  return a * b;\n}\n', 'utf8');
    writeFileSync(join(ws, 'src', 'app.js'), "import { add } from './math.js';\nexport function runApp() {\n  return add(2, 3);\n}\n", 'utf8');
    writeFileSync(join(ws, 'src', 'math.test.js'), "import { add } from './math.js';\nif (add(1, 2) !== 3) throw new Error('fail');\n", 'utf8');
    execFileSync('git', ['init', '-q'], { cwd: ws });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: ws });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: ws });
    execFileSync('git', ['add', '.'], { cwd: ws });
    execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: ws });

    // Test 1: Quota & Token Overhead Budget
    const client = new McpClient(SERVER);
    const init = await client.rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } });
    assert.equal(init.serverInfo.version, '1.3.0');
    client.notify('notifications/initialized');

    const list = await client.rpc('tools/list');
    const schemaBytes = Buffer.byteLength(JSON.stringify(list.tools), 'utf8');
    const rulesBytes = Buffer.byteLength(readFileSync(join(REPO, 'rules', 'AGENTS.md'), 'utf8'), 'utf8');
    const hookReal = await runHook({ workspacePaths: [ws] });
    const totalFixedBytes = schemaBytes + rulesBytes + hookReal.bytes;

    assert.ok(schemaBytes <= 3500, `tools/list too large: ${schemaBytes} B > 3500 B`);
    assert.ok(rulesBytes <= 1900, `rules/AGENTS.md too large: ${rulesBytes} B > 1900 B`);
    assert.ok(hookReal.bytes <= 950, `SessionStart too large: ${hookReal.bytes} B > 950 B`);
    assert.ok(totalFixedBytes <= 6350, `Total fixed overhead too large: ${totalFixedBytes} B > 6350 B`);
    pass('Quota & Token Overhead Budget', `rules=${rulesBytes}B, schemas=${schemaBytes}B, hook=${hookReal.bytes}B, total=${totalFixedBytes}B (~${Math.round(totalFixedBytes / 4)} tok)`);

    // Test 2: Zero Personal Path Leak Audit
    const forbiddenUserPrefix = ['', 'Users', ''].join('/');
    const currentUsername = userInfo().username;
    for (const file of walkRepoFiles(REPO)) {
      const txt = readFileSync(file, 'utf8');
      assert.ok(!txt.includes(forbiddenUserPrefix), `Forbidden personal path prefix found in ${file}`);
      if (currentUsername && currentUsername.length > 3) {
        assert.ok(!txt.includes(currentUsername), `Forbidden username found in ${file}`);
      }
    }
    pass('Zero Personal Path Leak Audit', `scanned ${walkRepoFiles(REPO).length} repo files`);

    // Test 3: Complete 6-Tool Functional & Security Matrix
    const searchRes = await client.call('turbo_search', {
      cwd: ws,
      queries: [
        { type: 'tree', pattern: '.' },
        { type: 'text', pattern: 'runApp', hydrate: true },
        { type: 'regex', pattern: 'export function \\w+', enclosing: true },
        { type: 'symbol', pattern: 'mul' },
        { type: 'related', pattern: 'src/math.js' },
        { type: 'glob', pattern: '*.js' },
        { type: 'fuzzy', pattern: 'math.test' },
        { type: 'git', pattern: 'status --short' }
      ]
    });
    assert.ok(!searchRes.isError, searchRes.text);
    assert.ok(searchRes.text.includes('FSEvents-watched'));
    assert.ok(searchRes.text.includes('[hydrated_outlines]'));
    assert.ok(searchRes.text.includes('=== src/app.js:L'));
    assert.ok(searchRes.text.includes('outgoing_imports:'));
    assert.ok(searchRes.text.includes('math.test.js'));
    assert.ok(Buffer.byteLength(searchRes.text, 'utf8') <= 8400);

    const out1 = await client.call('turbo_outline', { cwd: ws, paths: ['src/math.js', 'src/app.js'], includeImports: true, slices: [{ path: 'src/math.js', ranges: [[1, 3]] }] });
    assert.ok(!out1.isError && out1.text.includes('imports:./math.js') && out1.text.includes('-- L1-3 --'));
    const out2 = await client.call('turbo_outline', { cwd: ws, paths: ['src/math.js', 'src/app.js'] });
    assert.ok(out2.text.includes(',L1'));

    // Edit: dryRun + diff
    const dry = await client.call('turbo_edit', { cwd: ws, edits: [{ path: 'src/math.js', hunks: [{ target: 'return a + b;', replacement: 'return a + b + 0;' }] }], dryRun: true, diff: true });
    assert.ok(!dry.text.includes('\n  '), 'JSON output should be compact');
    const dryObj = JSON.parse(dry.text);
    assert.equal(dryObj.ok, true);
    assert.ok(dryObj.committed[0].diff.includes('+ L2:'));

    // Edit: atomic rollback when 2nd file fails
    const rollback = await client.call('turbo_edit', {
      cwd: ws,
      edits: [
        { path: 'src/math.js', hunks: [{ target: 'return a + b;', replacement: 'return a + b + 99;' }] },
        { path: 'src/app.js', hunks: [{ target: 'NON_EXISTENT_TARGET', replacement: 'x' }] }
      ]
    });
    assert.equal(JSON.parse(rollback.text).ok, false);
    assert.ok(!readFileSync(join(ws, 'src', 'math.js'), 'utf8').includes('99'), 'Atomic rollback failed');

    // Edit: security boundary rejections
    const esc = await client.call('turbo_edit', { cwd: ws, edits: [{ path: '../escape.txt', create: 'x' }] });
    assert.equal(JSON.parse(esc.text).ok, false);
    const gitEsc = await client.call('turbo_edit', { cwd: ws, edits: [{ path: '.git/config', hunks: [{ target: 'a', replacement: 'b' }] }] });
    assert.equal(JSON.parse(gitEsc.text).ok, false);

    // Edit: real commit + inline verify
    const commit = await client.call('turbo_edit', {
      cwd: ws,
      edits: [{ path: 'src/math.js', hunks: [{ target: 'return a * b;', replacement: 'return (a * b);' }] }],
      verify: 'node src/math.test.js'
    });
    const commitObj = JSON.parse(commit.text);
    assert.equal(commitObj.ok, true);
    assert.equal(commitObj.verify.ok, true);

    // bg_run: concurrency gate (start 4 short jobs -> running<=3, queued>=1) + wait + cancel + batch
    const j1 = JSON.parse((await client.call('bg_run', { action: 'start', cwd: ws, command: 'sleep 0.25 && echo j1', name: 'j1' })).text);
    const j2 = JSON.parse((await client.call('bg_run', { action: 'start', cwd: ws, command: 'sleep 0.25 && echo j2', name: 'j2' })).text);
    const j3 = JSON.parse((await client.call('bg_run', { action: 'start', cwd: ws, command: 'sleep 0.25 && echo j3', name: 'j3' })).text);
    const j4 = JSON.parse((await client.call('bg_run', { action: 'start', cwd: ws, command: 'sleep 0.25 && echo j4', name: 'j4' })).text);
    const stNow = JSON.parse((await client.call('bg_run', { action: 'status' })).text);
    assert.ok(!JSON.stringify(stNow).includes('\n  '), 'bg_run status should be compact');
    assert.ok(stNow.running <= 3 && stNow.queued >= 1, `Expected concurrency gate <=3 running, got ${JSON.stringify(stNow)}`);
    const waited = JSON.parse((await client.call('bg_run', { action: 'wait', jobIds: [j1.jobId, j2.jobId, j3.jobId, j4.jobId], timeoutSec: 5 })).text);
    assert.equal(waited.filter((x) => x.status === 'done').length, 4);

    const jKill = JSON.parse((await client.call('bg_run', { action: 'start', cwd: ws, command: 'sleep 10', name: 'killme' })).text);
    const jCancel = JSON.parse((await client.call('bg_run', { action: 'cancel', jobId: jKill.jobId })).text);
    assert.equal(jCancel.status, 'running'); // cancel requested
    const batch = JSON.parse((await client.call('bg_run', { action: 'batch', cwd: ws, commands: [{ command: 'echo a' }, { command: 'echo b' }] })).text);
    assert.equal(batch.length, 2);

    // checkpoint + sys_perf
    const cpSave = JSON.parse((await client.call('checkpoint', { action: 'save', cwd: ws, goal: 'test', completed: ['c1'], nextSteps: ['n1'] })).text);
    assert.equal(cpSave.ok, true);
    const cpLoad = JSON.parse((await client.call('checkpoint', { action: 'load', cwd: ws })).text);
    assert.equal(cpLoad.found, true);
    const cpPrune = JSON.parse((await client.call('checkpoint', { action: 'prune', cwd: ws })).text);
    assert.equal(cpPrune.ok, true);

    const perf = JSON.parse((await client.call('sys_perf', {})).text);
    assert.ok(perf.machine && perf.accelerators.watchedWorkspaces.length >= 1 && perf.metrics.totalBatchedOps >= 10);
    pass('Complete 6-Tool Functional & Security Matrix', `batchedOps=${perf.metrics.totalBatchedOps}, turnsSaved=${perf.metrics.estimatedTurnsSaved}`);

    // Test 4: FSEvents Live Auto-Invalidation
    const treeBefore = await client.call('turbo_search', { cwd: ws, queries: [{ type: 'tree', pattern: '.' }] });
    assert.ok(!treeBefore.text.includes('fresh-added.js'));
    writeFileSync(join(ws, 'src', 'fresh-added.js'), 'export const freshToken = 42;\n', 'utf8');
    let sawFresh = false;
    for (let attempt = 0; attempt < 15; attempt += 1) {
      await new Promise((r) => setTimeout(r, 60));
      const check = await client.call('turbo_search', { cwd: ws, queries: [{ type: 'glob', pattern: '*fresh*' }, { type: 'text', pattern: 'freshToken' }] });
      if (check.text.includes('fresh-added.js')) {
        sawFresh = true;
        break;
      }
    }
    assert.ok(sawFresh, 'FSEvents did not invalidate workspace cache after new file creation');
    pass('FSEvents Live Auto-Invalidation', 'new file discovered automatically');

    // Test 5: SessionStart Fail-Open Contract
    assert.ok(hookReal.json.injectSteps?.[0]?.systemMessage?.systemMessage?.includes('scripts:'));
    const hookEmpty = await runHook('');
    assert.deepEqual(hookEmpty.json, {});
    const hookBad = await runHook('{not-json');
    assert.deepEqual(hookBad.json, {});
    const hookHome = await runHook({ workspacePaths: [homedir()] });
    assert.deepEqual(hookHome.json, {});
    pass('SessionStart Contract & Fail-Open', `valid hook ${hookReal.elapsedMs.toFixed(1)}ms, ${hookReal.bytes}B`);

    assert.equal(client.stderr, '', `Unexpected MCP stderr: ${client.stderr}`);
    await client.close();

    console.log(JSON.stringify({ ok: true, passed: results.length, results }, null, 2));
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
