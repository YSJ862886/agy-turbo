#!/usr/bin/env node
/**
 * Cross-platform zero-dependency installer, doctor, and uninstaller for agy-turbo.
 */
import { spawn } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..');
const DEFAULT_TARGET = join(homedir(), '.gemini', 'config', 'plugins', 'agy-turbo');

function parseArgs(argv) {
  const args = argv.slice(2);
  const cmd = (args[0] && !args[0].startsWith('-')) ? args[0] : 'install';
  let target = DEFAULT_TARGET;
  let toolLoading = 'eager';
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--target' && args[i + 1]) target = resolve(args[++i]);
    else if (args[i] === '--tool-loading' && args[i + 1]) toolLoading = args[++i];
  }
  return { cmd, target, toolLoading: toolLoading === 'lazy' ? 'lazy' : 'eager' };
}

function resolveRgPath() {
  const candidates = [
    process.env.AGY_TURBO_RG,
    join(homedir(), '.local', 'bin', 'rg'),
    '/opt/homebrew/bin/rg',
    '/usr/local/bin/rg',
    '/usr/bin/rg'
  ].filter(Boolean);
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return null;
}

function patchInstalledConfigs(targetDir, { toolLoading, rgPath }) {
  const nodeBin = process.execPath;
  const mcpPath = join(targetDir, 'mcp_config.json');
  const mcp = JSON.parse(readFileSync(mcpPath, 'utf8'));
  const turbo = mcp.mcpServers?.turbo;
  if (turbo) {
    turbo.command = nodeBin;
    const binDirs = [dirname(nodeBin), rgPath ? dirname(rgPath) : null, join(homedir(), '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'].filter(Boolean);
    turbo.env = {
      ...(turbo.env || {}),
      PATH: Array.from(new Set(binDirs)).join(process.platform === 'win32' ? ';' : ':'),
      ...(rgPath ? { AGY_TURBO_RG: rgPath } : {})
    };
    if (turbo.tools) {
      for (const k of Object.keys(turbo.tools)) {
        turbo.tools[k].eager = toolLoading === 'eager';
      }
    }
  }
  writeFileSync(mcpPath, JSON.stringify(mcp, null, 2) + '\n', 'utf8');

  const hooksPath = join(targetDir, 'hooks.json');
  const hooks = JSON.parse(readFileSync(hooksPath, 'utf8'));
  const ss = hooks['agy-turbo-snapshot']?.SessionStart;
  if (Array.isArray(ss) && ss[0]?.command) {
    ss[0].command = ss[0].command.replace(/^node\b/, JSON.stringify(nodeBin));
  }
  writeFileSync(hooksPath, JSON.stringify(hooks, null, 2) + '\n', 'utf8');
}

async function smokeTestMcp(serverPath) {
  return new Promise((res, rej) => {
    const child = spawn(process.execPath, [serverPath], { stdio: ['pipe', 'pipe', 'pipe'] });
    let buf = '';
    const out = {};
    const timer = setTimeout(() => { child.kill(); rej(new Error('MCP smoke test timed out')); }, 8000);
    child.stdout.on('data', (d) => {
      buf += d.toString('utf8');
      for (const line of buf.split('\n')) {
        if (!line.trim()) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.id === 1) out.init = msg.result;
          if (msg.id === 2) {
            out.tools = msg.result.tools;
            clearTimeout(timer);
            child.stdin.end();
            res(out);
          }
        } catch { }
      }
    });
    child.on('error', (e) => { clearTimeout(timer); rej(e); });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'doctor', version: '1.0' } } }) + '\n');
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\n');
  });
}

async function smokeTestHook(hookPath, testWs) {
  return new Promise((res, rej) => {
    const t0 = performance.now();
    const child = spawn(process.execPath, [hookPath], { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d.toString('utf8'); });
    child.on('close', () => {
      try {
        const parsed = JSON.parse(out.trim());
        res({ elapsedMs: Number((performance.now() - t0).toFixed(2)), bytes: Buffer.byteLength(out, 'utf8'), valid: Array.isArray(parsed.injectSteps) });
      } catch (e) { rej(e); }
    });
    child.stdin.end(JSON.stringify({ workspacePaths: [testWs] }));
  });
}

async function runDoctor(targetDir) {
  const pkg = JSON.parse(readFileSync(join(targetDir, 'plugin.json'), 'utf8'));
  const mcp = await smokeTestMcp(join(targetDir, 'dist', 'server.mjs'));
  const hook = await smokeTestHook(join(targetDir, 'dist', 'session-start.mjs'), targetDir);
  const rulesBytes = Buffer.byteLength(readFileSync(join(targetDir, 'rules', 'AGENTS.md'), 'utf8'), 'utf8');
  const schemaBytes = Buffer.byteLength(JSON.stringify(mcp.tools), 'utf8');
  const totalFixedBytes = rulesBytes + schemaBytes + hook.bytes;
  const rgPath = resolveRgPath();

  console.log(`agy-turbo doctor:
  - Plugin path : ${targetDir}
  - Version     : v${pkg.version}
  - Node.js     : ${process.version} (${process.execPath})
  - ripgrep (rg): ${rgPath || 'not found (Node fallback active)'}
  - MCP server  : OK (${mcp.tools.length} tools: ${mcp.tools.map((t) => t.name).join(', ')})
  - SessionStart: OK (${hook.elapsedMs}ms, ${hook.bytes} B)
  - Quota audit : rules=${rulesBytes} B, schemas=${schemaBytes} B, hook=${hook.bytes} B, total=${totalFixedBytes} B (~${Math.round(totalFixedBytes / 4)} tok)`);
}

async function main() {
  const { cmd, target, toolLoading } = parseArgs(process.argv);
  if (cmd === 'doctor') {
    await runDoctor(existsSync(target) ? target : REPO_ROOT);
    return;
  }
  if (cmd === 'uninstall') {
    rmSync(target, { recursive: true, force: true });
    const shim = join(homedir(), '.local', 'bin', 'agy-turbo');
    try { unlinkSync(shim); } catch { }
    console.log(`Removed agy-turbo from ${target}`);
    return;
  }
  if (cmd === 'install') {
    mkdirSync(target, { recursive: true });
    for (const item of ['plugin.json', 'mcp_config.json', 'hooks.json', 'package.json', 'LICENSE']) {
      cpSync(join(REPO_ROOT, item), join(target, item), { force: true });
    }
    for (const dir of ['assets', 'rules', 'dist', 'scripts']) {
      cpSync(join(REPO_ROOT, dir), join(target, dir), { recursive: true, force: true });
    }
    const rgPath = resolveRgPath();
    patchInstalledConfigs(target, { toolLoading, rgPath });
    try { chmodSync(join(target, 'dist', 'cli.mjs'), 0o755); } catch { }

    const localBin = join(homedir(), '.local', 'bin');
    if (existsSync(localBin) && process.platform !== 'win32') {
      const shim = join(localBin, 'agy-turbo');
      try { unlinkSync(shim); } catch { }
      symlinkSync(join(target, 'dist', 'cli.mjs'), shim);
    }
    console.log(`Installed agy-turbo (${toolLoading}) to ${target}`);
    await runDoctor(target);
    return;
  }
  console.error(`Unknown command: ${cmd}`);
  process.exit(1);
}

main().catch((err) => {
  console.error(`Error: ${err.message}`);
  process.exit(1);
});
