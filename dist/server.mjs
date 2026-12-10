/**
 * Zero-dependency, quota-lean Stdio MCP Server for agy-turbo.
 */
import { execFile } from 'node:child_process';
import { createInterface } from 'node:readline';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import {
  DEFAULT_INLINE_BYTES,
  LruCache,
  MAX_INLINE_BYTES,
  WorkspaceIndex,
  applyTurboEdits,
  extractOutline,
  extractOutlinesParallel,
  foldHeadTail,
  runSearchQuery
} from './core.mjs';
import { JobScheduler, getSysPerf, handleCheckpoint } from './scheduler.mjs';

const execFileAsync = promisify(execFile);
const SUPPORTED_VERSIONS = new Set(['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']);

const searchCache = new LruCache(256);
const outlineCache = new LruCache(512);
const workspaceIndex = new WorkspaceIndex(4);
const sessionOutlined = new Set();
const scheduler = new JobScheduler();
const metrics = { totalCalls: 0, totalBatchedOps: 0, estimatedTurnsSaved: 0 };

const TOOLS = [
  {
    name: 'turbo_search',
    description: 'Batch 1-20 code/path/tree/related/git queries (rg+L1 cache).',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string' },
        queries: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              type: { type: 'string', enum: ['text', 'regex', 'symbol', 'related', 'tree', 'glob', 'fuzzy', 'git'] },
              pattern: { type: 'string' },
              path: { type: 'string' },
              glob: { type: 'string' },
              fileType: { type: 'string' },
              caseSensitive: { type: 'boolean' },
              multiline: { type: 'boolean' },
              enclosing: { type: 'boolean' },
              hydrate: { type: 'boolean' },
              contextLines: { type: 'integer' },
              outputMode: { type: 'string', enum: ['content', 'files_with_matches', 'count'] },
              sortBy: { type: 'string', enum: ['path', 'mtime'] },
              maxResults: { type: 'integer' }
            },
            required: ['type', 'pattern']
          }
        },
        maxChars: { type: 'integer' }
      },
      required: ['queries']
    }
  },
  {
    name: 'turbo_outline',
    description: 'Parallel mtime-cached outlines (<=35 files) + slices.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string' },
        paths: { type: 'array', items: { type: 'string' } },
        mode: { type: 'string', enum: ['outline', 'skeleton'] },
        includeImports: { type: 'boolean' },
        slices: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              path: { type: 'string' },
              ranges: { type: 'array', items: { type: 'array', items: { type: 'integer' } } }
            },
            required: ['path', 'ranges']
          }
        }
      }
    }
  },
  {
    name: 'turbo_edit',
    description: 'Atomic multi-file/hunk edit (<=50 files) + optional verify (<=35s).',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string' },
        edits: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              path: { type: 'string' },
              create: { type: 'string' },
              overwrite: { type: 'boolean' },
              hunks: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    target: { type: 'string' },
                    replacement: { type: 'string' },
                    startLine: { type: 'integer' },
                    endLine: { type: 'integer' },
                    replaceAll: { type: 'boolean' }
                  },
                  required: ['target', 'replacement']
                }
              }
            },
            required: ['path']
          }
        },
        bestEffort: { type: 'boolean' },
        dryRun: { type: 'boolean' },
        diff: { type: 'boolean' },
        verify: { type: 'string' }
      },
      required: ['edits']
    }
  },
  {
    name: 'bg_run',
    description: 'RAM-gated async job pool & batch runner (<60s Prompt Cache safe).',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['start', 'status', 'wait', 'cancel', 'batch'] },
        cwd: { type: 'string' },
        command: { type: 'string' },
        name: { type: 'string' },
        jobId: { type: 'string' },
        jobIds: { type: 'array', items: { type: 'string' } },
        timeoutSec: { type: 'integer' },
        commands: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              command: { type: 'string' },
              cwd: { type: 'string' }
            },
            required: ['command']
          }
        },
        concurrency: { type: 'integer' },
        failFast: { type: 'boolean' },
        outputMode: { type: 'string', enum: ['compact', 'full'] }
      },
      required: ['action']
    }
  },
  {
    name: 'checkpoint',
    description: 'Save/load <=2KB handoff (.agents/handoff.md) or prune spills.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['save', 'load', 'prune'] },
        cwd: { type: 'string' },
        name: { type: 'string' },
        goal: { type: 'string' },
        completed: { type: 'array', items: { type: 'string' } },
        modifiedFiles: { type: 'array', items: { type: 'string' } },
        decisions: { type: 'array', items: { type: 'string' } },
        nextSteps: { type: 'array', items: { type: 'string' } }
      },
      required: ['action']
    }
  },
  {
    name: 'sys_perf',
    description: 'Inspect CPU/RAM, rg, L1 caches, watchers, and job queue.',
    inputSchema: {
      type: 'object',
      properties: {}
    }
  }
];

