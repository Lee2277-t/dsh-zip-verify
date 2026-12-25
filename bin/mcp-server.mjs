#!/usr/bin/env node
// Universal zero-dependency stdio MCP server for zip-verify (dsh-zip-verify).
// Works across Antigravity, Claude Code, Codex, Cursor, OpenCode, Windsurf, Cline, DSH, etc.

import fs from 'node:fs'
import os from 'node:os'
import { listZip, readMaxFindings, verifyZip } from '../lib/verify.js'

const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05']
const SERVER_INFO = { name: 'zip-verify', version: '1.1.0' }
const MAX_FRAME_BYTES = 8 * 1024 * 1024

const expandHome = (p) => String(p).replace(/^~/, process.env.USERPROFILE ?? os.homedir())

const TOOL_LIST = [
  {
    name: 'zip_verify',
    description: 'Verify a delivery zip archive directly from its central directory: inflate every entry in memory, verify CRC32, check entry-name encoding risks (unflagged UTF-8 / GBK), and optionally compare hashes against a source directory.',
    inputSchema: {
      type: 'object',
      properties: {
        zipPath: { type: 'string', description: 'Path to the .zip archive.' },
        sourceDir: { type: 'string', description: 'Optional source directory to compare file hashes against.' },
        hash: { type: 'string', description: 'Hash algorithm: sha256 (default) or md5.' },
        maxFindings: { type: 'integer', description: 'Maximum problem lines to print (1-500, default 40).' },
      },
      required: ['zipPath'],
    },
  },
  {
    name: 'zip_list',
    description: 'List entries in a zip archive with uncompressed sizes and compression methods without verifying.',
    inputSchema: {
      type: 'object',
      properties: {
        zipPath: { type: 'string', description: 'Path to the .zip archive.' },
      },
      required: ['zipPath'],
    },
  },
]

async function handle(msg) {
  if (!msg || typeof msg !== 'object') return null
  const { id, method, params } = msg
  if (method === 'notifications/initialized' || method === 'notifications/cancelled') return null
  if (method === 'initialize') {
    const pv = PROTOCOL_VERSIONS.includes(params?.protocolVersion) ? params.protocolVersion : PROTOCOL_VERSIONS[0]
    return { jsonrpc: '2.0', id, result: { protocolVersion: pv, capabilities: { tools: {} }, serverInfo: SERVER_INFO } }
  }
  if (method === 'ping') return { jsonrpc: '2.0', id, result: {} }
  if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: TOOL_LIST } }
  if (method === 'tools/call') {
    const name = params?.name
    const args = params?.arguments ?? {}
    if (name === 'zip_verify') {
      if (!args.zipPath) return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'ERROR: zipPath is required.' }], isError: true } }
      const fromArgs = readMaxFindings(args.maxFindings)
      if (fromArgs.error) return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: `ERROR: ${fromArgs.error}` }], isError: true } }
      const zipPath = expandHome(args.zipPath)
      if (!fs.existsSync(zipPath)) return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: `ERROR: 文件不存在: ${zipPath}` }], isError: true } }
      const res = verifyZip({
        zipPath,
        sourceDir: args.sourceDir ? expandHome(args.sourceDir) : null,
        hash: args.hash ?? 'sha256',
        maxFindings: fromArgs.value,
      })
      return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: res.text }], isError: false } }
    }
    if (name === 'zip_list') {
      if (!args.zipPath) return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'ERROR: zipPath is required.' }], isError: true } }
      const text = listZip(expandHome(args.zipPath))
      return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }], isError: false } }
    }
    return { jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown tool: ${String(name ?? '')}` } }
  }
  if (id === undefined) return null
  return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${String(method ?? '')}` } }
}

function writeFrame(obj, mode) {
  const payload = Buffer.from(JSON.stringify(obj), 'utf8')
  if (mode === 'content-length') {
    process.stdout.write(`Content-Length: ${payload.length}\r\n\r\n`)
    process.stdout.write(payload)
  } else {
    process.stdout.write(payload)
    process.stdout.write('\n')
  }
}

let buf = Buffer.alloc(0)
let mode = null
let queue = Promise.resolve()
const enqueue = (raw, m) => {
  queue = queue.then(async () => {
    let msg
    try { msg = JSON.parse(raw) } catch { writeFrame({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, m); return }
    const resp = await handle(msg)
    if (resp) writeFrame(resp, m)
  }).catch(() => {})
}
function drain() {
  while (buf.length > 0) {
    if (buf.length > MAX_FRAME_BYTES) { buf = Buffer.alloc(0); return }
    if (/^Content-Length:/i.test(buf.subarray(0, Math.min(32, buf.length)).toString('ascii'))) {
      const sep = buf.indexOf('\r\n\r\n')
      const lf = sep < 0 ? buf.indexOf('\n\n') : -1
      const end = sep >= 0 ? sep : lf
      const dl = sep >= 0 ? 4 : 2
      if (end < 0) return
      const m = /Content-Length:\s*(\d+)/i.exec(buf.subarray(0, end).toString('ascii'))
      if (!m) { buf = buf.subarray(end + dl); continue }
      const len = Number(m[1])
      if (buf.length < end + dl + len) return
      const body = buf.subarray(end + dl, end + dl + len).toString('utf8')
      buf = buf.subarray(end + dl + len)
      mode = 'content-length'
      enqueue(body, mode)
      continue
    }
    const nl = buf.indexOf('\n')
    if (nl < 0) return
    const line = buf.subarray(0, nl).toString('utf8').trim()
    buf = buf.subarray(nl + 1)
    if (!line) continue
    mode = mode ?? 'ndjson'
    enqueue(line, mode)
  }
}
process.stdin.on('data', (c) => { buf = Buffer.concat([buf, c]); drain() })
process.stdin.on('end', () => { const rest = buf.toString('utf8').trim(); if (rest && !/^Content-Length:/i.test(rest)) enqueue(rest, mode ?? 'ndjson') })
