// Zero-dependency ZIP verification engine for zip-verify (dsh-zip-verify).
// Reads central directory directly (no external unzip), inflates in memory,
// checks CRC32, entry-name encoding risks (UTF-8 flag / GBK), and source-dir hashes.

import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import crypto from 'node:crypto'

export const DEFAULT_MAX_FINDINGS = 40
export const MAX_FINDINGS_CAP = 500

function describeValue(value) {
  return typeof value === 'string' ? JSON.stringify(value) : String(value)
}

export function readMaxFindings(raw, field = 'maxFindings') {
  if (raw === undefined || raw === null) return { value: null }
  let n = raw
  if (typeof n === 'string' && /^[+-]?\d+$/.test(n.trim())) n = Number(n.trim())
  if (typeof n !== 'number' || !Number.isInteger(n)) {
    return { error: `${field} 必须是 1 到 ${MAX_FINDINGS_CAP} 之间的整数，收到 ${describeValue(raw)}` }
  }
  if (n < 1 || n > MAX_FINDINGS_CAP) {
    return { error: `${field} 必须是 1 到 ${MAX_FINDINGS_CAP} 之间的整数，收到 ${n}` }
  }
  return { value: n }
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[i] = c >>> 0
  }
  return t
})()

export function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

const EOCD_SIG = 0x06054b50
const CD_SIG = 0x02014b50
const LFH_SIG = 0x04034b50
const ZIP64_LOCATOR_SIG = 0x07064b50
const ZIP64_EOCD_SIG = 0x06064b50

function findEocd(buf) {
  const maxBack = Math.min(buf.length, 66 * 1024)
  for (let i = buf.length - 22; i >= buf.length - maxBack && i >= 0; i--) {
    if (buf.readUInt32LE(i) === EOCD_SIG) return i
  }
  return -1
}

function decodeName(raw, flags) {
  const utf8Flag = (flags & 0x0800) !== 0
  let isAscii = true
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] >= 0x80) { isAscii = false; break }
  }
  if (isAscii) return { name: raw.toString('ascii'), encoding: 'ascii' }
  let utf8 = null
  try {
    utf8 = new TextDecoder('utf-8', { fatal: true }).decode(raw)
  } catch {
    utf8 = null
  }
  if (utf8 !== null) return { name: utf8, encoding: utf8Flag ? 'utf-8 (flagged)' : 'utf-8 (recovered)' }
  try {
    return { name: new TextDecoder('gbk').decode(raw), encoding: 'gbk' }
  } catch {
    return { name: raw.toString('latin1'), encoding: 'latin1 (fallback)' }
  }
}

