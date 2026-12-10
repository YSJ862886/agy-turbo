/**
 * 16GB Apple-Silicon-aware background job scheduler, batch runner,
 * phase-handoff checkpointing, and system performance telemetry.
 */
import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { assertInsideCwd, foldHeadTail, getCacheDir, getSpillDir, resolveRgBinary, rotateSpills, stripAnsi } from './core.mjs';

const execFileAsync = promisify(execFile);

export const MAX_CONCURRENT_JOBS = 3; // Tuned for 16 GB RAM Mac (Electron + Node + Compilers)
export const MAX_BATCH_CONCURRENCY = 6;
const RING_CAP_BYTES = 512 * 1024;
const FREE_MEM_FLOOR_BYTES = 64 * 1024 * 1024; // macOS keeps free pages low due to file cache; throttle only under <64MB truly free

function buildEnv(overrideCi = undefined) {
  const env = { ...process.env };
  const extraPath = `${join(homedir(), '.local', 'bin')}:${join(homedir(), '.local', 'node', 'bin')}`;
  if (!String(env.PATH || '').includes(extraPath)) {
    env.PATH = `${extraPath}:${env.PATH || '/usr/bin:/bin:/usr/sbin:/sbin'}`;
  }
  if (overrideCi !== undefined) env.CI = overrideCi;
  else if (env.CI === undefined) env.CI = '1';
  return env;
}

export class JobScheduler {
  constructor() {
    this.jobs = new Map();
    this.queue = [];
    this.seq = 0;
  }

  runningCount() {
    let n = 0;
    for (const j of this.jobs.values()) if (j.status === 'running') n += 1;
    return n;
  }

  canLaunchNow() {
    if (this.runningCount() >= MAX_CONCURRENT_JOBS) return false;
    if (this.runningCount() >= 1 && os.freemem() < FREE_MEM_FLOOR_BYTES) return false;
    return true;
  }

  _appendLog(job, chunk) {
    const str = stripAnsi(chunk.toString('utf8'));
    job.log = (job.log + str).slice(-RING_CAP_BYTES);
    job.bytes += Buffer.byteLength(str, 'utf8');
  }

  _launch(job) {
    job.status = 'running';
    job.startedAt = Date.now();
    const child = spawn('/bin/zsh', ['-c', job.command], {
      cwd: job.cwd,
      env: buildEnv(),
      stdio: ['ignore', 'pipe', 'pipe']
    });
    job.pid = child.pid;
    job.child = child;
    child.stdout.on('data', (d) => this._appendLog(job, d));
    child.stderr.on('data', (d) => this._appendLog(job, d));

    const timer = setTimeout(() => {
      if (job.status === 'running') {
        job.timedOut = true;
        this._killChild(job);
      }
    }, job.timeoutSec * 1000);
    timer.unref?.();

    const finish = (code, signal) => {
      clearTimeout(timer);
      if (job.status === 'running') {
        job.status = job.timedOut ? 'timeout' : (job.canceled ? 'canceled' : (code === 0 ? 'done' : 'failed'));
      }
      job.exitCode = code;
      job.signal = signal || null;
      job.finishedAt = Date.now();
      job.child = null;
      for (const w of job.waiters.splice(0)) w();
      this._drainQueue();
    };

    child.on('error', (err) => {
      this._appendLog(job, `\n[spawn error] ${err.message}\n`);
      finish(-1, null);
    });
    child.on('close', finish);
  }

  _killChild(job) {
    if (!job.child) return;
    try { job.child.kill('SIGTERM'); } catch { }
    const killer = setTimeout(() => {
      if (job.child) {
        try { job.child.kill('SIGKILL'); } catch { }
      }
    }, 1500);
    killer.unref?.();
  }

  _drainQueue() {
    while (this.queue.length > 0 && this.canLaunchNow()) {
      const next = this.queue.shift();
      if (next && next.status === 'queued') this._launch(next);
    }
  }

  start({ command, cwd, name, timeoutSec = 300 }) {
    const resolvedCwd = resolve(cwd || process.cwd());
    const id = `job-${++this.seq}-${Date.now().toString(36).slice(-4)}`;
    const job = {
      id,
      name: name || command.slice(0, 40),
      command,
      cwd: resolvedCwd,
      timeoutSec: Math.min(Math.max(Number(timeoutSec || 300), 5), 1800),
      status: 'queued',
      pid: null,
      exitCode: null,
      signal: null,
      timedOut: false,
      canceled: false,
      createdAt: Date.now(),
      startedAt: null,
      finishedAt: null,
      bytes: 0,
      log: '',
      child: null,
      waiters: []
    };
    this.jobs.set(id, job);
    if (this.canLaunchNow()) this._launch(job);
    else this.queue.push(job);
    return this.summarize(job, false);
  }

