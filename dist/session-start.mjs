/**
 * Ultra-fast, <=950B SessionStart snapshot hook for agy-turbo.
 * Fails open returning '{}' on missing workspace or errors.
 */
import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { resolveRgBinary } from './core.mjs';

const execFileAsync = promisify(execFile);

function readStdinFast(timeoutMs = 150) {
  return new Promise((res) => {
    const chunks = [];
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(t);
      res(Buffer.concat(chunks).toString('utf8'));
    };
    const t = setTimeout(done, timeoutMs);
    t.unref?.();
    process.stdin.on('data', (c) => chunks.push(c));
    process.stdin.on('end', done);
    process.stdin.on('close', done);
    process.stdin.on('error', done);
  });
}

function writeAndExit(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`, () => process.exit(0));
  setTimeout(() => process.exit(0), 100).unref?.();
}

async function main() {
  try {
    const raw = (await readStdinFast()).trim();
    if (!raw) return writeAndExit({});
    const payload = JSON.parse(raw);
    const paths = Array.isArray(payload.workspacePaths) ? payload.workspacePaths : [];
    const rawWs = paths[0] || payload.cwd || '';
    if (!rawWs) return writeAndExit({});
    const ws = resolve(rawWs.startsWith('file://') ? new URL(rawWs).pathname : rawWs);
    if (ws === '/' || ws === resolve(homedir()) || !existsSync(ws)) {
      return writeAndExit({});
    }

    const rgBin = resolveRgBinary();
    const [gitRes, filesRes] = await Promise.all([
      execFileAsync('git', ['status', '--porcelain', '-b'], { cwd: ws, timeout: 150 }).catch(() => null),
      rgBin
        ? execFileAsync(rgBin, ['--files', '--max-depth', '2', '--glob', '!.git/**', '--glob', '!node_modules/**'], { cwd: ws, timeout: 150 }).catch(() => null)
        : Promise.resolve(null)
    ]);

    const lines = [`[agy-turbo] cwd=${ws}`];
    if (gitRes?.stdout) {
      const gLines = gitRes.stdout.trim().split('\n');
      lines.push(`git: ${gLines[0]} (${Math.max(0, gLines.length - 1)} changed)`);
    }
    const pkgPath = join(ws, 'package.json');
    if (existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
        const scripts = Object.keys(pkg.scripts || {}).slice(0, 6);
        if (scripts.length) lines.push(`scripts: ${scripts.join(',')}`);
      } catch { }
    }
    for (const marker of ['Makefile', 'Cargo.toml', 'pyproject.toml']) {
      if (existsSync(join(ws, marker))) lines.push(`manifest: ${marker}`);
    }
    if (filesRes?.stdout) {
      const all = filesRes.stdout.trim().split('\n').filter(Boolean);
      const dirs = new Set();
      const top = [];
      for (const f of all) {
        const p = f.split('/');
        if (p.length > 1) dirs.add(`${p[0]}/`);
        else top.push(p[0]);
      }
      if (dirs.size) lines.push(`dirs: ${Array.from(dirs).slice(0, 10).join(',')}`);
      if (top.length) lines.push(`files: ${top.slice(0, 10).join(',')}`);
    }
    const handoffPath = join(ws, '.agents', 'handoff.md');
    if (existsSync(handoffPath)) {
      const preview = readFileSync(handoffPath, 'utf8').slice(0, 260).trim();
      lines.push(`handoff:\n${preview}`);
    }

    let msg = lines.join('\n');
    while (Buffer.byteLength(JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: msg } }] }), 'utf8') > 940) {
      msg = msg.slice(0, Math.max(64, msg.length - 40));
    }
    return writeAndExit({
      injectSteps: [{ systemMessage: { systemMessage: msg } }]
    });
  } catch {
    return writeAndExit({});
  }
}

void main();