export function readZip(file) {
  const buf = fs.readFileSync(file)
  const eocd = findEocd(buf)
  if (eocd < 0) throw new Error('不是可识别的 ZIP：找不到中央目录结尾记录')

  let total = buf.readUInt16LE(eocd + 10)
  let cdSize = buf.readUInt32LE(eocd + 12)
  let cdOffset = buf.readUInt32LE(eocd + 16)

  if (total === 0xffff || cdOffset === 0xffffffff || cdSize === 0xffffffff) {
    const locator = eocd - 20
    if (locator >= 0 && buf.readUInt32LE(locator) === ZIP64_LOCATOR_SIG) {
      const z64 = Number(buf.readBigUInt64LE(locator + 8))
      if (buf.readUInt32LE(z64) === ZIP64_EOCD_SIG) {
        total = Number(buf.readBigUInt64LE(z64 + 32))
        cdSize = Number(buf.readBigUInt64LE(z64 + 40))
        cdOffset = Number(buf.readBigUInt64LE(z64 + 48))
      }
    }
  }

  const entries = []
  let p = cdOffset
  for (let i = 0; i < total; i++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== CD_SIG) break
    const flags = buf.readUInt16LE(p + 8)
    const method = buf.readUInt16LE(p + 10)
    const modTime = buf.readUInt16LE(p + 12)
    const modDate = buf.readUInt16LE(p + 14)
    const crc = buf.readUInt32LE(p + 16)
    let compSize = buf.readUInt32LE(p + 20)
    let uncompSize = buf.readUInt32LE(p + 24)
    const nameLen = buf.readUInt16LE(p + 28)
    const extraLen = buf.readUInt16LE(p + 30)
    const commentLen = buf.readUInt16LE(p + 32)
    let localOffset = buf.readUInt32LE(p + 42)
    const nameRaw = buf.subarray(p + 46, p + 46 + nameLen)
    const extra = buf.subarray(p + 46 + nameLen, p + 46 + nameLen + extraLen)

    if (uncompSize === 0xffffffff || compSize === 0xffffffff || localOffset === 0xffffffff) {
      let e = 0
      while (e + 4 <= extra.length) {
        const id = extra.readUInt16LE(e)
        const size = extra.readUInt16LE(e + 2)
        if (id === 0x0001) {
          let o = e + 4
          if (uncompSize === 0xffffffff && o + 8 <= e + 4 + size) { uncompSize = Number(extra.readBigUInt64LE(o)); o += 8 }
          if (compSize === 0xffffffff && o + 8 <= e + 4 + size) { compSize = Number(extra.readBigUInt64LE(o)); o += 8 }
          if (localOffset === 0xffffffff && o + 8 <= e + 4 + size) { localOffset = Number(extra.readBigUInt64LE(o)); o += 8 }
          break
        }
        e += 4 + size
      }
    }

    const decoded = decodeName(nameRaw, flags)
    entries.push({
      name: decoded.name.replace(/\\/g, '/'),
      encoding: decoded.encoding,
      flags,
      method,
      crc,
      compSize,
      uncompSize,
      localOffset,
      modDate,
      modTime,
    })
    p += 46 + nameLen + extraLen + commentLen
  }

  return { buf, entries, cdSize, cdOffset }
}

function readEntryData(zip, entry) {
  const { buf } = zip
  const lfh = entry.localOffset
  if (lfh + 30 > buf.length || buf.readUInt32LE(lfh) !== LFH_SIG) {
    throw new Error(`本地文件头损坏：${entry.name}`)
  }
  const nameLen = buf.readUInt16LE(lfh + 26)
  const extraLen = buf.readUInt16LE(lfh + 28)
  const start = lfh + 30 + nameLen + extraLen
  const raw = buf.subarray(start, start + entry.compSize)
  if (entry.method === 0) return Buffer.from(raw)
  if (entry.method === 8) return zlib.inflateRawSync(raw)
  throw new Error(`不支持的压缩方法 ${entry.method}：${entry.name}`)
}

const SKIP_PARTS = new Set(['__MACOSX', '.git', 'node_modules'])
const SKIP_NAMES = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini'])

function skipEntry(rel) {
  const parts = rel.split('/')
  return parts.slice(0, -1).some((p) => SKIP_PARTS.has(p)) || SKIP_NAMES.has(parts[parts.length - 1])
}