async function handleToolCall(name, args = {}) {
  const defaultCwd = resolve(args.cwd || process.cwd());
  metrics.totalCalls += 1;

  if (name === 'turbo_search') {
    const queries = (args.queries || []).slice(0, 20);
    metrics.totalBatchedOps += queries.length;
    metrics.estimatedTurnsSaved += Math.max(0, queries.length - 1);
    const settled = await Promise.all(
      queries.map(async (q, i) => {
        try {
          const res = await runSearchQuery(q, defaultCwd, searchCache, workspaceIndex, outlineCache);
          if (res.hydratedCount > 0) metrics.estimatedTurnsSaved += 1;
          return `## Q${i + 1} [${q.type}:${q.pattern}] (${res.engine}${res.cached ? ',L1' : ''},${res.elapsedMs}ms)\n${res.output}`;
        } catch (err) {
          return `## Q${i + 1} [${q.type}:${q.pattern}] ERR\n${err.message}`;
        }
      })
    );
    const budget = Math.min(Math.max(Number(args.maxChars || DEFAULT_INLINE_BYTES), 800), MAX_INLINE_BYTES);
    return foldHeadTail(settled.join('\n\n'), budget).text;
  }

  if (name === 'turbo_outline') {
    const mode = args.mode === 'skeleton' ? 'skeleton' : 'outline';
    const includeImports = Boolean(args.includeImports);
    const paths = (args.paths || []).slice(0, 35);
    const slices = (args.slices || []).slice(0, 15);
    const ops = paths.length + slices.length;
    metrics.totalBatchedOps += ops;
    metrics.estimatedTurnsSaved += Math.max(0, ops - 1);

    const blocks = [];
    if (paths.length) {
      const outlines = await extractOutlinesParallel(paths, defaultCwd, outlineCache, { mode, includeImports });
      for (const info of outlines) {
        if (info.error) {
          blocks.push(`## ${info.path} ERR: ${info.error}`);
          continue;
        }
        const seen = sessionOutlined.has(info.path);
        sessionOutlined.add(info.path);
        const impLine = (includeImports && info.imports?.length) ? `imports:${info.imports.join(',')}\n` : '';
        blocks.push(`## ${info.path} (${info.lines ?? '?'}L${info.cached ? ',L1' : ''}${seen ? ',seen' : ''})\n${impLine}${info.symbols.join('\n') || '(none)'}`);
      }
    }
    for (const s of slices) {
      try {
        const info = extractOutline(s.path, defaultCwd, outlineCache, { mode, ranges: s.ranges });
        blocks.push(`## Slice ${s.path}\n${info.slices || ''}`);
      } catch (err) {
        blocks.push(`## Slice ${s.path} ERR: ${err.message}`);
      }
    }
    return foldHeadTail(blocks.join('\n\n') || '(empty)', DEFAULT_INLINE_BYTES).text;
  }

  if (name === 'turbo_edit') {
    const edits = (args.edits || []).slice(0, 50);
    const ops = edits.length + (args.verify ? 1 : 0);
    metrics.totalBatchedOps += ops;
    metrics.estimatedTurnsSaved += Math.max(0, ops - 1);
    const res = applyTurboEdits(
      {
        edits,
        cwd: defaultCwd,
        bestEffort: Boolean(args.bestEffort),
        dryRun: Boolean(args.dryRun),
        diff: Boolean(args.diff)
      },
      [searchCache, outlineCache]
    );
    if (res.ok && !args.dryRun) {
      workspaceIndex.invalidate(defaultCwd);
    }
    let verifyOut = null;
    if (res.ok && !args.dryRun && args.verify) {
      const t0 = performance.now();
      try {
        const { stdout, stderr } = await execFileAsync('/bin/zsh', ['-c', args.verify], {
          cwd: defaultCwd,
          env: { ...process.env, CI: process.env.CI ?? '1' },
          timeout: 35000,
          maxBuffer: 2 * 1024 * 1024
        });
        verifyOut = { ok: true, elapsedMs: Math.round(performance.now() - t0), output: foldHeadTail([stdout, stderr].filter(Boolean).join('\n'), 1800).text };
      } catch (err) {
        verifyOut = { ok: false, elapsedMs: Math.round(performance.now() - t0), output: foldHeadTail([err.stdout, err.stderr, err.message].filter(Boolean).join('\n'), 2200).text };
      }
    }
    return foldHeadTail(JSON.stringify({ ...res, ...(verifyOut ? { verify: verifyOut } : {}) }), DEFAULT_INLINE_BYTES).text;
  }

  if (name === 'bg_run') {
    const act = args.action;
    if (act === 'start') {
      if (!args.command) throw new Error('bg_run(start) requires command');
      return JSON.stringify(scheduler.start({ command: args.command, cwd: defaultCwd, name: args.name, timeoutSec: args.timeoutSec }));
    }
    if (act === 'status') {
      return foldHeadTail(JSON.stringify(scheduler.status(args.jobId)), DEFAULT_INLINE_BYTES).text;
    }
    if (act === 'wait') {
      const out = await scheduler.wait({ jobId: args.jobId, jobIds: args.jobIds, timeoutSec: args.timeoutSec });
      return foldHeadTail(JSON.stringify(out), DEFAULT_INLINE_BYTES).text;
    }
    if (act === 'cancel') {
      if (!args.jobId) throw new Error('bg_run(cancel) requires jobId');
      return JSON.stringify(scheduler.cancel(args.jobId));
    }
    if (act === 'batch') {
      const cmds = (args.commands || []).slice(0, 10);
      metrics.totalBatchedOps += cmds.length;
      metrics.estimatedTurnsSaved += Math.max(0, cmds.length - 1);
      const out = await scheduler.batch({
        commands: cmds,
        cwd: defaultCwd,
        concurrency: args.concurrency,
        timeoutSec: args.timeoutSec,
        failFast: Boolean(args.failFast),
        outputMode: args.outputMode || 'compact'
      });
      return foldHeadTail(JSON.stringify(out), DEFAULT_INLINE_BYTES).text;
    }
    throw new Error(`Unknown bg_run action: ${act}`);
  }

  if (name === 'checkpoint') {
    return JSON.stringify(handleCheckpoint(args, scheduler));
  }

  if (name === 'sys_perf') {
    return JSON.stringify(getSysPerf({ scheduler, searchCache, outlineCache, workspaceIndex, metrics }));
  }

  throw new Error(`Unknown tool: ${name}`);
}

