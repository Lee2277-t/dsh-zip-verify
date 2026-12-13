# Changelog

## 1.0.1

- `zip_verify` 新增 `maxFindings` 参数（integer，1-500，默认 40）。此前报告里「问题」条目的上限是写死的 40，用户改不了，被截断时也没有任何提示；现在报告尾部固定输出 `truncated` / `totalFindings` / `maxFindings`，截断时额外说明还有多少条未列出。

## 1.0.0

- 首个版本：`zip_verify`（逐条目 CRC + 源目录哈希对账 + 编码风险）与 `zip_list`（只列条目）。