  summarize(job, includeOutput = true) {
    const elapsedMs = (job.finishedAt || Date.now()) - (job.startedAt || job.createdAt);
    const out = {
      jobId: job.id,
      name: job.name,
      status: job.status,
      pid: job.pid,
      exitCode: job.exitCode,
      elapsedMs,
      outputBytes: job.bytes
    };
    if (includeOutput && job.log) {
      out.output = foldHeadTail(job.log, 4000).text;
    }
    return out;
  }

  status(jobId) {
    if (jobId) {
      const job = this.jobs.get(jobId);
      if (!job) throw new Error(`Unknown jobId: ${jobId}`);
      return this.summarize(job, true);
    }
    return {
      maxConcurrent: MAX_CONCURRENT_JOBS,
      running: this.runningCount(),
      queued: this.queue.length,
      jobs: Array.from(this.jobs.values()).slice(-15).map((j) => this.summarize(j, false))
    };
  }

  async wait({ jobId, jobIds, timeoutSec = 30 }) {
    const ids = Array.isArray(jobIds) ? jobIds : (jobId ? [jobId] : []);
    if (ids.length === 0) throw new Error('wait requires jobId or jobIds');
    const targets = ids.map((id) => {
      const j = this.jobs.get(id);
      if (!j) throw new Error(`Unknown jobId: ${id}`);
      return j;
    });
    // Strictly cap < 36s so main turn never exceeds 60s Prompt Cache TTL
    const budgetMs = Math.min(Math.max(Number(timeoutSec || 30), 1), 35) * 1000;
    const deadline = Date.now() + budgetMs;

    while (targets.some((j) => j.status === 'running' || j.status === 'queued')) {
      const left = deadline - Date.now();
      if (left <= 0) break;
      await Promise.race([
        ...targets
          .filter((j) => j.status === 'running' || j.status === 'queued')
          .map((j) => new Promise((res) => {
            j.waiters.push(res);
          })),
        new Promise((res) => setTimeout(res, left))
      ]);
    }
    return targets.map((j) => this.summarize(j, true));
  }

  cancel(jobId) {
    const job = this.jobs.get(jobId);
    if (!job) throw new Error(`Unknown jobId: ${jobId}`);
    job.canceled = true;
    if (job.status === 'queued') {
      job.status = 'canceled';
      job.finishedAt = Date.now();
      this.queue = this.queue.filter((j) => j.id !== jobId);
    } else if (job.status === 'running') {
      this._killChild(job);
    }
    return this.summarize(job, false);
  }

  async batch({ commands, cwd, concurrency = 6, timeoutSec = 35, failFast = false, outputMode = 'compact' }) {
    const list = (commands || []).slice(0, 10);
    const poolSize = Math.min(Math.max(Number(concurrency || 6), 1), MAX_BATCH_CONCURRENCY);
    const perCmdMs = Math.min(Math.max(Number(timeoutSec || 35), 1), 45) * 1000;
    const results = new Array(list.length);
    let cursor = 0;
    let aborted = false;

    const runOne = async (idx) => {
      const item = typeof list[idx] === 'string' ? { command: list[idx] } : list[idx];
      const cmdCwd = resolve(item.cwd || cwd || process.cwd());
      const t0 = performance.now();
      try {
        const { stdout, stderr } = await execFileAsync('/bin/zsh', ['-c', item.command], {
          cwd: cmdCwd,
          env: buildEnv(),
          timeout: perCmdMs,
          maxBuffer: 2 * 1024 * 1024
        });
        const combined = [stdout, stderr].filter(Boolean).join('\n').trim();
        results[idx] = {
          name: item.name || item.command.slice(0, 50),
          ok: true,
          exitCode: 0,
          elapsedMs: Math.round(performance.now() - t0),
          ...(outputMode === 'full' && combined ? { output: foldHeadTail(combined, 1800).text } : {})
        };
      } catch (err) {
        if (failFast) aborted = true;
        const combined = [err.stdout, err.stderr, err.message].filter(Boolean).join('\n').trim();
        results[idx] = {
          name: item.name || item.command.slice(0, 50),
          ok: false,
          exitCode: typeof err.code === 'number' ? err.code : 1,
          elapsedMs: Math.round(performance.now() - t0),
          output: foldHeadTail(combined, 2500).text
        };
      }
    };

    const workers = Array.from({ length: Math.min(poolSize, list.length) }, async () => {
      while (!aborted) {
        const idx = cursor++;
        if (idx >= list.length) break;
        await runOne(idx);
      }
    });
    await Promise.all(workers);
    return results.filter(Boolean);
  }