function send(msg) {
  if (msg) process.stdout.write(`${JSON.stringify(msg)}\n`);
}

async function handleJsonRpc(msg) {
  if (!msg || typeof msg !== 'object') return;
  const { id, method, params } = msg;
  const hasId = id !== undefined && id !== null;

  try {
    if (method === 'initialize') {
      const reqVer = typeof params?.protocolVersion === 'string' ? params.protocolVersion : '';
      const protocolVersion = SUPPORTED_VERSIONS.has(reqVer) ? reqVer : '2025-03-26';
      if (hasId) {
        send({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: 'agy-turbo', version: '1.3.0' }
          }
        });
      }
      return;
    }
    if (method === 'notifications/initialized' || method === 'notifications/cancelled') return;
    if (method === 'ping') {
      if (hasId) send({ jsonrpc: '2.0', id, result: {} });
      return;
    }
    if (method === 'tools/list') {
      if (hasId) send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
      return;
    }
    if (method === 'resources/list') {
      if (hasId) send({ jsonrpc: '2.0', id, result: { resources: [] } });
      return;
    }
    if (method === 'prompts/list') {
      if (hasId) send({ jsonrpc: '2.0', id, result: { prompts: [] } });
      return;
    }
    if (method === 'tools/call') {
      const text = await handleToolCall(params?.name, params?.arguments || {});
      if (hasId) {
        send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }] } });
      }
      return;
    }
    if (hasId) {
      send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
    }
  } catch (err) {
    if (hasId) {
      if (method === 'tools/call') {
        send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: `Error: ${err.message}` }] } });
      } else {
        send({ jsonrpc: '2.0', id, error: { code: -32000, message: err.message } });
      }
    }
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  try {
    void handleJsonRpc(JSON.parse(trimmed));
  } catch (err) {
    send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: `Parse error: ${err.message}` } });
  }
});

const cleanup = () => {
  workspaceIndex.closeAll();
  scheduler.shutdownAll();
  process.exit(0);
};
rl.on('close', cleanup);
process.on('SIGTERM', cleanup);
process.on('SIGINT', cleanup);
