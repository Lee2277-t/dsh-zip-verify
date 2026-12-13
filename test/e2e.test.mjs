// 端到端测试：在独立 node 子进程里 import 真实插件入口，用假 ctx 调 apply(ctx)，
// 再逐个调用注册出来的 tool.execute()，断言返回结构和失败路径。
//
// 依赖说明：index.js 里 `import { defineTool } from '@deepseek-ai/dsh-tools'`，那是宿主
// 提供的可选 peer 依赖（本仓库没装，也不该为跑测试装）。子进程先尝试真实模块，拿不到就
// 用模块解析钩子注入一个最小 defineTool 替身（identity + 形状校验）。被测的始终是真实的
// index.js，只有 defineTool 是替身 —— 它不参与任何被测逻辑。
//
// 所有 fixture（源目录、zip、替身模块）都落在 os.tmpdir()，测试结束即删，不碰仓库里的文件。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = path.resolve(HERE, '..')
const ENTRY = path.join(PLUGIN_ROOT, 'index.js')

// 子进程脚本：不写回文件，只把结果 JSON 写到 payload.outPath。
// 注意：这里刻意不用反引号和 ${}，避免和宿主模板字符串冲突。
const CHILD_SOURCE = `
import { register } from 'node:module'
import fs from 'node:fs'
import { pathToFileURL } from 'node:url'

const payload = JSON.parse(process.env.ZIPVERIFY_TEST_PAYLOAD || '{}')
const report = {
  usedHostModule: false,
  shimInstalled: false,
  module: null,
  ctxLog: null,
  tools: [],
  calls: [],
  applyError: null,
}

async function installShim () {
  const shimUrl = pathToFileURL(payload.shimPath).href
  const hook =
    'export async function resolve (specifier, context, nextResolve) {' +
    '  if (specifier === "@deepseek-ai/dsh-tools") {' +
    '    return { url: ' + JSON.stringify(shimUrl) + ', shortCircuit: true, format: "module" }' +
    '  }' +
    '  return nextResolve(specifier, context)' +
    '}'
  register('data:text/javascript,' + encodeURIComponent(hook))
  report.shimInstalled = true
}

async function main () {
  try {
    await import('@deepseek-ai/dsh-tools')
    report.usedHostModule = true
  } catch {
    await installShim()
  }

  const mod = await import(pathToFileURL(payload.entry).href)
  report.module = {
    name: mod.name,
    inject: Array.isArray(mod.inject) ? mod.inject.slice() : (mod.inject ?? null),
    applyType: typeof mod.apply,
    hasConfig: Boolean(mod.Config),
  }

  const registered = []
  const ctxLog = { inject: [], effect: [], logger: [] }
  const ctx = {
    tools: {
      register (tool) {
        registered.push(tool)
      },
    },
    inject (deps) {
      ctxLog.inject.push(deps)
    },
    effect (fn) {
      ctxLog.effect.push(typeof fn)
    },
    logger (name) {
      ctxLog.logger.push(String(name))
      return { name, info () {}, warn () {}, error () {}, debug () {} }
    },
    on () {},
    emit () {},
  }

  try {
    await mod.apply(ctx, payload.config ?? {})
  } catch (error) {
    report.applyError = { name: error && error.name, message: String(error && error.message) }
  }
  report.ctxLog = ctxLog

  report.tools = registered.map((tool) => {
    const params = tool && tool.parameters ? tool.parameters : {}
    let renderProbe = null
    let renderThrew = null
    try {
      renderProbe = tool && tool.output && typeof tool.output.render === 'function'
        ? tool.output.render({}, 'probe')
        : null
    } catch (error) {
      renderThrew = String(error && error.message)
    }
    return {
      name: tool && tool.name,
      hasExecute: typeof (tool && tool.execute) === 'function',
      hasDescription: typeof (tool && tool.description) === 'string' && tool.description.length > 0,
      description: typeof (tool && tool.description) === 'string' ? tool.description : '',
      paramKeys: Object.keys(params),
      requiredParams: Object.keys(params).filter((key) => params[key] && params[key].required === true),
      paramTypes: Object.fromEntries(Object.entries(params).map(([key, value]) => [key, (value && value.type) || null])),
      paramSpecs: Object.fromEntries(Object.entries(params).map(([key, value]) => [key, value ? {
        type: value.type ?? null,
        required: value.required === true,
        minimum: value.minimum ?? null,
        maximum: value.maximum ?? null,
        default: value.default ?? null,
        description: typeof value.description === 'string' ? value.description : '',
      } : null])),
      outputSchemaType: (tool && tool.output && tool.output.schema && tool.output.schema.type) || null,
      renderProbe,
      renderThrew,
    }
  })

  for (const call of payload.calls) {
    const record = { tool: call.tool, label: call.label, missing: false, valueType: null, value: null, threw: null }
    const tool = registered.find((candidate) => candidate && candidate.name === call.tool)
    if (!tool) {
      record.missing = true
      report.calls.push(record)
      continue
    }
    try {
      const value = await tool.execute(call.args)
      record.valueType = typeof value
      record.value = typeof value === 'string' && value.length > 20000 ? value.slice(0, 20000) : value
    } catch (error) {
      record.threw = { name: error && error.name, message: String(error && error.message) }
    }
    report.calls.push(record)
  }

  return report
}

main()
  .then((report) => {
    fs.writeFileSync(payload.outPath, JSON.stringify(report))
  })
  .catch((error) => {
    fs.writeFileSync(payload.outPath, JSON.stringify({
      fatal: {
        name: error && error.name,
        message: String(error && error.message),
        stack: String(error && error.stack).split('\\n').slice(0, 6),
      },
    }))
    process.exitCode = 1
  })
`

