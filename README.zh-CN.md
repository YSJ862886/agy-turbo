<div align="center">

<img src="assets/logo.svg" alt="agy-turbo logo" width="72" />

# agy-turbo

**专为 Google Antigravity 打造的低额度消耗、零依赖本地加速与后台异步调度插件**

[![Version](https://img.shields.io/badge/version-1.3.0-38BDF8?style=flat-square)](plugin.json)
[![Node.js >= 20](https://img.shields.io/badge/node-%3E%3D20-22C55E?style=flat-square)](#快速开始)
[![Runtime Dependencies: 0](https://img.shields.io/badge/runtime%20deps-0-38BDF8?style=flat-square)](#核心架构)
[![License: MIT](https://img.shields.io/badge/license-MIT-22C55E?style=flat-square)](LICENSE)

[English](README.md) · 简体中文 · [测试方法论与额度审计](docs/METHODOLOGY.md)

</div>

---

**`agy-turbo`** 是一个零外部依赖、完全合规的 **Google Antigravity** 本地 [MCP](https://modelcontextprotocol.io/) 加速与后台调度插件（支持 `agy` CLI、桌面端与 IDE）。它针对性解决 Agent 工具链的三大结构性卡顿——**反复扫目录**、**串行查文件**、**来回多轮交互**，同时把每会话固定上下文开销严格压低（未命中缓存约 **1,276 tokens**，命中 Prompt Cache 后折算每轮仅 **~128 eq tokens**）。

## 安装插件前后速率对比（可复现基准测试）

在 **Apple M4（10 核 / 16 GB 内存 / macOS `arm64` / Node `v22.24.0` / `ripgrep 16.0.0`）** 上对自动生成的 **621 个文件多模块工程** 连续运行 **20 轮**实测：

| 测试场景（`20 轮`） | 安装 `agy-turbo` 前 | 安装 `agy-turbo` 后（冷启动） | 安装 `agy-turbo` 后（L1 内存缓存） | 实测提升 |
| :--- | :--- | :--- | :--- | :--- |
| **查看工程目录结构** | `find . -maxdepth 2`：**3.758 ms** P50 | `turbo_search(type="tree")`：**6.974 ms** P50 | **0.057 ms** P50 *（FSEvents 120秒缓存）* | **提速 66×** *（且 `SessionStart` 零轮次预注入）* |
| **5 条代码检索查询** | 5 次串行 `grep -rn`：**82.330 ms** P50 *（5 次调用）* | `turbo_search` 单次并发批处理：**27.486 ms** P50 *（1 次调用）* | **0.092 ms** P50 *（FSEvents L1 缓存）* | **冷启动快 3× / 缓存快 895×** + 调用 `5→1` |
| **读取浏览 10 个源码文件** | 全文读取：**0.162 ms**，**49,216 B**（`~12,304 tok`） | `turbo_outline` 并发大纲：**0.532 ms**，**9,726 B**（`~2,432 tok`） | **0.074 ms** P50 *（零磁盘读取）* | **Token 节省 80.2%** + 命中缓存快 **2.2×** |
| **4 条独立检查命令** | 4 次串行 `zsh -c`：**243.697 ms** P50 | `bg_run(action="batch", concurrency=4)`：**64.920 ms** P50 | *（`>35s` 任务改用 `bg_run(start)` `<50 ms` 秒返）* | **提速 3.8×** + 守住 `<60s` Prompt Cache |

> [!NOTE]
> **科学边界说明**：
> - 上表所有毫秒耗时与 `80.2%` Token 节省数据均来自本机实测（`npm run bench`）。
> - 本插件**不改变**云端模型自身的吐字速率，也**不绕过** Antigravity 官方安全审查；真实使用中的端到端提速主要来自**把多次工具往返压成 1 次调用**、**用异步 `bg_run` 守住 60 秒 Prompt Cache 命中率**，以及**大幅减少盲目读全文件导致的上下文膨胀**。
> - 完整 P95 / 均值统计与方法论详见 [`docs/METHODOLOGY.md`](docs/METHODOLOGY.md)。

## 核心架构

```mermaid
flowchart TD
    M["主模型 (Pro / Carbon)"] --> R["精简路由规则 (1,471 B)"]
    R -- "1-2 个小文件 <=800行" --> N["原生 read_file (~7 ms, 零云端审查)"]
    R -- "并发检索 / 目录树 / 大纲 / 原子编辑" --> S["agy-turbo Stdio MCP (3,477 B schema)"]
    R -- "大范围探索 / >150k 看图" --> SA["轻量 Flash 子代理 + agy-turbo CLI"]

    S --> W["FSEvents 实时监听 + 120秒 L1 内存缓存"]
    S --> RG["原生 ripgrep (rg) + 并发符号解析"]
    S --> BG["内存感知后台任务池 (最多3个重任务, wait<=35s)"]
    S --> CP["阶段检查点 (.agents/handoff.md <=2 KB)"]
```

## 额度消耗（Token 开销）审计

任何写入系统提示词的规则与工具 Schema 都会消耗额度。`agy-turbo` 在 [`tests/test.mjs`](tests/test.mjs) 中内置了硬性体积门禁，并且所有 MCP 返回均采用无缩进紧凑 JSON（默认 `6,400 B`、上限 `8,400 B` 自动落盘溢出）：

| 开销来源 | 实测字节数 | 估算 Token (`~4 B/tok`) | 缓存折算开销 (`0.1×` Prompt Cache) | 门禁上限 |
| :--- | ---: | ---: | ---: | :---: |
| [`rules/AGENTS.md`](rules/AGENTS.md) | **1,471 B** | ~368 tok | ~37 eq tok/轮 | `<= 1,900 B` |
| `tools/list`（6 个工具 Schema） | **3,477 B** | ~869 tok | ~87 eq tok/轮 | `<= 3,500 B` |
| [`SessionStart`](dist/session-start.mjs) 启动快照 *（621 文件测试库）* | **155 B** | ~39 tok | ~4 eq tok/轮 | `<= 950 B` |
| **每会话固定总开销** | **5,103 B** | **~1,276 tok** | **~128 eq tok/轮** | **`<= 6,350 B`** |

- **回本测算**：只要靠大纲提取或批处理省下 **1 次**无效模型往返或盲读大文件，就能收回数十倍的固定前缀开销。
- **轻量化开关**：如平时主要用于纯问答聊天而非改代码，安装时可传 `--tool-loading lazy` 进一步降低默认 Schema 注入。

## 6 个核心 MCP 工具

- **`turbo_search`**：单次并发最多 20 条混合查询（`text` / `regex` / `symbol` / `related` / `tree` / `glob` / `fuzzy` / 只读 `git`），支持 **`hydrate: true`**（搜完顺带附带前 3 个匹配文件的大纲）与 **`enclosing: true`**（直接展开完整函数/类代码块），目录有变时由 FSEvents 自动失效缓存。
- **`turbo_outline`**：并发解析最多 35 个文件的大纲/骨架并缓存 `(mtime, size)`，支持 `includeImports` 与 `<=120` 行片段读取。
- **`turbo_edit`**：最多 50 个文件的内存预校验原子修改 + 可选 `<=35s` 快速内联 `verify`，提交后自动失效 L1 缓存。
- **`bg_run`**：16 GB 内存感知的后台作业调度池（`start` / `status` / `wait` / `cancel` / `batch`），重任务并发上限 `3`，`wait` 单次最多阻塞 `35s` 防止击穿云端缓存。
- **`checkpoint`**：保存/加载 `<=2 KB` 阶段交接卡（`.agents/handoff.md`），支持新开会话秒级续接与溢出日志清理（`prune`）。
- **`sys_perf`**：实时查看 CPU/内存负载、`rg` 状态、L1 缓存命中率、FSEvents 监听列表与批处理省轮数统计。

## 快速开始

**环境要求**：Node.js `>= 20`（推荐同时安装 [`ripgrep` (`rg`)](https://github.com/BurntSushi/ripgrep)，未安装时自动回退纯 Node 遍历）。

```bash
git clone https://github.com/YSJ862886/agy-turbo.git
cd agy-turbo
node scripts/install.mjs install
```

运行全量测试与安装前后基准对比：

```bash
npm test
npm run bench
npm run doctor
```

## 开源协议

[MIT](LICENSE)