  shutdownAll() {
    this.queue = [];
    for (const job of this.jobs.values()) {
      if (job.status === 'running') {
        job.canceled = true;
        this._killChild(job);
      }
    }
  }
}

export function handleCheckpoint({ action = 'save', cwd, name = 'latest', goal = '', completed = [], modifiedFiles = [], decisions = [], nextSteps = [] }, scheduler) {
  const handoffDir = join(getCacheDir(), 'handoffs');
  mkdirSync(handoffDir, { recursive: true });
  const safeName = String(name || 'latest').replace(/[^A-Za-z0-9._-]/g, '_');
  const workspaceCard = cwd ? join(resolve(cwd), '.agents', 'handoff.md') : null;
  const cacheCard = join(handoffDir, `${safeName}.md`);

  if (action === 'prune') {
    const freed = rotateSpills(getSpillDir());
    const dbPath = join(homedir(), '.gemini', 'antigravity', 'conversation_summaries.db');
    const dbBytes = existsSync(dbPath) ? statSync(dbPath).size : 0;
    return { ok: true, action: 'prune', freedBytes: freed, summaryDbBytes: dbBytes };
  }

  if (action === 'load') {
    const target = (workspaceCard && existsSync(workspaceCard)) ? workspaceCard : (existsSync(cacheCard) ? cacheCard : null);
    if (!target) return { ok: true, found: false, content: '' };
    return { ok: true, found: true, path: target, content: readFileSync(target, 'utf8') };
  }

  const activeJobs = scheduler ? scheduler.status().jobs.filter((j) => j.status === 'running' || j.status === 'queued') : [];
  const lines = [
    `# Phase Handoff (${new Date().toISOString()})`,
    goal ? `**Goal:** ${goal}` : '',
    completed.length ? `**Completed:**\n${completed.map((x) => `- ${x}`).join('\n')}` : '',
    modifiedFiles.length ? `**Modified:** ${modifiedFiles.join(', ')}` : '',
    decisions.length ? `**Decisions:**\n${decisions.map((x) => `- ${x}`).join('\n')}` : '',
    nextSteps.length ? `**Next:**\n${nextSteps.map((x) => `- ${x}`).join('\n')}` : '',
    activeJobs.length ? `**Active BG Jobs:** ${activeJobs.map((j) => `${j.jobId}(${j.status})`).join(', ')}` : ''
  ].filter(Boolean);
  const body = lines.join('\n\n').slice(0, 2000) + '\n';

  writeFileSync(cacheCard, body, 'utf8');
  let savedPath = cacheCard;
  if (workspaceCard) {
    try {
      assertInsideCwd('.agents/handoff.md', cwd);
      mkdirSync(join(resolve(cwd), '.agents'), { recursive: true });
      writeFileSync(workspaceCard, body, 'utf8');
      savedPath = workspaceCard;
    } catch { }
  }
  return { ok: true, action: 'save', path: savedPath, bytes: Buffer.byteLength(body, 'utf8') };
}

export function getSysPerf({ scheduler, searchCache, outlineCache, workspaceIndex = null, metrics = null }) {
  const cpus = os.cpus();
  const dbPath = join(homedir(), '.gemini', 'antigravity', 'conversation_summaries.db');
  const spillDir = getSpillDir();
  let spillFiles = 0;
  try { if (existsSync(spillDir)) spillFiles = readdirSync(spillDir).length; } catch { }
  const mem = process.memoryUsage();
  const totalRamGb = Number((os.totalmem() / (1024 ** 3)).toFixed(1));
  const freeRamGb = Number((os.freemem() / (1024 ** 3)).toFixed(2));
  const rgBin = resolveRgBinary();
  const wsStats = workspaceIndex ? workspaceIndex.stats() : null;

  return {
    machine: {
      arch: process.arch,
      cpu: cpus[0]?.model || 'Apple Silicon',
      cores: cpus.length,
      loadAvg1m: Number(os.loadavg()[0].toFixed(2)),
      totalRamGb,
      freeRamGb,
      nodeVersion: process.version,
      mcpRssMb: Number((mem.rss / (1024 * 1024)).toFixed(1))
    },
    accelerators: {
      ripgrep: rgBin || 'missing (using Node fallback)',
      searchCache: searchCache.stats(),
      outlineCache: outlineCache.stats(),
      ...(wsStats ? {
        watchedWorkspaces: wsStats.watchedWorkspaces,
        treeCache: wsStats.treeCache,
        fileListCache: wsStats.fileListCache
      } : {})
    },
    ...(metrics ? { metrics } : {}),
    scheduler: scheduler.status(),
    storage: {
      spillFiles,
      summaryDbKb: existsSync(dbPath) ? Math.round(statSync(dbPath).size / 1024) : 0
    }
  };
}
