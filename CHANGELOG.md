# Changelog

## 1.1.1

- 修复纯 ASCII 条目名在未置位 UTF-8 标志位（`0x0800`）时被误报为 `utf-8 (recovered)` 编码风险的问题；按 ZIP 规范仅对含非 ASCII 字节的未标记条目给出提示。

## 1.1.0

- 抽离零依赖核心模块 `lib/verify.js`，新增全宿主通用 stdio MCP 服务（`bin/mcp-server.mjs` + `server.json` + `llms.txt`），支持 NDJSON 与 `Content-Length` 双帧格式，可直接接入 Antigravity / Claude Code / Codex / Cursor / OpenCode / Windsurf / Cline / DSH。
- 仓库更名为 `zip-verify`（npm 包名 `dsh-zip-verify` 保持兼容，旧 GitHub 地址自动 301 跳转）。

## 1.0.1

- `zip_verify` 新增 `maxFindings` 参数（integer，1-500，默认 40）。此前报告里「问题」条目的上限是写死的 40，用户改不了，被截断时也没有任何提示；现在报告尾部固定输出 `truncated` / `totalFindings` / `maxFindings`，截断时额外说明还有多少条未列出。

## 1.0.0

- 首个版本：`zip_verify`（逐条目 CRC + 源目录哈希对账 + 编码风险）与 `zip_list`（只列条目）。