// ------------------------------------------------------------ 基础设施

const SHIM_SOURCE = [
  '// 最小 @deepseek-ai/dsh-tools 替身：只保留插件真正用到的 defineTool。',
  'export function defineTool (definition) {',
  "  if (!definition || typeof definition !== 'object') throw new TypeError('defineTool: definition must be an object')",
  "  if (typeof definition.name !== 'string' || definition.name.length === 0) throw new TypeError('defineTool: name is required')",
  "  if (typeof definition.execute !== 'function') throw new TypeError('defineTool: execute must be a function')",
  '  return definition',
  '}',
  '',
].join('\n')

function makeWorkdir (t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-zip-verify-'))
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      // 临时目录清不掉不影响测试结论
    }
  })
  return dir
}

// 起一个独立 node 进程：import 真实入口 -> 假 ctx 调 apply -> 按顺序调用 tool.execute。
function runPlugin (workdir, { config = {}, calls = [] } = {}) {
  const shimPath = path.join(workdir, 'dsh-tools-shim.mjs')
  fs.writeFileSync(shimPath, SHIM_SOURCE, 'utf8')
  const outPath = path.join(workdir, 'report.json')
  const payload = { entry: ENTRY, shimPath, outPath, config, calls }

  execFileSync(process.execPath, ['--input-type=module', '--no-warnings', '-e', CHILD_SOURCE], {
    cwd: PLUGIN_ROOT,
    env: { ...process.env, ZIPVERIFY_TEST_PAYLOAD: JSON.stringify(payload) },
    encoding: 'utf8',
    timeout: 60000,
  })

  assert.ok(fs.existsSync(outPath), '子进程没有产出 report.json')
  const report = JSON.parse(fs.readFileSync(outPath, 'utf8'))
  assert.equal(report.fatal, undefined, `子进程致命错误：${JSON.stringify(report.fatal)}`)
  assert.equal(report.applyError, null, `apply(ctx) 抛错：${JSON.stringify(report.applyError)}`)
  return report
}

function callOf (report, label) {
  const record = report.calls.find((call) => call.label === label)
  assert.ok(record, `没有拿到调用记录：${label}（实际：${report.calls.map((c) => c.label).join(', ')}）`)
  return record
}

// 正常路径：取文本返回值，断言没抛异常、类型是 string。
function textOf (report, label) {
  const record = callOf(report, label)
  assert.equal(record.threw, null, `${label} 不该抛异常，实际抛了 ${JSON.stringify(record.threw)}`)
  assert.equal(record.valueType, 'string', `${label} 应该返回 string`)
  return record.value
}

// 错误路径：返回 ERROR 文本，且没有未捕获异常。
function errorTextOf (report, label) {
  const text = textOf(report, label)
  assert.match(text, /ERROR:/, `${label} 应该以 ERROR 汇报而不是抛异常`)
  return text
}

function writeSources (dir, files) {
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, ...rel.split('/'))
    fs.mkdirSync(path.dirname(full), { recursive: true })
    fs.writeFileSync(full, content)
  }
  return dir
}

// ------------------------------------------------------------ 极简 zip 写入器
// 只覆盖本插件读的那几个字段，用来构造正常包和各种坏包（错 CRC / 坏本地头 / 未知压缩方法 /
// 不带 UTF-8 标志位 / GBK 条目名）。不依赖任何第三方库，输出就是可校验的真实 zip 字节。

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[i] = c >>> 0
  }
  return table
})()

