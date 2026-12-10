# Benchmark Methodology & Quota Overhead Audit

This document describes the reproducible **Before vs. After** measurement setup, quota accounting model, and engineering boundaries for `agy-turbo` v1.3.0.

## 1. Measurement Environment

All reported numbers in `README.md` and `README.zh-CN.md` were generated directly by running:

```bash
npm test
npm run bench
```

Observed hardware and runtime environment:
- **CPU / Architecture**: Apple M4, 10 cores (`arm64`)
- **Memory**: 16 GB RAM
- **Runtime**: Node.js `v22.24.0`, `ripgrep 16.0.0`
- **Synthetic Benchmark Fixture**: 621 generated files (`600` source modules with 80 lines each across 20 directories, `20` test files, and `1` `package.json`), regenerated cleanly inside a temporary directory on every run.
- **Iterations**: 20 timed iterations per scenario after 1 warmup pass, reporting P50, P95, and arithmetic mean via `performance.now()`.

## 2. Full Before-vs-After Statistical Results (`20 iterations`)

| Scenario | Variant | P50 (ms) | P95 (ms) | Mean (ms) | Payload / Notes |
| :--- | :--- | ---: | ---: | ---: | :--- |
| Directory layout | Before (`find . -maxdepth 2`) | 3.758 | 5.121 | 3.806 | 1 subprocess |
| Directory layout | After (`turbo_search(tree)` cold) | 6.974 | 8.803 | 7.037 | `rg --files` + script detection |
| Directory layout | After (`turbo_search(tree)` warm) | **0.057** | **0.165** | **0.058** | FSEvents 120s L1 cache (`66×` vs `find`) |
| 5 search queries | Before (5× sequential `/usr/bin/grep`) | 82.330 | 111.081 | 81.760 | 5 sequential subprocesses |
| 5 search queries | After (`turbo_search` batch cold) | **27.486** | **28.272** | **27.362** | 1 batched MCP call (`3×` vs `grep`) |
| 5 search queries | After (`turbo_search` batch warm) | **0.092** | **0.364** | **0.107** | FSEvents L1 cache (`895×` vs `grep`) |
| Inspect 10 files | Before (full `readFile`) | 0.162 | 0.270 | 0.173 | **49,216 B** (`~12,304 tokens`) |
| Inspect 10 files | After (`turbo_outline` cold) | 0.532 | 1.617 | 0.576 | **9,726 B** (`~2,432 tokens`, **-80.2%**) |
| Inspect 10 files | After (`turbo_outline` warm) | **0.074** | **0.443** | **0.094** | `(mtime, size)` cache (`7.2×` vs cold, `2.2×` vs full read) |
| 4 shell checks | Before (4× sequential `zsh -c`) | 243.697 | 251.585 | 244.381 | 4 sequential `sleep 0.05` shells |
| 4 shell checks | After (`bg_run(batch, conc=4)`) | **64.920** | **67.105** | **64.875** | Concurrent pool (`3.8×` faster) |

## 3. Quota Overhead Accounting

Token estimates use a conservative `4 UTF-8 bytes ≈ 1 token` approximation and a standard `0.1×` Prompt Cache read discount for turns 2..N of a session:

| Artifact | Measured Bytes | Est. Tokens | Cached Eq. Tokens / Turn |
| :--- | ---: | ---: | ---: |
| `rules/AGENTS.md` | 1,471 B | ~368 | ~37 |
| `tools/list` (6 eager tools) | 3,477 B | ~869 | ~87 |
| `SessionStart` (`621-file` fixture) | 155 B | ~39 | ~4 |
| **Total** | **5,103 B** | **~1,276** | **~128** |

Additionally, all structured MCP tool outputs (`turbo_edit`, `bg_run`, `checkpoint`, `sys_perf`) are serialized without pretty-print whitespace (`JSON.stringify(obj)`) and bounded by `DEFAULT_INLINE_BYTES = 6400` (`MAX_INLINE_BYTES = 8400`) with FIFO disk spilling (`<= 20` files, `<= 2 MiB/file`).

## 4. Automated Test Assertions (`tests/test.mjs`)

Running `npm test` verifies five deterministic gates:
1. **Quota Budget Gate**: Fails if `tools/list > 3,500 B`, `rules/AGENTS.md > 1,900 B`, `SessionStart > 950 B`, or total fixed overhead `> 6,350 B`.
2. **Privacy / Portability Scan**: Fails if any repository file contains host-specific home directory prefixes or usernames.
3. **6-Tool Matrix & Safety Boundaries**: Verifies all 8 `turbo_search` query types (`tree`, `text`, `regex`, `symbol`, `related`, `glob`, `fuzzy`, `git`), `enclosing`, `hydrate`, `turbo_outline` (`mtime` cache + `slices`), `turbo_edit` (dry-run diff, atomic rollback on partial failure, `../` and `.git/` escape rejection, inline `verify`), `bg_run` (concurrency cap `<=3`, `wait`, `cancel`, `batch`), `checkpoint` (`save`/`load`/`prune`), and `sys_perf`.
4. **Live Watcher Auto-Invalidation**: Confirms creating a new file triggers automatic cache invalidation within milliseconds.
5. **Fail-Open Hook Contract**: Confirms `SessionStart` emits valid `injectSteps` protojson for valid workspaces and `{}` for empty/malformed/home inputs.
