# dsh-zip-verify

[![CI](https://github.com/Lee2277-t/dsh-zip-verify/actions/workflows/ci.yml/badge.svg)](https://github.com/Lee2277-t/dsh-zip-verify/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

English | [中文](README.md)

Check that a delivery zip really round-trips: every entry inflates, CRC32 values match, contents equal a source directory by hash, and entry names decode correctly — by reading the zip central directory directly instead of trusting an external unzip.

## Why

`Compress-Archive` writes UTF-8 entry names but often omits the UTF-8 flag, so older unzip tools decode them with the system code page and print mojibake. The archive is fine; the reader is wrong. This plugin reads each entry's flag bits and decides the encoding itself, so no intermediary can distort the result.

## Install

```bash
dsh plugin add github:Lee2277-t/dsh-zip-verify
```

## Usage

- `zip_verify({ zipPath, sourceDir?, hash?, maxFindings? })` — inflate every entry in memory, check CRC32, and, when `sourceDir` is given, compare every file by hash. It reports four kinds of problems separately: missing files, extra files, content mismatches and CRC failures.
- `zip_list({ zipPath })` — list entries without verifying them.

A passing run reports `verdict: PASS`, per-entry inflate and CRC32 results, encoding warnings and an empty problem list. A failing run names each mismatch.

**`maxFindings`** (integer, 1-500, default `40`) caps how many problem lines are printed. The cap used to be a hardcoded 40 with no way to change it and no hint that the list had been cut. The report now always ends with a `## 截断` block carrying machine-readable fields — `truncated: false|true`, `totalFindings` (the full count before truncation) and the effective `maxFindings` — plus a line saying how many entries were not listed. Nothing is silently dropped.

**Details worth knowing:** a single top-level folder added by `Compress-Archive` is detected and stripped (reported, not silently rewritten); Zip64 extensions are parsed for archives over 4 GB or 65,535 entries; entries are inflated in memory and never written to disk; encoding is classified as `utf-8`, `utf-8 (recovered)`, then GBK, then latin1.

## Configuration

```yaml
hash: sha256       # hash for the source-directory comparison; md5 also works
maxFindings: 40    # how many problems to list (1-500); the tool argument wins when both are set
```

## Limitations

- Read-only: it never creates or modifies a zip.
- Split archives are not supported.
- Encrypted entries cannot be verified (reported as a failure, never as a pass).

## License

MIT. See [LICENSE](LICENSE).
