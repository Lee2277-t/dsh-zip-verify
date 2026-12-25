// zip-verify (dsh-zip-verify) — DSH plugin entrypoint.
// Core verification logic lives in ./lib/verify.js so both DSH and stdio MCP share it.

import fs from 'node:fs'
import Schema from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { listZip, readMaxFindings, verifyZip } from './lib/verify.js'

export const name = 'zip-verify'
export const inject = ['tools']

export const Config = Schema.object({
  maxFindings: Schema.number().default(40).min(1).max(500)
    .description('问题和差异最多列出的条数（1-500，默认 40）。超出后报告只保留前 N 条，并标注截断总数。'),
  hash: Schema.string().default('sha256').description('对账用的哈希算法：sha256 或 md5。'),
})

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
        return verifyZip({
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