function crc32 (buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

/**
 * @param {Array<{name?: string, nameBytes?: Buffer, data?: string|Buffer, method?: number,
 *                utf8Flag?: boolean, crc?: number, corruptLocalHeader?: boolean}>} files
 */
function buildZip (files) {
  const localChunks = []
  const centralChunks = []
  let offset = 0

  for (const file of files) {
    const nameBuf = file.nameBytes ?? Buffer.from(file.name ?? '', 'utf8')
    const method = file.method ?? 8
    const isDir = nameBuf.length > 0 && nameBuf[nameBuf.length - 1] === 0x2f
    const body = isDir ? Buffer.alloc(0) : Buffer.isBuffer(file.data) ? file.data : Buffer.from(file.data ?? '', 'utf8')
    const comp = method === 8 ? zlib.deflateRawSync(body) : body
    const crc = (file.crc ?? crc32(body)) >>> 0
    const flags = file.utf8Flag === false ? 0 : 0x0800
    const nameLen = nameBuf.length

    const lfh = Buffer.alloc(30)
    lfh.writeUInt32LE(file.corruptLocalHeader ? 0 : 0x04034b50, 0)
    lfh.writeUInt16LE(20, 4)
    lfh.writeUInt16LE(flags, 6)
    lfh.writeUInt16LE(method, 8)
    lfh.writeUInt16LE(0x4a00, 10)
    lfh.writeUInt16LE(0x5a21, 12)
    lfh.writeUInt32LE(crc, 14)
    lfh.writeUInt32LE(comp.length, 18)
    lfh.writeUInt32LE(body.length, 22)
    lfh.writeUInt16LE(nameLen, 26)
    lfh.writeUInt16LE(0, 28)

    const local = Buffer.concat([lfh, nameBuf, comp])
    localChunks.push(local)

    const cd = Buffer.alloc(46)
    cd.writeUInt32LE(0x02014b50, 0)
    cd.writeUInt16LE(20, 4)
    cd.writeUInt16LE(20, 6)
    cd.writeUInt16LE(flags, 8)
    cd.writeUInt16LE(method, 10)
    cd.writeUInt16LE(0x4a00, 12)
    cd.writeUInt16LE(0x5a21, 14)
    cd.writeUInt32LE(crc, 16)
    cd.writeUInt32LE(comp.length, 20)
    cd.writeUInt32LE(body.length, 24)
    cd.writeUInt16LE(nameLen, 28)
    cd.writeUInt16LE(0, 30)
    cd.writeUInt16LE(0, 32)
    cd.writeUInt16LE(0, 34)
    cd.writeUInt16LE(0, 36)
    cd.writeUInt32LE(0, 38)
    cd.writeUInt32LE(offset, 42)
    centralChunks.push(Buffer.concat([cd, nameBuf]))

    offset += local.length
  }

  const cdBuf = Buffer.concat(centralChunks)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(files.length, 8)
  eocd.writeUInt16LE(files.length, 10)
  eocd.writeUInt32LE(cdBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20)

  return Buffer.concat([...localChunks, cdBuf, eocd])
}

function writeZip (file, files) {
  fs.writeFileSync(file, buildZip(files))
  return file
}

// ------------------------------------------------------------ 模块契约

test('模块契约：导出 name/inject/Config，apply(ctx) 可用', (t) => {
  const report = runPlugin(makeWorkdir(t))
  assert.equal(report.module.applyType, 'function', 'apply 必须导出为函数')
  assert.ok(Array.isArray(report.module.inject), 'inject 应该是数组')
  assert.ok(report.module.inject.includes('tools'), `inject 必须包含 tools，实际 ${JSON.stringify(report.module.inject)}`)
  assert.ok(report.module.hasConfig, '应该导出 Config 供宿主校验配置')
  assert.equal(report.module.name, 'zip-verify')
  // 插件只该依赖 ctx.tools，不该顺手 grab 别的服务
  assert.deepEqual(report.module.inject, ['tools'])
})

test('apply(ctx) 注册两个工具，参数/输出 schema 形状正确', (t) => {
  const report = runPlugin(makeWorkdir(t))
  assert.equal(report.tools.length, 2, `应该注册 2 个工具，实际 ${report.tools.length}`)
  assert.deepEqual(report.tools.map((tool) => tool.name).sort(), ['zip_list', 'zip_verify'])
  assert.deepEqual(report.ctxLog.inject, [], '导出式 inject 下不该再调 ctx.inject()')

  for (const tool of report.tools) {
    assert.equal(tool.hasExecute, true, `${tool.name} 缺少 execute`)
    assert.equal(tool.hasDescription, true, `${tool.name} 缺少 description`)
    assert.equal(tool.outputSchemaType, 'string', `${tool.name} 的 output.schema.type 应该是 string`)
    assert.deepEqual(tool.requiredParams, ['zipPath'], `${tool.name} 应只有 zipPath 必填`)
    assert.equal(tool.paramTypes.zipPath, 'string', `${tool.name} 的 zipPath 参数类型应该是 string`)
    assert.equal(tool.renderThrew, null, `${tool.name} 的 output.render 抛错了`)
    assert.deepEqual(tool.renderProbe, [{ type: 'text', text: 'probe' }], `${tool.name} 的 render 应产出 text part`)
  }

  const verify = report.tools.find((tool) => tool.name === 'zip_verify')
  assert.deepEqual(verify.paramKeys.sort(), ['hash', 'maxFindings', 'sourceDir', 'zipPath'], 'zip_verify 应接受 zipPath/sourceDir/hash/maxFindings')
  const list = report.tools.find((tool) => tool.name === 'zip_list')
  assert.deepEqual(list.paramKeys, ['zipPath'], 'zip_list 只接受 zipPath')
})

// ------------------------------------------------------------ zip_verify 正常路径

test('zip_verify 干净包：verdict PASS，逐条目解压与 CRC 全部通过', (t) => {
  const dir = makeWorkdir(t)
  const src = writeSources(path.join(dir, 'src'), {
    'index.html': '<!doctype html><title>hi</title>',
    'js/app.js': 'console.log("hello")',
    'data/empty.txt': '',
  })
  const zipPath = writeZip(path.join(dir, 'clean.zip'), [
    { name: 'index.html', data: '<!doctype html><title>hi</title>' },
    { name: 'js/app.js', data: 'console.log("hello")' },
    { name: 'data/empty.txt', data: '', method: 0 },
  ])

  const report = runPlugin(dir, {
    calls: [
      { tool: 'zip_verify', label: 'verify', args: { zipPath } },
      { tool: 'zip_verify', label: 'verify-src', args: { zipPath, sourceDir: src } },
    ],
  })

  const plain = textOf(report, 'verify')
  assert.match(plain, /verdict: PASS/, `干净包应 PASS，实际输出：\n${plain}`)
  assert.match(plain, /3 entries/, '应报告 3 个文件条目')
  assert.match(plain, /全部成功/, '3 个条目都应该解压成功')
  assert.match(plain, /全部相符/, '3 个条目的 CRC 都应该相符')
  assert.doesNotMatch(plain, /≠/, '干净包不该报内容不一致')

  const withSource = textOf(report, 'verify-src')
  assert.match(withSource, /verdict: PASS/, `与源目录对账应 PASS，实际输出：\n${withSource}`)
  assert.ok(withSource.includes(src), '应回显源目录路径')
  assert.doesNotMatch(withSource, /≠/, '干净包不该报内容不一致')
})

test('zip_verify 顶层目录自动剥离：包内多套一层同名目录时仍能对账通过', (t) => {
  const dir = makeWorkdir(t)
  const src = writeSources(path.join(dir, 'dist'), {
    'index.html': '<h1>delivery</h1>',
    'a/b.txt': 'nested',
  })
  const zipPath = writeZip(path.join(dir, 'wrapped.zip'), [
    { name: 'dist/index.html', data: '<h1>delivery</h1>' },
    { name: 'dist/a/b.txt', data: 'nested' },
  ])

  const text = textOf(runPlugin(dir, {
    calls: [{ tool: 'zip_verify', label: 'verify', args: { zipPath, sourceDir: src } }],
  }), 'verify')

  assert.match(text, /verdict: PASS/, `剥离顶层目录后应该 PASS，实际输出：\n${text}`)
  assert.match(text, /已剥离|剥离/, '应该明确提示「顶层目录已剥离」，而不是静默改路径')
  assert.doesNotMatch(text, /≠/, '剥离后不该有内容不一致')
})

// ------------------------------------------------------------ zip_verify 对账失败

test('zip_verify 内容不一致：FAIL，并指出是哪个文件', (t) => {
  const dir = makeWorkdir(t)
  const src = writeSources(path.join(dir, 'src'), {
    'app.js': 'shipped version',
    'keep.txt': 'same',
  })
  const zipPath = writeZip(path.join(dir, 'mismatch.zip'), [
    { name: 'app.js', data: 'stale version' },
    { name: 'keep.txt', data: 'same' },
  ])

  const text = textOf(runPlugin(dir, {
    calls: [{ tool: 'zip_verify', label: 'verify', args: { zipPath, sourceDir: src } }],
  }), 'verify')

  assert.match(text, /verdict: FAIL/, `内容不一致必须 FAIL，实际输出：\n${text}`)
  assert.match(text, /≠/, '应该用 ≠ 标出不一致的文件')
  assert.ok(text.includes('app.js'), '应该点名不一致的文件')
})

test('zip_verify 源文件不在包里：FAIL，并列出缺失文件', (t) => {
  const dir = makeWorkdir(t)
  const src = writeSources(path.join(dir, 'src'), {
    'present.txt': 'ok',
    'missing.txt': 'not shipped',
  })
  const zipPath = writeZip(path.join(dir, 'incomplete.zip'), [
    { name: 'present.txt', data: 'ok' },
  ])

  const text = textOf(runPlugin(dir, {
    calls: [{ tool: 'zip_verify', label: 'verify', args: { zipPath, sourceDir: src } }],
  }), 'verify')

  assert.match(text, /verdict: FAIL/, '缺文件必须 FAIL')
  assert.ok(text.includes('missing.txt'), '应该点名缺失的文件')
  assert.match(text, /不在包里/, '应该给出「源文件不在包里」这一类问题')
})

test('zip_verify 包内多出源目录没有的文件：FAIL，并列出多余文件', (t) => {
  const dir = makeWorkdir(t)
  const src = writeSources(path.join(dir, 'src'), { 'a.txt': 'a' })
  const zipPath = writeZip(path.join(dir, 'extra.zip'), [
    { name: 'a.txt', data: 'a' },
    { name: 'debug.log', data: 'should not ship' },
  ])

  const text = textOf(runPlugin(dir, {
    calls: [{ tool: 'zip_verify', label: 'verify', args: { zipPath, sourceDir: src } }],
  }), 'verify')

  assert.match(text, /verdict: FAIL/, '多文件必须 FAIL')
  assert.ok(text.includes('debug.log'), '应该点名多出来的文件')
  assert.match(text, /找不到/, '应该给出「包内文件在源目录里找不到」这一类问题')
})

test('zip_verify sourceDir 指到不存在的目录时不能误判为 PASS', (t) => {
  const dir = makeWorkdir(t)
  const zipPath = writeZip(path.join(dir, 'x.zip'), [{ name: 'a.txt', data: 'a' }])
  const ghost = path.join(dir, 'no-such-dir')

  const text = textOf(runPlugin(dir, {
    calls: [{ tool: 'zip_verify', label: 'verify', args: { zipPath, sourceDir: ghost } }],
  }), 'verify')

  assert.match(text, /verdict: FAIL/, `源目录不存在时不能给出 PASS（否则是静默假阳性），实际输出：\n${text}`)
})

// ------------------------------------------------------------ zip_verify 坏包

test('zip_verify CRC 不符：FAIL，报 CRC 问题而不是通过', (t) => {
  const dir = makeWorkdir(t)
  const zipPath = writeZip(path.join(dir, 'bad-crc.zip'), [
    { name: 'good.txt', data: 'good' },
    { name: 'corrupt.txt', data: 'real content', crc: 0xdeadbeef },
  ])

  const text = textOf(runPlugin(dir, {
    calls: [{ tool: 'zip_verify', label: 'verify', args: { zipPath } }],
  }), 'verify')

  assert.match(text, /verdict: FAIL/, 'CRC 不符必须 FAIL')
  assert.match(text, /CRC/, '应该显式报 CRC 问题')
  assert.ok(text.includes('corrupt.txt'), '应该点名 CRC 坏掉的条目')
  assert.match(text, /个不符/, '应该汇总 CRC 不符的条目数')
})

test('zip_verify 未知压缩方法 / 本地文件头损坏：算解压失败，不误判通过', (t) => {
  const dir = makeWorkdir(t)
  const zipPath = writeZip(path.join(dir, 'weird.zip'), [
    { name: 'ok.txt', data: 'ok' },
    { name: 'bzip2.txt', data: 'payload', method: 12 },
    { name: 'broken-header.txt', data: 'payload', corruptLocalHeader: true },
  ])

  const text = textOf(runPlugin(dir, {
    calls: [{ tool: 'zip_verify', label: 'verify', args: { zipPath } }],
  }), 'verify')

  assert.match(text, /verdict: FAIL/, '解压失败必须 FAIL')
  assert.match(text, /解压失败/, '应该把解不出来的条目算作解压失败')
  assert.match(text, /不支持的压缩方法/, '未知压缩方法要明确报出来')
  assert.ok(text.includes('本地文件头损坏'), '本地文件头损坏要明确报出来')
  assert.match(text, /个失败/, '应该汇总解压失败的条目数')
})

// ------------------------------------------------------------ 编码风险（本插件的核心价值）

test('zip_verify 未打 UTF-8 标志位的中文名：只提示编码风险，不误判 FAIL', (t) => {
  const dir = makeWorkdir(t)
  const src = writeSources(path.join(dir, 'src'), { '中文名.txt': '内容', 'ascii.txt': 'x' })
  // Compress-Archive 的典型行为：名字是 UTF-8 字节，但 flags 里没有 0x0800 标志位
  const zipPath = writeZip(path.join(dir, 'unflagged.zip'), [
    { name: '中文名.txt', data: '内容', utf8Flag: false },
    { name: 'ascii.txt', data: 'x', utf8Flag: false },
  ])

  const report = runPlugin(dir, {
    calls: [
      { tool: 'zip_verify', label: 'verify', args: { zipPath, sourceDir: src } },
      { tool: 'zip_list', label: 'list', args: { zipPath } },
    ],
  })

  const text = textOf(report, 'verify')
  // 没标志位也被正确解码的证据：能按原名与源目录逐文件对上，所以 PASS
  assert.match(text, /verdict: PASS/, `编码提示不该把正常包判成 FAIL，实际输出：\n${text}`)
  assert.doesNotMatch(text, /不在包里/, '解码正确就不该出现缺文件')
  assert.match(text, /## 编码/, '应该单独给出编码小节')
  assert.match(text, /标志位/, '应该提示「没打 UTF-8 标志位」')

  // zip_list 会回显条目名，用它确认解码结果本身没被歪曲
  const list = textOf(report, 'list')
  assert.ok(list.includes('中文名.txt'), `未打标志位的中文名仍应按 UTF-8 解出，实际输出：\n${list}`)
})

test('zip_verify GBK 条目名：编码提示里点名该条目', (t) => {
  const dir = makeWorkdir(t)
  let gbkSupported = true
  try {
    new TextDecoder('gbk')
  } catch {
    gbkSupported = false
  }
  // 「测试」的 GBK 字节，非法 UTF-8，因此只能按 GBK 解
  const zipPath = writeZip(path.join(dir, 'gbk.zip'), [
    { nameBytes: Buffer.from([0xb2, 0xe2, 0xca, 0xd4]), data: 'gbk name', utf8Flag: false },
  ])

  const text = textOf(runPlugin(dir, {
    calls: [{ tool: 'zip_verify', label: 'verify', args: { zipPath } }],
  }), 'verify')

  assert.match(text, /## 编码/, 'GBK 条目名必须出现在编码小节里')
  if (gbkSupported) {
    assert.ok(text.includes('测试'), `GBK 条目名应能解成「测试」，实际输出：\n${text}`)
    assert.match(text, /\[gbk\]/, '应该标注解码方式是 gbk')
  } else {
    assert.match(text, /\[latin1 \(fallback\)\]/, '小 ICU 构建下应退化为 latin1 并明确标注')
  }
})

// ------------------------------------------------------------ 噪音条目与目录条目

test('zip_verify 跳过 __MACOSX/.DS_Store/node_modules，目录条目不计文件数', (t) => {
  const dir = makeWorkdir(t)
  const src = writeSources(path.join(dir, 'src'), { 'a.txt': 'a' })
  const zipPath = writeZip(path.join(dir, 'noisy.zip'), [
    { name: 'a.txt', data: 'a' },
    { name: 'sub/', data: '' },
    { name: '.DS_Store', data: 'junk' },
    { name: '__MACOSX/._a.txt', data: 'junk' },
    { name: 'nested/node_modules/pkg/index.js', data: 'junk' },
  ])

  const text = textOf(runPlugin(dir, {
    calls: [{ tool: 'zip_verify', label: 'verify', args: { zipPath, sourceDir: src } }],
  }), 'verify')

  assert.match(text, /1 entries/, `噪音条目和目录条目都不该计入文件数，实际输出：\n${text}`)
  assert.match(text, /verdict: PASS/, '只有噪音条目被跳过时仍应 PASS')
})

// ------------------------------------------------------------ hash 配置

test('zip_verify 哈希算法可配置：args.hash 与 config.hash 都生效', (t) => {
  const dir = makeWorkdir(t)
  const src = writeSources(path.join(dir, 'src'), { 'app.js': 'shipped' })
  const zipPath = writeZip(path.join(dir, 'diff.zip'), [{ name: 'app.js', data: 'stale' }])

  const report = runPlugin(dir, {
    config: { hash: 'md5' },
    calls: [
      { tool: 'zip_verify', label: 'from-config', args: { zipPath, sourceDir: src } },
      { tool: 'zip_verify', label: 'from-args', args: { zipPath, sourceDir: src, hash: 'sha256' } },
    ],
  })

  const fromConfig = textOf(report, 'from-config')
  assert.match(fromConfig, /verdict: FAIL/, '内容不一致要 FAIL')
  assert.match(fromConfig, /md5/, `config.hash = md5 应生效，实际输出：\n${fromConfig}`)

  const fromArgs = textOf(report, 'from-args')
  assert.match(fromArgs, /verdict: FAIL/, '内容不一致要 FAIL')
  assert.match(fromArgs, /sha256/, 'args.hash 应覆盖 config.hash')
  assert.ok(!fromArgs.includes('md5'), 'args.hash = sha256 时不该再出现 md5')
})

// ------------------------------------------------------------ maxFindings（报告截断上限）

// 报告里「问题」条目行：缩进 + 标记 + 名字（- / ≠ / +）。
// 注意条目自己带 2 个空格缩进，渲染时又补了 2 个，所以这里是 4 个空格。
function countProblemItems (text) {
  return (text.match(/^ +(?:-|≠|\+) /gm) ?? []).length
}

test('zip_verify 声明 maxFindings 参数：integer、1..500、默认 40，描述里说明截断', (t) => {
  const report = runPlugin(makeWorkdir(t))
  const verify = report.tools.find((tool) => tool.name === 'zip_verify')
  const spec = verify.paramSpecs.maxFindings
  assert.ok(spec, 'zip_verify 必须声明 maxFindings 参数，否则用户改不了上限')
  assert.equal(spec.type, 'integer', 'maxFindings 应是 integer')
  assert.equal(spec.minimum, 1, 'maxFindings 下界应为 1')
  assert.equal(spec.maximum, 500, 'maxFindings 上界应为 500')
  assert.equal(spec.default, 40, 'maxFindings 默认值应保持改造前的 40')
  assert.equal(spec.required, false, 'maxFindings 不该是必填')
  assert.match(spec.description, /1-500/, '参数描述应写明取值范围')
  assert.match(spec.description, /truncated/, '参数描述应说明超出后报告会标注截断')
  assert.match(spec.description, /totalFindings/, '参数描述应说明会给出完整总数')
  assert.match(verify.description, /maxFindings/, '工具描述应提到 maxFindings，否则用户不知道有这个旋钮')
})

test('zip_verify 未触发截断：truncated: false，totalFindings 是完整数，条目全部列出', (t) => {
  const dir = makeWorkdir(t)
  const src = writeSources(path.join(dir, 'src'), { 'a.txt': 'src-a', 'b.txt': 'src-b' })
  const zipPath = writeZip(path.join(dir, 'two-defects.zip'), [
    { name: 'a.txt', data: 'zip-a' },
    { name: 'b.txt', data: 'zip-b' },
  ])

  const text = textOf(runPlugin(dir, {
    calls: [{ tool: 'zip_verify', label: 'verify', args: { zipPath, sourceDir: src } }],
  }), 'verify')

  assert.match(text, /verdict: FAIL/, '两处内容不一致要 FAIL')
  assert.match(text, /## 截断/, '报告应始终带截断小节，人和脚本都能读到')
  assert.match(text, /truncated: false/, `2 条远没到默认上限 40，不该标成截断：\n${text}`)
  assert.match(text, /totalFindings: 2\b/, 'totalFindings 应等于真实发现数 2')
  assert.match(text, /maxFindings: 40\b/, '默认上限应回显为 40')
  assert.equal(countProblemItems(text), 2, '两条差异都该列出来')
  assert.doesNotMatch(text, /未列出/, '没截断就不该出现「未列出」')
})

test('zip_verify 超过默认上限（60 条差异）：truncated: true，只列 40 条，totalFindings 仍是 60', (t) => {
  const dir = makeWorkdir(t)
  const count = 60
  const srcFiles = {}
  const zipFiles = []
  for (let i = 0; i < count; i++) {
    const name = `f${String(i).padStart(2, '0')}.txt`
    srcFiles[name] = `src-${i}`
    zipFiles.push({ name, data: `zip-${i}` })
  }
  const src = writeSources(path.join(dir, 'src'), srcFiles)
  const zipPath = writeZip(path.join(dir, 'many-defects.zip'), zipFiles)

  const text = textOf(runPlugin(dir, {
    calls: [{ tool: 'zip_verify', label: 'verify', args: { zipPath, sourceDir: src } }],
  }), 'verify')

  const listed = countProblemItems(text)
  assert.match(text, /verdict: FAIL/, '60 处内容不一致要 FAIL')
  assert.match(text, /truncated: true/, '60 条超过默认上限 40，必须标成截断')
  assert.match(text, /totalFindings: 60\b/, 'totalFindings 必须是被截断前的完整数 60')
  assert.match(text, /maxFindings: 40\b/, '应回显生效的上限 40')
  assert.equal(listed, 40, `截断后只该列前 40 条，实际列了 ${listed} 条`)
  assert.match(text, /另有 20 条未列出/, '应说明还有多少条没列出来')
})

test('zip_verify maxFindings 参数与 Config 都生效：可小到 1，参数优先于 Config', (t) => {
  const dir = makeWorkdir(t)
  const src = writeSources(path.join(dir, 'src'), {
    'a.txt': 'src-a', 'b.txt': 'src-b', 'c.txt': 'src-c',
  })
  const zipPath = writeZip(path.join(dir, 'three-defects.zip'), [
    { name: 'a.txt', data: 'zip-a' },
    { name: 'b.txt', data: 'zip-b' },
    { name: 'c.txt', data: 'zip-c' },
  ])

  const report = runPlugin(dir, {
    config: { maxFindings: 2 },
    calls: [
      { tool: 'zip_verify', label: 'from-config', args: { zipPath, sourceDir: src } },
      { tool: 'zip_verify', label: 'from-args', args: { zipPath, sourceDir: src, maxFindings: 1 } },
      { tool: 'zip_verify', label: 'arg-wins', args: { zipPath, sourceDir: src, maxFindings: 3 } },
    ],
  })

  const fromConfig = textOf(report, 'from-config')
  assert.match(fromConfig, /truncated: true/, '3 条差异配 Config.maxFindings=2 应截断')
  assert.match(fromConfig, /totalFindings: 3\b/, 'Config 路径也要给出完整总数')
  assert.match(fromConfig, /maxFindings: 2\b/, 'Config.maxFindings=2 应生效')
  assert.equal(countProblemItems(fromConfig), 2, `Config.maxFindings=2 只该列 2 条`)

  const fromArgs = textOf(report, 'from-args')
  assert.match(fromArgs, /truncated: true/, 'maxFindings=1 且 3 条差异应截断')
  assert.match(fromArgs, /totalFindings: 3\b/, 'maxFindings=1 时总数仍是 3')
  assert.match(fromArgs, /maxFindings: 1\b/, 'maxFindings=1 应生效')
  assert.equal(countProblemItems(fromArgs), 1, 'maxFindings=1 只该列 1 条')
  assert.match(fromArgs, /另有 2 条未列出/, '应说明还有 2 条没列出来')

  // args.maxFindings=3 覆盖 Config.maxFindings=2，此时正好不截断
  const argWins = textOf(report, 'arg-wins')
  assert.match(argWins, /maxFindings: 3\b/, 'args 应覆盖 Config')
  assert.match(argWins, /truncated: false/, '上限 3 正好装下 3 条差异，不该截断')
  assert.equal(countProblemItems(argWins), 3, '3 条差异都该列出来')
})

test('zip_verify maxFindings 非法值（0 / 负数 / 非数字 / 小数 / 超上限）返回可读 ERROR 且不抛', (t) => {
  const dir = makeWorkdir(t)
  const zipPath = writeZip(path.join(dir, 'ok.zip'), [{ name: 'a.txt', data: 'a' }])

  const report = runPlugin(dir, {
    calls: [
      { tool: 'zip_verify', label: 'zero', args: { zipPath, maxFindings: 0 } },
      { tool: 'zip_verify', label: 'negative', args: { zipPath, maxFindings: -5 } },
      { tool: 'zip_verify', label: 'not-a-number', args: { zipPath, maxFindings: 'abc' } },
      { tool: 'zip_verify', label: 'fraction', args: { zipPath, maxFindings: 1.5 } },
      { tool: 'zip_verify', label: 'too-large', args: { zipPath, maxFindings: 501 } },
      { tool: 'zip_verify', label: 'boolean', args: { zipPath, maxFindings: true } },
      { tool: 'zip_verify', label: 'object', args: { zipPath, maxFindings: { n: 3 } } },
    ],
  })

  for (const label of ['zero', 'negative', 'not-a-number', 'fraction', 'too-large', 'boolean', 'object']) {
    const text = errorTextOf(report, label)
    assert.match(text, /maxFindings/, `${label} 的错误信息应点名 maxFindings，实际：\n${text}`)
    assert.match(text, /1 到 500 之间的整数/, `${label} 的错误信息应说清取值范围，实际：\n${text}`)
  }
  assert.match(errorTextOf(report, 'zero'), /收到 0/, '应回显收到的值 0')
  assert.match(errorTextOf(report, 'not-a-number'), /收到 "abc"/, '应回显收到的非数字值')
  assert.match(errorTextOf(report, 'too-large'), /收到 501/, '应回显收到的超上限值')

  // 合法的字符串数字仍按数字处理（宿主传来的参数未必总是 number）
  const numericString = runPlugin(makeWorkdir(t), {
    calls: [
      { tool: 'zip_verify', label: 'numeric-string', args: { zipPath, maxFindings: '2' } },
    ],
  })
  const okText = textOf(numericString, 'numeric-string')
  assert.match(okText, /maxFindings: 2\b/, '数字字符串 "2" 应被接受')
  assert.match(okText, /truncated: false/, '干净包没有发现，不该截断')
  assert.match(okText, /totalFindings: 0\b/, '干净包 totalFindings 应为 0')
})

// ------------------------------------------------------------ 错误输入（不许抛未捕获异常）

test('zip_verify 错误输入：缺参数 / 文件不存在 / 不是 zip，都返回 ERROR 文本且不抛', (t) => {
  const dir = makeWorkdir(t)
  const notZip = path.join(dir, 'not-a-zip.bin')
  fs.writeFileSync(notZip, Buffer.from('this is definitely not a zip archive'))
  const missing = path.join(dir, 'nope.zip')

  const report = runPlugin(dir, {
    calls: [
      { tool: 'zip_verify', label: 'no-args', args: {} },
      { tool: 'zip_verify', label: 'no-path', args: { sourceDir: dir } },
      { tool: 'zip_verify', label: 'missing-file', args: { zipPath: missing } },
      { tool: 'zip_verify', label: 'not-zip', args: { zipPath: notZip } },
      { tool: 'zip_verify', label: 'non-string', args: { zipPath: 42 } },
      { tool: 'zip_verify', label: 'null-path', args: { zipPath: null } },
    ],
  })

  assert.match(errorTextOf(report, 'no-args'), /zipPath is required/i)
  assert.match(errorTextOf(report, 'no-path'), /zipPath is required/i)
  assert.match(errorTextOf(report, 'missing-file'), /不存在/)
  const notZipText = errorTextOf(report, 'not-zip')
  assert.match(notZipText, /ZIP/i, `非 zip 文件应明确报出，实际输出：\n${notZipText}`)
  // 非字符串 / null 也要落成 ERROR 文本，不能抛
  assert.match(errorTextOf(report, 'non-string'), /ERROR:/)
  assert.match(errorTextOf(report, 'null-path'), /zipPath is required/i)
})

test('zip_list 列条目带大小与压缩方式；错误输入返回 ERROR 且不抛', (t) => {
  const dir = makeWorkdir(t)
  const zipPath = writeZip(path.join(dir, 'list.zip'), [
    { name: 'index.html', data: '<h1>hi</h1>' },
    { name: 'stored.txt', data: 'plain', method: 0 },
  ])
  const notZip = path.join(dir, 'bad.bin')
  fs.writeFileSync(notZip, Buffer.from('not a zip'))

  const report = runPlugin(dir, {
    calls: [
      { tool: 'zip_list', label: 'list', args: { zipPath } },
      { tool: 'zip_list', label: 'no-args', args: {} },
      { tool: 'zip_list', label: 'missing-file', args: { zipPath: path.join(dir, 'nope.zip') } },
      { tool: 'zip_list', label: 'not-zip', args: { zipPath: notZip } },
    ],
  })

  const text = textOf(report, 'list')
  assert.match(text, /2 entries/, `应该列出 2 个条目，实际输出：\n${text}`)
  assert.ok(text.includes('index.html'))
  assert.ok(text.includes('stored.txt'))
  assert.match(text, /deflate/, 'deflate 条目要标出压缩方式')
  assert.match(text, /stored/, 'stored 条目要标出压缩方式')
  assert.doesNotMatch(text, /verdict/, 'zip_list 不做校验，不该出现 verdict')

  assert.match(errorTextOf(report, 'no-args'), /zipPath is required/i)
  assert.match(errorTextOf(report, 'missing-file'), /ERROR:/)
  assert.match(errorTextOf(report, 'not-zip'), /ZIP/i)
})
