import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, test } from 'node:test'
import { crc32 } from '../lib/verify.js'

const repoRoot = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
const mcpScript = path.join(repoRoot, 'bin', 'mcp-server.mjs')

const created = []
function makeFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zip-verify-mcp-'))
  created.push(dir)
  const srcDir = path.join(dir, 'src')
  fs.mkdirSync(srcDir, { recursive: true })
  const data = Buffer.from('hello zip verify 世界\n', 'utf8')
  const name = '说明.txt'
  fs.writeFileSync(path.join(srcDir, name), data)

  const nameBuf = Buffer.from(name, 'utf8')
  const crc = crc32(data)
  const lfh = Buffer.alloc(30 + nameBuf.length)
  lfh.writeUInt32LE(0x04034b50, 0)
  lfh.writeUInt16LE(20, 4)
  lfh.writeUInt16LE(0x0800, 6)
  lfh.writeUInt16LE(0, 8)
  lfh.writeUInt32LE(crc, 14)
  lfh.writeUInt32LE(data.length, 18)
  lfh.writeUInt32LE(data.length, 22)
  lfh.writeUInt16LE(nameBuf.length, 26)
  nameBuf.copy(lfh, 30)

  const cd = Buffer.alloc(46 + nameBuf.length)
  cd.writeUInt32LE(0x02014b50, 0)
  cd.writeUInt16LE(20, 4)
  cd.writeUInt16LE(20, 6)
  cd.writeUInt16LE(0x0800, 8)
  cd.writeUInt16LE(0, 10)
  cd.writeUInt32LE(crc, 16)
  cd.writeUInt32LE(data.length, 20)
  cd.writeUInt32LE(data.length, 24)
  cd.writeUInt16LE(nameBuf.length, 28)
  cd.writeUInt32LE(0, 42)
  nameBuf.copy(cd, 46)

  const cdOffset = lfh.length + data.length
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(1, 8)
  eocd.writeUInt16LE(1, 10)
  eocd.writeUInt32LE(cd.length, 12)
  eocd.writeUInt32LE(cdOffset, 16)

  const zipPath = path.join(dir, 'delivery.zip')
  fs.writeFileSync(zipPath, Buffer.concat([lfh, data, cd, eocd]))
  return { srcDir, zipPath }
}
process.on('exit', () => {
  for (const dir of created) fs.rmSync(dir, { recursive: true, force: true })
})

function sendNdjson(messages) {
  const input = messages.map((m) => JSON.stringify(m)).join('\n') + '\n'
  const res = spawnSync(process.execPath, [mcpScript], { input, encoding: 'utf8' })
  assert.equal(res.status, 0, res.stderr)
  return res.stdout.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
}

function frame(obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8')
  return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'ascii'), body])
}

function parseFramed(buf) {
  const out = []
  let off = 0
  while (off < buf.length) {
    const sep = buf.indexOf('\r\n\r\n', off)
    if (sep < 0) break
    const header = buf.subarray(off, sep).toString('ascii')
    const len = Number(/Content-Length:\s*(\d+)/i.exec(header)[1])
    out.push(JSON.parse(buf.subarray(sep + 4, sep + 4 + len).toString('utf8')))
    off = sep + 4 + len
  }
  return out
}

describe('universal stdio MCP server (bin/mcp-server.mjs)', () => {
  test('NDJSON: initialize, tools/list, zip_list, zip_verify PASS, unknown tool', () => {
    const { srcDir, zipPath } = makeFixture()
    const replies = sendNdjson([
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'zip_list', arguments: { zipPath } } },
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'zip_verify', arguments: { zipPath, sourceDir: srcDir } } },
      { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'nope', arguments: {} } },
    ])
    assert.equal(replies.length, 5)
    assert.equal(replies[0].result.serverInfo.name, 'zip-verify')
    assert.deepEqual(replies[1].result.tools.map((t) => t.name).sort(), ['zip_list', 'zip_verify'])
    assert.match(replies[2].result.content[0].text, /说明\.txt/)
    assert.match(replies[3].result.content[0].text, /verdict: PASS/)
    assert.match(replies[3].result.content[0].text, /truncated: false/)
    assert.equal(replies[4].error.code, -32602)
  })

  test('Content-Length framing works identically', () => {
    const input = Buffer.concat([
      frame({ jsonrpc: '2.0', id: 10, method: 'initialize', params: { protocolVersion: '2024-11-05' } }),
      frame({ jsonrpc: '2.0', id: 11, method: 'ping' }),
    ])
    const res = spawnSync(process.execPath, [mcpScript], { input })
    assert.equal(res.status, 0)
    const replies = parseFramed(res.stdout)
    assert.equal(replies.length, 2)
    assert.equal(replies[0].id, 10)
    assert.equal(replies[0].result.protocolVersion, '2024-11-05')
    assert.equal(replies[1].id, 11)
  })

  test('pure ASCII entries without UTF-8 flag emit zero encoding warnings', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zip-verify-ascii-'))
    created.push(dir)
    const data = Buffer.from('ok\n', 'utf8')
    const nameBuf = Buffer.from('hello.txt', 'ascii')
    const crc = crc32(data)
    const lfh = Buffer.alloc(30 + nameBuf.length)
    lfh.writeUInt32LE(0x04034b50, 0); lfh.writeUInt16LE(20, 4); lfh.writeUInt16LE(0, 6); lfh.writeUInt16LE(0, 8)
    lfh.writeUInt32LE(crc, 14); lfh.writeUInt32LE(data.length, 18); lfh.writeUInt32LE(data.length, 22); lfh.writeUInt16LE(nameBuf.length, 26)
    nameBuf.copy(lfh, 30)
    const cd = Buffer.alloc(46 + nameBuf.length)
    cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(20, 4); cd.writeUInt16LE(20, 6); cd.writeUInt16LE(0, 8); cd.writeUInt16LE(0, 10)
    cd.writeUInt32LE(crc, 16); cd.writeUInt32LE(data.length, 20); cd.writeUInt32LE(data.length, 24); cd.writeUInt16LE(nameBuf.length, 28); cd.writeUInt32LE(0, 42)
    nameBuf.copy(cd, 46)
    const eocd = Buffer.alloc(22)
    eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(1, 8); eocd.writeUInt16LE(1, 10); eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(lfh.length + data.length, 16)
    const zp = path.join(dir, 'ascii.zip')
    fs.writeFileSync(zp, Buffer.concat([lfh, data, cd, eocd]))
    const replies = sendNdjson([{ jsonrpc: '2.0', id: 20, method: 'tools/call', params: { name: 'zip_verify', arguments: { zipPath: zp } } }])
    assert.match(replies[0].result.content[0].text, /verdict: PASS/)
    assert.doesNotMatch(replies[0].result.content[0].text, /## 编码/)
  })
})
