<div align="center">

<img src="assets/logo.svg" alt="agy-turbo logo" width="72" />

# agy-turbo

**Quota-Lean Local Accelerator & Async Background Job Scheduler for Google Antigravity**

[![Version](https://img.shields.io/badge/version-1.3.0-38BDF8?style=flat-square)](plugin.json)
[![Node.js >= 20](https://img.shields.io/badge/node-%3E%3D20-22C55E?style=flat-square)](#quick-start)
[![Runtime Dependencies: 0](https://img.shields.io/badge/runtime%20deps-0-38BDF8?style=flat-square)](#architecture)
[![License: MIT](https://img.shields.io/badge/license-MIT-22C55E?style=flat-square)](LICENSE)

English · [简体中文](README.zh-CN.md) · [Methodology & Quota Audit](docs/METHODOLOGY.md)

</div>

---

**`agy-turbo`** is a zero-dependency, policy-compliant local [MCP](https://modelcontextprotocol.io/) plugin for **Google Antigravity** (`agy` CLI, Desktop, and IDE). It eliminates the three structural toolchain bottlenecks that dominate agent wall-clock time—**repeated directory scanning**, **serial file inspection**, and **multi-turn round trips**—while keeping fixed prompt/schema overhead ultra-lean (**~1,276 uncached tokens / ~128 eq tokens per cached turn**).

## Before vs. After Installing `agy-turbo` (Reproducible Benchmarks)

Measured offline over **20 iterations** on a generated **621-file multi-module JavaScript fixture** (`Apple M4`, 10 cores, 16 GB RAM, macOS `arm64`, Node `v22.24.0`, `ripgrep 16.0.0`):

| Workflow Scenario (`20 iterations`) | Before `agy-turbo` | After `agy-turbo` (Cold) | After `agy-turbo` (Warm L1 Cache) | Measured Gain |
| :--- | :--- | :--- | :--- | :--- |
| **Directory layout check** | `find . -maxdepth 2`: **3.758 ms** P50 | `turbo_search(type="tree")`: **6.974 ms** P50 | **0.057 ms** P50 *(FSEvents 120s cache)* | **66× faster** *(also pre-injected via `SessionStart`)* |
| **5 code search queries** | 5 sequential `grep -rn`: **82.330 ms** P50 *(5 calls)* | `turbo_search` 5-query batch: **27.486 ms** P50 *(1 call)* | **0.092 ms** P50 *(FSEvents L1 cache)* | **3× (cold) / 895× (warm)** + `5→1` tool calls |
| **Inspect 10 source files** | Full `readFile`: **0.162 ms**, **49,216 B** (`~12,304 tok`) | `turbo_outline` parallel: **0.532 ms**, **9,726 B** (`~2,432 tok`) | **0.074 ms** P50 *(0 disk reads)* | **80.2% fewer tokens** + **2.2× faster** warm |
| **4 independent shell checks** | 4 sequential `zsh -c`: **243.697 ms** P50 | `bg_run(action="batch", concurrency=4)`: **64.920 ms** P50 | *(For `>35s` tasks: `bg_run(start)` returns `<50 ms`)* | **3.8× faster** + protects `<60s` Prompt Cache TTL |

> [!NOTE]
> **Scope & Limitations (Scientific Honesty):**
> - The speedups and `80.2%` token reduction above are directly observed local measurements (`npm run bench`).
> - `agy-turbo` does **not** accelerate cloud LLM token decoding (`tok/s`), alter Antigravity's UI, or bypass any built-in safety review. Real-world agent wall-clock speedup comes from **collapsing multi-turn round trips** (batching up to 20 searches / 35 outlines / 50 edits + `verify`), **preserving `<60 s` Prompt Cache TTL** via non-blocking `bg_run`, and **cutting unnecessary file bytes** sent to the model.
> - Detailed methodology and P95/mean variance are documented in [`docs/METHODOLOGY.md`](docs/METHODOLOGY.md).

## Architecture

```mermaid
flowchart TD
    M["Main Agent (Pro / Carbon)"] --> R["Lean Routing Rules (1,471 B)"]
    R -- "1-2 small files <=800L" --> N["Native read_file (~7 ms, 0 cloud review)"]
    R -- "Batch search / tree / outline / edit" --> S["agy-turbo Stdio MCP Server (3,477 B schema)"]
    R -- "Noisy exploration / >150k media" --> SA["Flash Subagent + agy-turbo CLI"]

    S --> W["FSEvents Workspace Watcher + 120s L1 RAM Caches"]
    S --> RG["Native ripgrep (rg) + Parallel Outline Parser"]
    S --> BG["RAM-Gated Async Job Pool (max 3 heavy, wait <=35s)"]
    S --> CP["Phase Handoff Checkpoints (.agents/handoff.md <=2 KB)"]
```

## Quota & Token Overhead Audit

Every byte injected into system context consumes token quota. `agy-turbo` enforces automated budget assertions in [`tests/test.mjs`](tests/test.mjs) and emits compact unindented JSON responses (`6,400 B` default / `8,400 B` hard cap) with spill-to-disk fallback.

| Component | Measured Size | Est. Tokens (`~4 B/tok`) | Amortized Cost (`0.1×` Prompt Cache) | Budget Gate |
| :--- | ---: | ---: | ---: | :---: |
| [`rules/AGENTS.md`](rules/AGENTS.md) | **1,471 B** | ~368 tok | ~37 eq tok/turn | `<= 1,900 B` |
| `tools/list` (6 eager schemas) | **3,477 B** | ~869 tok | ~87 eq tok/turn | `<= 3,500 B` |
| [`SessionStart`](dist/session-start.mjs) snapshot *(621-file fixture)* | **155 B** | ~39 tok | ~4 eq tok/turn | `<= 950 B` |
| **Total Fixed Session Overhead** | **5,103 B** | **~1,276 tok** | **~128 eq tok/turn** | **`<= 6,350 B`** |

- **Break-even**: Avoiding a single redundant LLM turn or blind full-file read saves thousands of tokens—paying back the cached per-turn overhead many times over.
- **Zero-overhead chat option**: Install with `--tool-loading lazy` (`node scripts/install.mjs install --tool-loading lazy`) if you primarily use Antigravity for casual Q&A rather than multi-file coding.

## The 6 MCP Tools

| Tool | Purpose | Key Optimizations |
| :--- | :--- | :--- |
| **`turbo_search`** | Concurrent `text`, `regex`, `symbol`, `related`, `tree`, `glob`, `fuzzy`, and read-only `git` queries (up to 20/call) | Native `rg` + FSEvents-invalidated 120s L1 cache; `hydrate: true` attaches top-3 outlines in 1 turn; `enclosing: true` expands full fn/class blocks |
| **`turbo_outline`** | Parallel symbol outlines/skeletons (up to 35 files) + optional slices (`<=120` lines) | Concurrent `fs/promises.readFile`, `(mtime, size)` L1 cache, session deduplication, optional `includeImports` |
| **`turbo_edit`** | Atomic multi-file / multi-hunk edits (up to 50 files) + optional `verify` (`<=35s`) | All hunks validated in memory before disk write; symlink/`.`/`..`/`.git` boundary guards; auto-invalidates L1 caches |
| **`bg_run`** | 16 GB RAM-gated background worker pool (`start`, `status`, `wait`, `cancel`, `batch`) | Caps heavy concurrent jobs at `3` (checks `os.freemem()`); `wait` capped at `<=35s` to protect Prompt Cache; `batch` concurrency up to `6` |
| **`checkpoint`** | Phase-handoff snapshots (`save`, `load`, `prune`) | Writes `<=2 KB` `.agents/handoff.md` for lossless `/compact` or fresh-session continuation; prunes old spill logs |
| **`sys_perf`** | Live hardware, cache, and queue telemetry | Reports CPU/RAM, `rg` path, L1 cache hit rates, active FSEvents watchers, batched ops, and estimated turns saved |

## Quick Start

**Requirements:** Node.js `>= 20`. Recommended: [`ripgrep` (`rg`)](https://github.com/BurntSushi/ripgrep) in `PATH` (automatically falls back to pure Node.js if absent).

```bash
git clone https://github.com/YSJ862886/agy-turbo.git
cd agy-turbo
node scripts/install.mjs install
```

Or run the one-command shell installer (macOS / Linux):

```bash
curl -fsSL https://raw.githubusercontent.com/YSJ862886/agy-turbo/main/install.sh | sh
```

The installer copies runtime files to `~/.gemini/config/plugins/agy-turbo`, pins resolved absolute `node` and `rg` paths into the installed plugin config (so GUI Electron/WebView hosts that do not inherit shell `PATH` always start cleanly), links `~/.local/bin/agy-turbo` when `~/.local/bin` exists, and runs `doctor`.

### Verify & Reproduce Benchmarks

```bash
npm test          # Quota budget audit, path-leak scan, 6-tool matrix, FSEvents invalidation, SessionStart contract
npm run bench     # 20-iteration reproducible Before-vs-After benchmark + token overhead breakdown
npm run doctor    # Live MCP handshake + SessionStart check
```

## Policy Compliance & Safety

- Uses only documented Antigravity extension interfaces (`plugin.json`, `mcp_config.json`, `hooks.json`, `rules/AGENTS.md`).
- Zero `PreToolUse` / `PostToolUse` blocking hooks; `SessionStart` fails open (`{}`) on unreadable paths or malformed input.
- Zero runtime `npm` dependencies; readable unminified ESM in [`dist/`](dist/).
- Enforces workspace `cwd` write boundaries and read-only `git` allowlists by default.

## License

[MIT](LICENSE)
