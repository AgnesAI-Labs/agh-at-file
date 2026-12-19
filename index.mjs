// Agnes 社区插件：工作区 @ 路径引用。
//
// 上游 0.7.0 版本是 Web 输入框里的 @ 路径选择器，宿主侧职责有三块：
//   1. 维护一份有上限的工作区路径索引（跳过版本控制、IDE 元数据、依赖与
//      构建输出目录，以及用户配置的文件名过滤器）；
//   2. 按文件名、前缀与有序路径片段给候选排序（空查询时浅层优先、目录优先）；
//   3. 在代理前置步骤里把消息中的 @path 校验为工作区内存在的路径，并只注入
//      `<workspace-reference path="…" kind="file|directory" />`，从不读取文件内容。
//
// AGH 社区插件没有宿主输入框与浏览器 bundle 面（agh-capabilities.json 只暴露
// tools/skills/... 等插件面），因此这里把同一套宿主行为表达成两个只读工具：
//   - at_file_search          ：检索工作区条目（路径 + 类型，不读内容）；
//   - at_file_scan_mentions   ：把 @path 校验为引用标记（只含路径与类型）。
// 索引有硬上限并在命中上限时如实报告截断；绝对路径与逃逸工作区的路径一律忽略。

import { readFileSync } from 'node:fs'
import { opendir, realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const Kind = Symbol.for('TypeBox.Kind')
const TypeBoxOptional = Symbol.for('TypeBox.Optional')
const baseDir = path.dirname(fileURLToPath(import.meta.url))

const DEFAULT_MAX_INDEXED_FILES = 5000
const DEFAULT_MAX_RESULTS = 20
const SCAN_LIMIT = 400
const MENTION_PATTERN = /@([^\s@]+)/g

/** 默认跳过的目录名：版本控制、IDE 元数据、依赖树、缓存与构建输出。 */
const DEFAULT_IGNORE_DIRS = Object.freeze([
  '.git', '.hg', '.svn', '.idea', '.vs', '.vscode', '.fleet', '.settings',
  'node_modules', 'bower_components', 'jspm_packages', '.pnpm-store',
  '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache', '.tox',
  '.venv', 'venv', 'dist', 'build', 'out', 'target', 'bin', 'obj',
  '.next', '.nuxt', '.svelte-kit', '.turbo', '.parcel-cache', '.cache',
  'coverage', '.gradle', '.m2', 'Pods', 'DerivedData', '.dart_tool',
  '.terraform', '.serverless', 'vendor',
])

/** 默认跳过的文件基名（不区分大小写）。 */
const DEFAULT_IGNORE_FILES = Object.freeze(['.DS_Store', 'Thumbs.db', 'desktop.ini'])

function ok(text) {
  return { content: [{ type: 'text', text }] }
}

function failed(code, message, hint) {
  return {
    content: [{ type: 'text', text: `调用失败（${code}）：${message}\n下一步：${hint}` }],
    isError: true,
  }
}

/** 文件名格式化：仅在输出中带上人类可读大小，绝不返回内容。 */
function formatSize(bytes) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

/** 一条被索引的条目：工作区相对路径、类型与字节数。 */
function toEntry(relative, kind, bytes) {
  return { relative, kind, bytes }
}

/**
 * 有上限的工作区路径索引遍历。
 * 逐层 opendir 流式读取（内存只与当前层有关），跟随文件与目录符号链接但不重入
 * 已访问的真实目录（避免回环），按基名跳过忽略目录，命中 `maxIndexedFiles`
 * 立即停止并标记 `truncated`。
 */
async function walkWorkspace({ workspace, maxIndexedFiles, ignoreDirs, ignoreFiles, signal }) {
  const ignoreDirSet = new Set(ignoreDirs)
  const entries = []
  let truncated = false
  const visited = new Set()
  const stack = [{ dir: workspace, rel: '' }]

  while (stack.length > 0) {
    if (signal?.aborted) throw new Error('aborted')
    const current = stack.pop()
    let realDir
    try {
      realDir = await realpath(current.dir)
    } catch {
      continue
    }
    if (visited.has(realDir)) continue
    visited.add(realDir)
    let handle
    try {
      handle = await opendir(current.dir)
    } catch {
      continue
    }
    for await (const dirent of handle) {
      if (entries.length >= maxIndexedFiles) {
        truncated = true
        break
      }
      const rel = current.rel === '' ? dirent.name : `${current.rel}/${dirent.name}`
      const absolute = path.join(current.dir, dirent.name)
      const isDirectory = dirent.isDirectory()
      if (isDirectory) {
        if (ignoreDirSet.has(dirent.name)) continue
        entries.push(toEntry(rel, 'directory', 0))
        if (!dirent.isSymbolicLink()) stack.push({ dir: absolute, rel })
        continue
      }
      if (dirent.isFile() && isIgnoredFile(dirent.name, ignoreFiles)) continue
      let bytes = 0
      if (dirent.isFile()) {
        const info = await stat(absolute).catch(() => undefined)
        if (info !== undefined) bytes = info.size
      }
      entries.push(toEntry(rel, 'file', bytes))
      if (dirent.isSymbolicLink()) {
        const info = await stat(absolute).catch(() => undefined)
        if (info?.isDirectory()) stack.push({ dir: absolute, rel })
      }
    }
    if (truncated) break
  }
  return { entries, truncated }
}

/** 文件名过滤器：字符串按不区分大小写的完整基名精确匹配。 */
function isIgnoredFile(name, ignoreFiles) {
  if (DEFAULT_IGNORE_FILES.includes(name)) return true
  for (const rule of ignoreFiles) {
    if (typeof rule !== 'string' || rule === '') continue
    if (rule.toLowerCase() === name.toLowerCase()) return true
  }
  return false
}

/** 检索评分：精确基名 < 基名前缀 < 基名子串 < 有序路径片段 < 其余。 */
function scoreEntry(entry, query) {
  const lower = entry.relative.toLowerCase()
  const base = lower.slice(lower.lastIndexOf('/') + 1)
  const q = query.toLowerCase()
  let score
  if (base === q) score = 0
  else if (base.startsWith(q)) score = 1
  else if (base.includes(q)) score = 2
  else {
    const segments = q.split('/').filter((part) => part !== '')
    let index = 0
    let ordered = true
    for (const segment of segments) {
      const found = lower.indexOf(segment, index)
      if (found < 0) {
        ordered = false
        break
      }
      index = found + segment.length
    }
    score = ordered ? 3 : 4
  }
  const depth = lower.split('/').length
  const kindRank = entry.kind === 'directory' ? 0 : 1
  return { score, depth, kindRank, relative: entry.relative }
}

function compareRanked(a, b) {
  if (a.score !== b.score) return a.score - b.score
  if (a.depth !== b.depth) return a.depth - b.depth
  if (a.kindRank !== b.kindRank) return a.kindRank - b.kindRank
  return a.relative < b.relative ? -1 : a.relative > b.relative ? 1 : 0
}

/** 把输入工作区解析为绝对路径；缺省取进程工作目录。 */
function resolveWorkspace(input) {
  if (typeof input === 'string' && input.trim() !== '') return path.resolve(input.trim())
  return process.cwd()
}

function stringList(value, fallback) {
  if (!Array.isArray(value)) return fallback
  const out = value.filter((item) => typeof item === 'string' && item !== '')
  return out.length === 0 ? fallback : out
}

const searchParameters = {
  [Kind]: 'Object',
  type: 'object',
  additionalProperties: false,
  properties: {
    query: {
      [Kind]: 'String',
      [TypeBoxOptional]: 'Optional',
      type: 'string',
      description: '检索词：纯文件名片段，或用 / 分隔的有序路径片段（如 src/view）。留空则按浅层优先、目录优先浏览。',
      maxLength: 500,
    },
    workspace: {
      [Kind]: 'String',
      [TypeBoxOptional]: 'Optional',
      type: 'string',
      description: '工作区绝对路径，缺省为当前进程工作目录。',
      maxLength: 4096,
    },
    maxResults: {
      [Kind]: 'Number',
      [TypeBoxOptional]: 'Optional',
      type: 'integer',
      minimum: 1,
      maximum: 200,
      description: '返回条数上限，缺省 20。',
    },
    maxIndexedFiles: {
      [Kind]: 'Number',
      [TypeBoxOptional]: 'Optional',
      type: 'integer',
      minimum: 1,
      maximum: 100000,
      description: '索引条目硬上限，缺省 5000；命中上限会如实报告截断。',
    },
    ignoreDirs: {
      [Kind]: 'Array',
      [TypeBoxOptional]: 'Optional',
      type: 'array',
      items: { [Kind]: 'String', type: 'string' },
      description: '替换内置的跳过目录名列表；传空数组表示索引所有目录。',
    },
    ignoreFiles: {
      [Kind]: 'Array',
      [TypeBoxOptional]: 'Optional',
      type: 'array',
      items: { [Kind]: 'String', type: 'string' },
      description: '额外的文件名过滤器（不区分大小写的完整基名精确匹配）。',
    },
    includeDirectories: {
      [Kind]: 'Boolean',
      [TypeBoxOptional]: 'Optional',
      type: 'boolean',
      description: '是否包含目录条目，缺省 true。',
    },
  },
}

const scanParameters = {
  [Kind]: 'Object',
  type: 'object',
  additionalProperties: false,
  properties: {
    text: {
      [Kind]: 'String',
      [TypeBoxOptional]: 'Optional',
      type: 'string',
      description: '待扫描的草稿或消息文本，识别 @[^\\s@]+ 形式的 @ 路径标记。',
      maxLength: 20000,
    },
    workspace: {
      [Kind]: 'String',
      [TypeBoxOptional]: 'Optional',
      type: 'string',
      description: '工作区绝对路径，缺省为当前进程工作目录。',
      maxLength: 4096,
    },
  },
}

/** 扫描文本里的 @path token，去重并去掉目录 chip 的尾斜杠。 */
function scanMentions(text) {
  const seen = new Set()
  const out = []
  for (const match of text.matchAll(MENTION_PATTERN)) {
    const raw = match[1]
    const relative = raw.endsWith('/') ? raw.slice(0, -1) : raw
    if (relative === '' || seen.has(relative)) continue
    seen.add(relative)
    out.push(relative)
  }
  return out
}

function escapeAttribute(value) {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
}

/** 把 token 解析为工作区内存在的路径；绝对路径与逃逸路径返回 undefined。 */
async function resolveMention(token, workspace) {
  if (path.isAbsolute(token)) return undefined
  const absolute = path.resolve(workspace, token)
  const relative = path.relative(workspace, absolute)
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    return undefined
  }
  const info = await stat(absolute).catch(() => undefined)
  if (info === undefined) return undefined
  return {
    relative: relative.split(path.sep).join('/') || '.',
    kind: info.isDirectory() ? 'directory' : 'file',
  }
}

