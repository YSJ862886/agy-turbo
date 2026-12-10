# agy-turbo Routing Rules

All `mcp_agy-turbo_turbo_*` tools run locally (native `rg`, FSEvents L1 RAM caches, 16GB-aware async pool, compact inline caps). Always pass `cwd` and `toolSummary`.

## 1. Zero Repeated Scans & Serial Reads
- `SessionStart` injects git, dirs, scripts, and `.agents/handoff.md`. Never run `ls`/`find`/`tree` via `run_command`. Use `turbo_search(type="tree")` for cached layout.
- `1–2` small files (`<=800` lines): parallel built-in `read_file` (~7ms, 0 cloud review).
- Locate + understand in 1 turn: pack up to 20 queries in `turbo_search` (`text`/`regex`/`symbol`/`related`/`tree`/`glob`/`fuzzy`/`git`) with `hydrate: true` or `enclosing: true`.
- Map `>=3` or `>800`-line files: `turbo_outline` (parallel + mtime L1 cache, optional `includeImports: true` and `slices` `<=120` lines).

## 2. 1-Turn Edits & <60s Cache Protection
- Multi-hunk/multi-file edits: `turbo_edit` (atomic up to 50 files + `verify <=30s`). Never edit in Plan Mode.
- Fast checks (`<=35s`): `bg_run(action="batch")`. Slow tasks (`>35s`): `bg_run(action="start")` so turns finish `<1s` and keep Prompt Cache warm (`<60s` TTL). Max 3 concurrent heavy jobs; poll via `wait(timeoutSec=30)`.
- Delegate noisy exploration, log audits, or `>150k`/bulk images to `invoke_subagent(TypeName="research", Model="flash")` (CLI: `agy-turbo <search|outline|check|perf>`).
- Near `150k` ctx or phase boundaries: `checkpoint(action="save")` + suggest `/compact` or a fresh session.
