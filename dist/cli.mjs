#!/usr/bin/env node
/**
 * Direct CLI bridge for subagents & terminal usage (`agy-turbo`).
 */
import { resolve } from 'node:path';
import { LruCache, extractOutline, foldHeadTail, runSearchQuery } from './core.mjs';
import { JobScheduler, getSysPerf } from './scheduler.mjs';

const [, , cmd, ...rest] = process.argv;
const cwd = resolve(process.env.AGY_TURBO_CWD || process.cwd());
const searchCache = new LruCache(64);
const outlineCache = new LruCache(64);
const scheduler = new JobScheduler();

function usage() {
  console.log(`Usage: agy-turbo <search|outline|check|perf> [args]
  agy-turbo search <pattern> [--type text|regex|symbol|glob|fuzzy|git] [--path dir]
  agy-turbo outline <file1> [file2 ...]
  agy-turbo check <cmd1> [cmd2 ...]
  agy-turbo perf`);
}

async function main() {
  if (!cmd || cmd === '--help' || cmd === '-h') return usage();
  if (cmd === 'perf') {
    console.log(JSON.stringify(getSysPerf({ scheduler, searchCache, outlineCache }), null, 2));
    return;
  }
  if (cmd === 'search') {
    let type = 'text';
    let targetPath = '';
    const patterns = [];
    for (let i = 0; i < rest.length; i += 1) {
      if (rest[i] === '--type' && rest[i + 1]) { type = rest[++i]; }
      else if (rest[i] === '--path' && rest[i + 1]) { targetPath = rest[++i]; }
      else patterns.push(rest[i]);
    }
    const pattern = patterns.join(' ');
    if (!pattern) throw new Error('search requires <pattern>');
    const res = await runSearchQuery({ type, pattern, path: targetPath || undefined }, cwd, searchCache);
    console.log(foldHeadTail(`[${res.engine}, ${res.elapsedMs}ms]\n${res.output}`).text);
    return;
  }
  if (cmd === 'outline') {
    if (rest.length === 0) throw new Error('outline requires at least one file');
    const out = rest.map((p) => {
      const info = extractOutline(p, cwd, outlineCache);
      return `## ${info.path} (${info.lines ?? '?'} lines)\n${info.symbols.join('\n')}`;
    }).join('\n\n');
    console.log(foldHeadTail(out).text);
    return;
  }
  if (cmd === 'check') {
    if (rest.length === 0) throw new Error('check requires at least one command');
    const out = await scheduler.batch({ commands: rest, cwd, outputMode: 'compact' });
    console.log(foldHeadTail(JSON.stringify(out, null, 2)).text);
    return;
  }
  usage();
  process.exitCode = 1;
}

main().catch((err) => {
  console.error(`Error: ${err.message}`);
  process.exit(1);
});
