// dsh-zip-verify —— 交付包打出来之后，验证它真的能原样还原。
//
// 工具：
//   zip_verify  逐条目 CRC 校验 + 与源目录逐文件哈希对账 + 编码风险提示
//   zip_list    只列条目，不做校验
//
// 为什么不用现成解压工具：Git Bash 的 `unzip` 会把 Compress-Archive 写的 UTF-8 条目名
// 解成乱码，然后对着一份完全正常的 zip 报一堆告警。这里直接读中央目录，按文件里的
// UTF-8 标志位判断该用什么编码，不给中间工具歪曲的机会。
//
// 只读实现，不落盘解压：条目在内存里 inflate，算完哈希就丢。

import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import crypto from 'node:crypto'
import Schema from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'

export const name = 'zip-verify'
export const inject = ['tools']

export const Config = Schema.object({
  maxFindings: Schema.number().default(40).min(1).max(500)
    .description('问题和差异最多列出的条数（1-500，默认 40）。超出后报告只保留前 N 条，并标注截断总数。'),
  hash: Schema.string().default('sha256').description('对账用的哈希算法：sha256 或 md5。'),
})

// 报告里「问题」条目的上限：以前写死成 40，用户改不了，被截断了也看不出来。
// 现在由工具参数 maxFindings 决定，Config 里的同名配置是兜底默认值，两者共用这一组常量。
const DEFAULT_MAX_FINDINGS = 40
const MAX_FINDINGS_CAP = 500

function describeValue(value) {
  return typeof value === 'string' ? JSON.stringify(value) : String(value)
}

// 显式传入的上限必须读得懂：
//   1..500 的整数        -> 用它
//   undefined / null     -> 视为「没传」，交给 Config 或内置默认值
//   0 / 负数 / 小数 / 非数字 -> 返回 error，由调用方落成 ERROR 文本
// 一个可选参数不该让工具抛异常，所以这里只返回结果，不 throw。
function readMaxFindings(raw, field = 'maxFindings') {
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

// ---------------------------------------------------------------- CRC32

const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[i] = c >>> 0
  }
  return t
})()

function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

// ---------------------------------------------------------------- ZIP 读取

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
  // 位 11 置位表示名字是 UTF-8。未置位时先按 UTF-8 解，解不通就按 GBK 提示。
  const utf8Flag = (flags & 0x0800) !== 0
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

function readZip(file) {
  const buf = fs.readFileSync(file)
  const eocd = findEocd(buf)
  if (eocd < 0) throw new Error('不是可识别的 ZIP：找不到中央目录结尾记录')

  let total = buf.readUInt16LE(eocd + 10)
  let cdSize = buf.readUInt32LE(eocd + 12)
  let cdOffset = buf.readUInt32LE(eocd + 16)

  // Zip64：上面三个字段溢出时会写到 zip64 EOCD 里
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

    // Zip64 扩展字段：按需覆盖 32 位字段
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

// Compress-Archive 常把内容整包到一个与源目录同名的顶层文件夹里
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

function verify(input) {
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

  // 问题条目统一走 addProblem：totalFindings 是真实发现的总数（不受上限影响），
  // printedFindings 是真正写进报告的条数。两者不等即为截断，报告末尾会明确写出来。
  // 各类问题的汇总行（「N 个源文件不在包里：」）不算条目，只用来交代这一类有多少。
  let totalFindings = 0
  let printedFindings = 0
  const addProblem = (line) => {
    totalFindings++
    if (printedFindings < limit) {
      problems.push(line)
      printedFindings++
    }
  }

  // 1. 逐条目 CRC 与解压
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

  // 2. 编码风险
  const suspicious = files.filter((e) => e.encoding === 'gbk' || e.encoding === 'latin1 (fallback)')
  if (suspicious.length) {
    notes.push(`${suspicious.length} 个条目名未标记 UTF-8 且按 UTF-8 解不出来（可能是 GBK），在其他系统上可能显示乱码：`)
    for (const e of suspicious.slice(0, 10)) notes.push(`  ${e.name}  [${e.encoding}]`)
  }
  const unflagged = files.filter((e) => e.encoding === 'utf-8 (recovered)').length
  if (unflagged) notes.push(`${unflagged} 个条目名是 UTF-8 内容但没打 UTF-8 标志位（兼容大部分解压工具，个别老工具会乱码）`)

  // 3. 与源目录对账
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

  // 截断是显式的：不管有没有截断，这三行都会输出，脚本和人都能读到真实总数。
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

function listZip(file) {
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

function registerVerify(ctx, config) {
  ctx.tools.register(
    defineTool({
      name: 'zip_verify',
      description:
        'Verify a delivery zip actually round-trips: decompresses every entry, checks its CRC32, ' +
        'and compares each file against a source directory by hash. Reports entry-name encoding ' +
        'risks (unflagged UTF-8, or names that only decode as GBK) instead of trusting an external ' +
        'unzip tool, which is what turns a perfectly good Compress-Archive output into mojibake. ' +
        'Use before handing a build to someone else. ' +
        'maxFindings (1-500, default 40) caps how many problem lines are printed; when the report is ' +
        'truncated it says so with truncated: true and totalFindings, so a cut-off list is never silent.',
      parameters: {
        zipPath: { type: 'string', required: true, description: '要验证的 zip 路径。' },
        sourceDir: { type: 'string', description: '源目录；给了就逐文件对账，不给只做 CRC 与编码检查。' },
        hash: { type: 'string', description: '对账哈希：sha256（默认）或 md5。' },
        maxFindings: {
          type: 'integer',
          minimum: 1,
          maximum: 500,
          default: 40,
          description:
            '问题和差异最多列出的条数（1-500，默认 40）。超出后报告只保留前 N 条，' +
            '并在「## 截断」里输出 truncated: true 与 totalFindings（截断前的完整总数）。',
        },
      },
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
      async execute(args) {
        if (!args.zipPath) return 'ERROR: zipPath is required.'
        // 上限的优先级：工具参数 -> Config.maxFindings -> 内置默认值。
        // 非法值一律落成可读的 ERROR 文本，不抛异常。
        const fromArgs = readMaxFindings(args.maxFindings)
        if (fromArgs.error) return `ERROR: ${fromArgs.error}`
        let maxFindings = fromArgs.value
        if (maxFindings === null) {
          const fromConfig = readMaxFindings(config?.maxFindings, 'config.maxFindings')
          if (fromConfig.error) return `ERROR: ${fromConfig.error}`
          maxFindings = fromConfig.value
        }
        const zipPath = String(args.zipPath).replace(/^~/, process.env.USERPROFILE ?? '')
        if (!fs.existsSync(zipPath)) return `ERROR: 文件不存在: ${zipPath}`
        return verify({
          zipPath,
          sourceDir: args.sourceDir ? String(args.sourceDir).replace(/^~/, process.env.USERPROFILE ?? '') : null,
          hash: args.hash ?? config?.hash ?? 'sha256',
          maxFindings,
        }).text
      },
    }),
  )
}

function registerList(ctx) {
  ctx.tools.register(
    defineTool({
      name: 'zip_list',
      description: 'List a zip archive\'s entries with their uncompressed size and compression method, without verifying anything.',
      parameters: {
        zipPath: { type: 'string', required: true, description: 'zip 路径。' },
      },
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
      async execute(args) {
        if (!args.zipPath) return 'ERROR: zipPath is required.'
        return listZip(String(args.zipPath).replace(/^~/, process.env.USERPROFILE ?? ''))
      },
    }),
  )
}

export function apply(ctx, config) {
  registerVerify(ctx, config)
  registerList(ctx)
}