const tools = [
  {
    name: 'at_file_search',
    description:
      '检索工作区路径（文件名、前缀、有序路径片段），返回工作区相对路径与类型，按浅层优先、目录优先排序。索引有硬上限并跳过版本控制、依赖、缓存与构建目录；只返回路径，绝不读取文件内容或目录子项。',
    parameters: searchParameters,
    meta: {
      isReadOnly: true,
      isDestructive: false,
      isConcurrencySafe: true,
      isOpenWorld: false,
    },
    async execute(args = {}) {
      const workspace = resolveWorkspace(args.workspace)
      const info = await stat(workspace).catch(() => undefined)
      if (info === undefined || !info.isDirectory()) {
        return failed('AT_FILE_WORKSPACE', `工作区不是可读目录：${workspace}`, '传入存在的目录绝对路径后重试。')
      }
      const query = typeof args.query === 'string' ? args.query.trim() : ''
      const maxResults = Number.isInteger(args.maxResults) && args.maxResults > 0 ? args.maxResults : DEFAULT_MAX_RESULTS
      const maxIndexedFiles =
        Number.isInteger(args.maxIndexedFiles) && args.maxIndexedFiles > 0
          ? args.maxIndexedFiles
          : DEFAULT_MAX_INDEXED_FILES
      const ignoreDirs = Array.isArray(args.ignoreDirs)
        ? args.ignoreDirs.filter((name) => typeof name === 'string' && name !== '')
        : [...DEFAULT_IGNORE_DIRS]
      const ignoreFiles = stringList(args.ignoreFiles, [])
      const includeDirectories = args.includeDirectories !== false

      let walked
      try {
        walked = await walkWorkspace({ workspace, maxIndexedFiles, ignoreDirs, ignoreFiles })
      } catch (error) {
        return failed('AT_FILE_INDEX', error instanceof Error ? error.message : String(error), '确认工作区路径可读后重试。')
      }
      const pool = includeDirectories ? walked.entries : walked.entries.filter((entry) => entry.kind === 'file')
      const ranked = pool
        .map((entry) => ({ entry, rank: scoreEntry(entry, query) }))
        .filter((item) => item.rank.score < 4 || query === '')
        .sort((a, b) => compareRanked(a.rank, b.rank))
      const shown = ranked.slice(0, maxResults)

      const lines = [
        `工作区：${workspace}`,
        `索引条目：${walked.entries.length}${walked.truncated ? `（已达上限 ${maxIndexedFiles}，结果可能不完整）` : ''}`,
        `检索：${query === '' ? '(空查询，浅层优先)' : query}`,
        `命中：${ranked.length} 条，显示前 ${shown.length} 条`,
      ]
      if (shown.length === 0) {
        lines.push('没有匹配的工作区路径。可放宽检索词，或调整 ignoreDirs / ignoreFiles。')
      } else {
        for (const item of shown) {
          const entry = item.entry
          const suffix = entry.kind === 'directory' ? '目录' : `文件, ${formatSize(entry.bytes)}`
          lines.push(`- ${entry.relative}  (${suffix})`)
        }
      }
      lines.push('提示：这里只返回路径与类型；需要内容时请用会话内的 read / read_image 等工具自行读取。')
      return ok(lines.join('\n'))
    },
  },
  {
    name: 'at_file_scan_mentions',
    description:
      '把草稿或消息文本里的 @path 标记校验为工作区内存在的路径，产出只含路径与类型的 <workspace-reference path="…" kind="file|directory" /> 引用标记。绝对路径、逃逸工作区与不存在的路径按普通文本忽略；绝不读取被引用文件或目录的内容。',
    parameters: scanParameters,
    meta: {
      isReadOnly: true,
      isDestructive: false,
      isConcurrencySafe: true,
      isOpenWorld: false,
    },
    async execute(args = {}) {
      const workspace = resolveWorkspace(args.workspace)
      const info = await stat(workspace).catch(() => undefined)
      if (info === undefined || !info.isDirectory()) {
        return failed('AT_FILE_WORKSPACE', `工作区不是可读目录：${workspace}`, '传入存在的目录绝对路径后重试。')
      }
      const text = typeof args.text === 'string' ? args.text : ''
      const tokens = scanMentions(text).slice(0, SCAN_LIMIT)
      if (tokens.length === 0) {
        return ok(`工作区：${workspace}\n未识别到 @[^\\s@]+ 形式的路径标记。`)
      }
      const markers = []
      const ignored = []
      for (const token of tokens) {
        const mention = await resolveMention(token, workspace)
        if (mention === undefined) {
          ignored.push(token)
          continue
        }
        markers.push(`<workspace-reference path="${escapeAttribute(mention.relative)}" kind="${mention.kind}" />`)
      }
      const lines = [
        `工作区：${workspace}`,
        `识别：${tokens.length} 个标记，有效 ${markers.length} 个，忽略 ${ignored.length} 个`,
      ]
      if (markers.length > 0) {
        lines.push('引用标记（仅路径与类型）：', ...markers)
      }
      if (ignored.length > 0) {
        lines.push(`忽略（不工作区内或不存在，按普通文本处理）：${ignored.join(', ')}`)
      }
      lines.push('提示：这些标记不包含文件内容；需要内容时请用会话内的 read / read_image 等工具自行读取。')
      return ok(lines.join('\n'))
    },
  },
]

export const main = {
  name: 'agh-at-file',
  apply(ctx) {
    for (const tool of tools) ctx.tools.register(tool)
    const body = readFileSync(path.join(baseDir, 'skills/at-file-references/SKILL.md'), 'utf8')
    ctx.skills.register({
      name: 'at-file-references',
      description: '工作区 @ 路径引用的识别、校验与检索约定：只传路径与类型，不读取文件内容。',
      body,
    })
  },
}

export default main
