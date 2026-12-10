#!/usr/bin/env node
/**
 * 20-iteration reproducible Before-vs-After statistical benchmark + quota audit.
 * Generates an isolated synthetic 621-file repository in /tmp so results are
 * 100% reproducible on any machine without external fixtures.
 */
import { execFile, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { LruCache, WorkspaceIndex, extractOutlinesParallel, resolveRgBinary, runSearchQuery } from './core.mjs';
import { JobScheduler } from './scheduler.mjs';

const execFileAsync = promisify(execFile);
const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '..');
const ITERATIONS = 20;

function statsOf(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const sum = sorted.reduce((a, b) => a + b, 0);
  const p50 = sorted[Math.floor(sorted.length * 0.5)];
  const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))];
  return {
    p50Ms: Number(p50.toFixed(3)),
    p95Ms: Number(p95.toFixed(3)),
    meanMs: Number((sum / sorted.length).toFixed(3))
  };
}

function walkCode(dir, out = []) {
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === '.git' || ent.name === 'node_modules') continue;
    const p = join(dir, ent.name);
    if (ent.isDirectory()) walkCode(p, out);
    else if (ent.isFile() && /\.(js|ts|py|md|json)$/.test(ent.name)) out.push(p);
  }
  return out;
}

function createSyntheticRepo(root) {
  mkdirSync(join(root, 'src', 'modules'), { recursive: true });
  mkdirSync(join(root, 'tests'), { recursive: true });
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'bench-fixture', scripts: { test: 'node tests/run.js', build: 'echo ok' } }), 'utf8');
  for (let i = 0; i < 600; i += 1) {
    const dir = join(root, 'src', 'modules', `pkg_${i % 20}`);
    mkdirSync(dir, { recursive: true });
    const body = Array.from({ length: 80 }, (_, line) =>
      `export function handler_${i}_${line}(input) { return input + ${i + line}; }`).join('\n');
    const needleLine = i % 50 === 0 ? `\nexport const AGY_TURBO_BENCH_MARKER_${i % 5} = ${i};\n` : '';
    writeFileSync(join(dir, `mod_${i}.js`), `${body}${needleLine}`, 'utf8');
  }
  for (let i = 0; i < 20; i += 1) {
    writeFileSync(join(root, 'tests', `suite_${i}.test.js`), `export function testCase_${i}() { return ${i}; }\n`, 'utf8');
  }
}