function walkSource(dir) {
  const out = new Map()
  const visit = (d) => {
    let entries
    try {
      entries = fs.readdirSync(d, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      if (e.isSymbolicLink()) continue
      const full = path.join(d, e.name)
      if (e.isDirectory()) {
        if (SKIP_PARTS.has(e.name)) continue
        visit(full)
        continue
      }
      if (!e.isFile() || SKIP_NAMES.has(e.name)) continue
      out.set(path.relative(dir, full).split(path.sep).join('/'), full)
    }
  }
  visit(dir)
  return out
}

function hashFile(file, algo) {
  const h = crypto.createHash(algo)
  const fd = fs.openSync(file, 'r')
  const chunk = Buffer.allocUnsafe(1 << 20)
  try {
    let n
    while ((n = fs.readSync(fd, chunk, 0, chunk.length, null)) > 0) h.update(chunk.subarray(0, n))
  } finally {
    fs.closeSync(fd)
  }
  return h.digest('hex')
}

function fmtBytes(n) {
  if (n < 1024) return `${n} B`
  if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / 1048576).toFixed(2)} MB`
}

function normalizeTop(archiveNames, sourceNames) {
  if (archiveNames.size === 0 || sourceNames.size === 0) return { stripped: false, map: archiveNames }
  let overlap = 0
  for (const n of archiveNames.keys()) if (sourceNames.has(n)) overlap++
  if (overlap > 0) return { stripped: false, map: archiveNames }
  if ([...archiveNames.keys()].some((n) => !n.includes('/'))) return { stripped: false, map: archiveNames }
  const tops = new Set([...archiveNames.keys()].map((n) => n.split('/', 1)[0]))
  if (tops.size !== 1) return { stripped: false, map: archiveNames }

  const stripped = new Map()
  for (const [name, value] of archiveNames) {
    const rest = name.split('/').slice(1).join('/')
    if (rest) stripped.set(rest, value)
  }
  let hit = 0
  for (const n of stripped.keys()) if (sourceNames.has(n)) hit++
  if (hit === 0) return { stripped: false, map: archiveNames }
  return { stripped: true, map: stripped }
}

export function verifyZip(input) {
  const limit = Number.isInteger(input.maxFindings) && input.maxFindings >= 1
    ? Math.min(input.maxFindings, MAX_FINDINGS_CAP)
    : DEFAULT_MAX_FINDINGS
  const algo = input.hash === 'md5' ? 'md5' : 'sha256'
  const zipPath = path.resolve(input.zipPath)
  const lines = []

  let zip
  try {
    zip = readZip(zipPath)
  } catch (e) {
    return { ok: false, text: `zip_verify ${zipPath}\nERROR: ${e.message}` }
  }

  const files = zip.entries.filter((e) => !e.name.endsWith('/') && !skipEntry(e.name))
  const problems = []
  const notes = []

  let totalFindings = 0
  let printedFindings = 0
  const addProblem = (line) => {
    totalFindings++
    if (printedFindings < limit) {
      problems.push(line)
      printedFindings++
    }
  }

  let crcFail = 0
  let inflateFail = 0
  const hashes = new Map()
  for (const e of files) {
    let data
    try {
      data = readEntryData(zip, e)
    } catch (err) {
      inflateFail++
      addProblem(`解压失败 ${e.name}：${err.message}`)
      continue
    }
    const actualCrc = crc32(data)
    if (actualCrc !== e.crc) {
      crcFail++
      addProblem(`CRC 不符 ${e.name}（记录 ${e.crc.toString(16)}，实际 ${actualCrc.toString(16)}）`)
    }
    if (data.length !== e.uncompSize) {
      addProblem(`解压后大小不符 ${e.name}（记录 ${e.uncompSize}，实际 ${data.length}）`)
    }
    if (input.sourceDir) hashes.set(e.name, crypto.createHash(algo).update(data).digest('hex'))
  }

  const suspicious = files.filter((e) => e.encoding === 'gbk' || e.encoding === 'latin1 (fallback)')
  if (suspicious.length) {
    notes.push(`${suspicious.length} 个条目名未标记 UTF-8 且按 UTF-8 解不出来（可能是 GBK），在其他系统上可能显示乱码：`)
    for (const e of suspicious.slice(0, 10)) notes.push(`  ${e.name}  [${e.encoding}]`)
  }
  const unflagged = files.filter((e) => e.encoding === 'utf-8 (recovered)').length
  if (unflagged) notes.push(`${unflagged} 个条目名是 UTF-8 内容但没打 UTF-8 标志位（兼容大部分解压工具，个别老工具会乱码）`)

  let stripped = false
  if (input.sourceDir) {
    const srcDir = path.resolve(input.sourceDir)
    const src = walkSource(srcDir)
    const archiveNames = new Map(files.map((e) => [e.name, e]))
    const norm = normalizeTop(archiveNames, src)
    stripped = norm.stripped
    const archive = norm.map

    const missing = []
    const diff = []
    for (const [rel, full] of src) {
      const e = archive.get(rel)
      if (!e) {
        missing.push(rel)
        continue
      }
      const srcHash = hashFile(full, algo)
      const zipHash = hashes.get(e.name)
      if (zipHash && zipHash !== srcHash) diff.push(rel)
    }

    const extra = [...archive.keys()].filter((n) => !src.has(n))

    if (missing.length) {
      problems.push(`${missing.length} 个源文件不在包里：`)
      for (const m of missing) addProblem(`  - ${m}`)
    }
    if (diff.length) {
      problems.push(`${diff.length} 个文件内容不一致（${algo}）：`)
      for (const d of diff) addProblem(`  ≠ ${d}`)
    }
    if (extra.length) {
      problems.push(`${extra.length} 个包内文件在源目录里找不到：`)
      for (const x of extra) addProblem(`  + ${x}`)
    }
    lines.push(`源目录 : ${srcDir}（${src.size} 个文件）`)
  }

  const pass = totalFindings === 0 && files.length > 0

  lines.unshift(`zip_verify ${zipPath}`)
  lines.splice(1, 0, `${files.length} entries · ${fmtBytes(zip.entries.reduce((s, e) => s + e.uncompSize, 0))} 解压后 · verdict: ${pass ? 'PASS' : 'FAIL'}`)
  if (stripped) lines.push('顶层目录 : 已剥离（包里多套了一层与源目录同名的文件夹）')
  lines.push('')
  lines.push('## 校验')
  lines.push(`  逐条目解压 : ${inflateFail === 0 ? '全部成功' : `${inflateFail} 个失败`}`)
  lines.push(`  CRC32      : ${crcFail === 0 ? '全部相符' : `${crcFail} 个不符`}`)
  lines.push(`  压缩方式   : ${[...new Set(files.map((e) => (e.method === 0 ? 'stored' : e.method === 8 ? 'deflate' : `method ${e.method}`)))].join(', ') || '—'}`)
  if (notes.length) {
    lines.push('')
    lines.push('## 编码')
    for (const n of notes) lines.push(`  ${n}`)
  }
  if (problems.length) {
    lines.push('')
    lines.push('## 问题')
    for (const p of problems) lines.push(`  ${p}`)
  } else {
    lines.push('')
    lines.push('## 问题')
    lines.push('  无 ✅')
  }

  const truncated = totalFindings > printedFindings
  lines.push('')
  lines.push('## 截断')
  lines.push(`  truncated: ${truncated}`)
  lines.push(`  totalFindings: ${totalFindings}`)
  lines.push(`  maxFindings: ${limit}`)
  if (truncated) {
    lines.push(`  只保留前 ${printedFindings} 条，另有 ${totalFindings - printedFindings} 条未列出；`)
    lines.push(`  调大 maxFindings 可看到更多（1-${MAX_FINDINGS_CAP}，默认 ${DEFAULT_MAX_FINDINGS}）。`)
  }

  return { ok: pass, text: lines.join('\n'), truncated, totalFindings, maxFindings: limit }
}

export function listZip(file) {
  const zipPath = path.resolve(file)
  let zip
  try {
    zip = readZip(zipPath)
  } catch (e) {
    return `zip_list ${zipPath}\nERROR: ${e.message}`
  }
  const files = zip.entries.filter((e) => !e.name.endsWith('/'))
  const out = [`zip_list ${zipPath}`, `${files.length} entries · ${fmtBytes(files.reduce((s, e) => s + e.uncompSize, 0))} 解压后`, '']
  for (const e of files) {
    out.push(`  ${fmtBytes(e.uncompSize).padStart(10)}  ${e.method === 8 ? 'deflate' : 'stored '}  ${e.name}`)
  }
  return out.join('\n')
}