async function measureQuotaOverhead(fixtureDir) {
  const rulesBytes = Buffer.byteLength(readFileSync(join(REPO, 'rules', 'AGENTS.md'), 'utf8'), 'utf8');
  const schemaBytes = await new Promise((res, rej) => {
    const c = spawn(process.execPath, [join(HERE, 'server.mjs')], { stdio: ['pipe', 'pipe', 'pipe'] });
    let buf = '';
    c.stdout.on('data', (d) => {
      buf += d.toString('utf8');
      for (const l of buf.split('\n')) {
        if (!l.trim()) continue;
        const m = JSON.parse(l);
        if (m.id === 2) {
          c.stdin.end();
          res(Buffer.byteLength(JSON.stringify(m.result.tools), 'utf8'));
        }
      }
    });
    c.on('error', rej);
    c.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'bench', version: '1.0' } } }) + '\n');
    c.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\n');
  });

  const hookBytes = await new Promise((res, rej) => {
    const c = spawn(process.execPath, [join(HERE, 'session-start.mjs')], { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    c.stdout.on('data', (d) => { out += d.toString('utf8'); });
    c.on('close', () => res(Buffer.byteLength(out.trim(), 'utf8')));
    c.on('error', rej);
    c.stdin.end(JSON.stringify({ workspacePaths: [fixtureDir] }));
  });

  const totalBytes = rulesBytes + schemaBytes + hookBytes;
  const estTokens = Math.round(totalBytes / 4);
  return {
    rulesBytes,
    schemaBytes,
    sessionStartBytes: hookBytes,
    totalFixedBytes: totalBytes,
    estUncachedTokens: estTokens,
    estCachedEqTokensPerTurn: Math.round(estTokens * 0.1)
  };
}

async function main() {
  const fixtureDir = mkdtempSync('/tmp/agy-turbo-bench-');
  const workspaceIndex = new WorkspaceIndex(4);
  const scheduler = new JobScheduler();
  try {
    createSyntheticRepo(fixtureDir);
    const needles = [0, 1, 2, 3, 4].map((n) => `AGY_TURBO_BENCH_MARKER_${n}`);
    const sample10 = walkCode(join(fixtureDir, 'src')).slice(0, 10);

    // Warmup 1 pass
    await runSearchQuery({ type: 'text', pattern: needles[0], maxResults: 20 }, fixtureDir, new LruCache(64), workspaceIndex);

    const dirBefore = [];
    const dirColdAfter = [];
    const dirWarmAfter = [];

    const searchBefore = [];
    const searchColdAfter = [];
    const searchWarmAfter = [];

    const inspectBefore = [];
    const inspectColdAfter = [];
    const inspectWarmAfter = [];
    let fullReadBytes = 0;
    let outlineBytes = 0;

    const checksBefore = [];
    const checksAfter = [];
    const checkCmds = [0, 1, 2, 3].map((i) => ({ command: `sleep 0.05 && echo ok_${i}` }));

    for (let i = 0; i < ITERATIONS; i += 1) {
      // 1. Directory Structure Inspection
      const tFind = performance.now();
      await execFileAsync('find', ['.', '-maxdepth', '2', '-not', '-path', '*/.*'], { cwd: fixtureDir });
      dirBefore.push(performance.now() - tFind);

      workspaceIndex.invalidate(fixtureDir);
      const tTreeCold = performance.now();
      await runSearchQuery({ type: 'tree', pattern: '.' }, fixtureDir, new LruCache(64), workspaceIndex);
      dirColdAfter.push(performance.now() - tTreeCold);

      const tTreeWarm = performance.now();
      await runSearchQuery({ type: 'tree', pattern: '.' }, fixtureDir, new LruCache(64), workspaceIndex);
      dirWarmAfter.push(performance.now() - tTreeWarm);

      // 2. Multi-Query Code Search (5 Queries)
      const tGrepSeq = performance.now();
      for (const n of needles) {
        await execFileAsync('/usr/bin/grep', ['-rn', n, 'src'], { cwd: fixtureDir }).catch(() => ({ stdout: '' }));
      }
      searchBefore.push(performance.now() - tGrepSeq);

      const sc = new LruCache(64);
      const tRgBatchCold = performance.now();
      await Promise.all(needles.map((pattern) => runSearchQuery({ type: 'text', pattern, maxResults: 20 }, fixtureDir, sc, workspaceIndex)));
      searchColdAfter.push(performance.now() - tRgBatchCold);

      const tRgBatchWarm = performance.now();
      await Promise.all(needles.map((pattern) => runSearchQuery({ type: 'text', pattern, maxResults: 20 }, fixtureDir, sc, workspaceIndex)));
      searchWarmAfter.push(performance.now() - tRgBatchWarm);

      // 3. Inspecting 10 Source Files
      const tFull = performance.now();
      let bFull = 0;
      for (const f of sample10) bFull += Buffer.byteLength(readFileSync(f, 'utf8'), 'utf8');
      inspectBefore.push(performance.now() - tFull);
      fullReadBytes = bFull;

      const oc = new LruCache(64);
      const tOutCold = performance.now();
      const outlines = await extractOutlinesParallel(sample10, fixtureDir, oc);
      inspectColdAfter.push(performance.now() - tOutCold);
      outlineBytes = Buffer.byteLength(outlines.map((o) => `${o.path}\n${o.symbols.join('\n')}`).join('\n'), 'utf8');

      const tOutWarm = performance.now();
      await extractOutlinesParallel(sample10, fixtureDir, oc);
      inspectWarmAfter.push(performance.now() - tOutWarm);

      // 4. 4 Independent Shell Checks
      const tChkSeq = performance.now();
      for (const c of checkCmds) {
        await execFileAsync('/bin/zsh', ['-c', c.command], { cwd: fixtureDir });
      }
      checksBefore.push(performance.now() - tChkSeq);

      const tChkPar = performance.now();
      await scheduler.batch({ commands: checkCmds, cwd: fixtureDir, concurrency: 4 });
      checksAfter.push(performance.now() - tChkPar);
    }

    const quota = await measureQuotaOverhead(fixtureDir);
    const dB = statsOf(dirBefore);
    const dCA = statsOf(dirColdAfter);
    const dWA = statsOf(dirWarmAfter);

    const sB = statsOf(searchBefore);
    const sCA = statsOf(searchColdAfter);
    const sWA = statsOf(searchWarmAfter);

    const iB = statsOf(inspectBefore);
    const iCA = statsOf(inspectColdAfter);
    const iWA = statsOf(inspectWarmAfter);

    const cB = statsOf(checksBefore);
    const cA = statsOf(checksAfter);

    console.log(JSON.stringify({
      environment: {
        arch: process.arch,
        cpu: os.cpus()[0]?.model || 'unknown',
        cores: os.cpus().length,
        totalRamGb: Number((os.totalmem() / (1024 ** 3)).toFixed(1)),
        nodeVersion: process.version,
        ripgrep: resolveRgBinary() ? 'available' : 'node-fallback',
        fixtureFiles: 621,
        iterations: ITERATIONS
      },
      quotaOverhead: quota,
      beforeVsAfter: {
        dirLayout: {
          beforeFind: dB,
          afterTreeCold: { ...dCA, p50Speedup: `${Number((dB.p50Ms / Math.max(dCA.p50Ms, 0.001)).toFixed(1))}x` },
          afterTreeWarm: { ...dWA, p50Speedup: `${Number((dB.p50Ms / Math.max(dWA.p50Ms, 0.001)).toFixed(0))}x` }
        },
        search5Queries: {
          beforeGrepSeq: sB,
          afterRgBatchCold: { ...sCA, p50Speedup: `${Number((sB.p50Ms / Math.max(sCA.p50Ms, 0.001)).toFixed(1))}x` },
          afterL1BatchWarm: { ...sWA, p50Speedup: `${Number((sB.p50Ms / Math.max(sWA.p50Ms, 0.001)).toFixed(0))}x` }
        },
        inspect10Files: {
          beforeFullRead: { ...iB, bytes: fullReadBytes, estTokens: Math.round(fullReadBytes / 4) },
          afterOutlineCold: { ...iCA, bytes: outlineBytes, estTokens: Math.round(outlineBytes / 4), tokenReductionPct: Number(((1 - outlineBytes / fullReadBytes) * 100).toFixed(1)) },
          afterOutlineWarm: { ...iWA, p50SpeedupVsCold: `${Number((iCA.p50Ms / Math.max(iWA.p50Ms, 0.001)).toFixed(1))}x`, p50SpeedupVsFullRead: `${Number((iB.p50Ms / Math.max(iWA.p50Ms, 0.001)).toFixed(1))}x` }
        },
        checks4Commands: {
          beforeSeqZsh: cB,
          afterBatchParallel: { ...cA, p50Speedup: `${Number((cB.p50Ms / Math.max(cA.p50Ms, 0.001)).toFixed(1))}x` }
        }
      }
    }, null, 2));
  } finally {
    scheduler.shutdownAll();
    workspaceIndex.closeAll();
    rmSync(fixtureDir, { recursive: true, force: true });
  }
}

void main();
