import { atom, read, update } from 'claude-code'
import type { EngineInterface, FsEntry, Register } from 'claude-code'

import type { PastedImage } from '../types'
import { blockCells, drawsPictures, fitRow, imageNumbers, pngSize } from './layout'
import { decodeThumb } from './png'
import type { Thumb } from './png'

// Pasting an image raises no prompt.edit (the tag only shows up on the next keystroke),
// so the draft is polled instead.
const POLL_MS = 200
const MAX_RETRY_MS = 5000
// 预览栏从左到右显示。最多保留 32 张，缩略图的 RGB 数据合计不超过 864 KiB。
const MAX_PREVIEWS = 32

const images = atom({ plugin: 'image-view', key: 'images' } as const, { items: [] as PastedImage[], total: 0 })

let tmpRoot: string | undefined
let found: { sessionId: string; dir: string } | undefined
// 草稿未变时，最早一次重试到期前跳过文件查询和预览栏更新。
let shownKey: string | undefined
let nextRetryAt = Infinity
// The list last written, so a poll that finds the same tiles doesn't redraw the band.
let written: string | undefined
let isChecking = false
// 重试状态跟随每张图片的缓存，移除标签或切换会话时一并丢弃。
type Pending = { stage: 'missing' | 'convert' | 'png'; failedFile?: string }
type Retry = Pending & { at: number; delay: number }
type CachedPreview = { image: PastedImage; thumb?: Thumb; retry?: Retry }
let sessionCache = new Map<number, CachedPreview>()
let pictures: boolean | undefined

// Claude Code doesn't tell mods whether its Image draws a picture, so go by the environment
// it decides from.
async function canDrawPictures($: EngineInterface): Promise<boolean> {
  if (pictures === undefined) {
    pictures = drawsPictures({
      TERM: await $.env.get('TERM'),
      TERM_PROGRAM: await $.env.get('TERM_PROGRAM'),
      TMUX: await $.env.get('TMUX'),
      STY: await $.env.get('STY'),
      KITTY_WINDOW_ID: await $.env.get('KITTY_WINDOW_ID'),
      GHOSTTY_RESOURCES_DIR: await $.env.get('GHOSTTY_RESOURCES_DIR'),
      CLAUDE_CODE_FORCE_TERMINAL_IMAGES: await $.env.get('CLAUDE_CODE_FORCE_TERMINAL_IMAGES'),
      CLAUDE_CODE_SESSION_KIND: await $.env.get('CLAUDE_CODE_SESSION_KIND'),
      CLAUDE_IMAGE_VIEW_RENDERER: await $.env.get('CLAUDE_IMAGE_VIEW_RENDERER'),
    })
  }
  return pictures
}

// Claude Code keeps its temp files in <base>/claude-<uid>, or <base>\claude on Windows. The base
// is CLAUDE_CODE_TMPDIR when set, else /tmp (%TEMP% on Windows): the variable names the folder
// Claude Code nests its own in, not that folder itself.
async function tempRoot($: EngineInterface): Promise<string | undefined> {
  const fromEnv = await $.env.get('CLAUDE_CODE_TMPDIR')
  if ((await $.env.get('OS')) === 'Windows_NT') {
    const base = fromEnv ?? (await $.env.get('TEMP'))
    return base === undefined ? undefined : `${base.replace(/[\\/]+$/, '')}/claude`
  }
  const uid = (await $.process.run(['id', '-u'])).stdout.trim()
  return `${(fromEnv ?? '/tmp').replace(/\/+$/, '')}/claude-${uid}`
}

// Claude Code caches each paste as <tmp>/<project>/<session>/images/<n>.png. The project
// folder is named after a working directory that may since have moved, so find it by the
// session id instead of rebuilding it.
async function imagesDir($: EngineInterface): Promise<string | undefined> {
  const sessionId = await $.session.id()
  if (found?.sessionId === sessionId) return found.dir
  tmpRoot ??= await tempRoot($)
  if (tmpRoot === undefined) return undefined
  const entries = await $.fs.list(tmpRoot).catch(() => [])
  for (const entry of entries) {
    const dir = `${tmpRoot}/${entry.name}/${sessionId}/images`
    if (entry.kind === 'dir' && (await $.fs.exists(dir))) {
      found = { sessionId, dir }
      return dir
    }
  }
  return undefined
}

// 多张图片共用本轮按需读取的目录列表，下一轮重新查找新文件。
type ImageDirectory = { path: string; entries?: FsEntry[] }

// Pastes are cached as <n>.png or <n>.webp (or another format), but the terminal only
// decodes PNG, so anything else is converted once to <session>/image-view-<n>.png.
// sips ships with macOS only, so on Linux a non-PNG paste still shows "no preview".
// 返回可读取的路径或待重试的阶段。转换工具不可用时返回 null，停止轮询该标签。
async function pngFor(
  $: EngineInterface, folder: ImageDirectory | undefined, n: number, previous?: Retry,
): Promise<string | Pending | null> {
  if (!folder) return { stage: 'missing' }
  const dir = folder.path
  const png = `${dir}/${n}.png`
  if (await $.fs.exists(png)) return png
  const out = `${dir.replace(/\/images$/, '')}/image-view-${n}.png`
  // 转换失败时可能留下不完整的输出，优先检查源文件和新出现的原生 PNG。
  if (previous?.stage !== 'convert' && (await $.fs.exists(out))) return out
  folder.entries ??= await $.fs.list(dir).catch(() => [])
  const prefix = `${n}.`
  const source = folder.entries.find(({ kind, name }) =>
    kind === 'file' && name.startsWith(prefix) && !name.includes('.', prefix.length) && !/\.(tmp|part)$/i.test(name),
  )
  if (!source) return { stage: 'missing' }
  const sourcePath = `${dir}/${source.name}`
  if (sourcePath === png) return png
  const failedFile = `${sourcePath}:${source.size}:${source.mtimeMs}`
  const pending: Pending = { stage: 'convert', failedFile }
  if (previous?.failedFile === failedFile) return pending
  try {
    const { exitCode } = await $.process.run(['sips', '-s', 'format', 'png', '-Z', '800', sourcePath, '--out', out])
    if (exitCode === 127) return null
    return exitCode === 0 ? out : pending
  } catch (error) {
    // 启动失败和超时都会拒绝调用。超时后仍允许源文件变化时重试。
    return /\bENOENT\b|\bnot found\b/i.test(String(error)) ? null : pending
  }
}

async function describe(
  $: EngineInterface, dir: ImageDirectory | undefined, n: number, now: number, previous?: Retry,
): Promise<CachedPreview> {
  const missing = { image: { n, path: null, size: null } }
  const retry = (pending: Pending) => {
    // 文件出现或转码完成时从短间隔重新开始，避免沿用缺失时的长等待。
    const delay = previous?.stage === pending.stage ? Math.min(previous.delay * 2, MAX_RETRY_MS) : POLL_MS
    return { ...missing, retry: { ...pending, at: now + delay, delay } }
  }
  const path = await pngFor($, dir, n, previous)
  if (path === null) return missing
  if (typeof path !== 'string') return retry(path)

  const headerOnly = await canDrawPictures($)
  // 仅在重试时记录读取前的文件信息，避免写入恰好完成时误把新文件标记为失败。
  const pending: Pending = { stage: 'png' }
  if (previous && !headerOnly) {
    const stat = await $.fs.stat(path).catch(() => undefined)
    if (stat) {
      pending.failedFile = `${path}:${stat.size}:${stat.mtimeMs}`
      if (pending.failedFile === previous.failedFile) return retry(pending)
    }
  }
  const data = await $.fs.read(path, headerOnly ? { as: 'bytes', length: 24 } : { as: 'bytes' }).catch(() => undefined)
  if (!data) return retry(pending)
  const size = pngSize(data.base64)
  if (!size) {
    // 前 24 字节编码为 32 个无填充的 Base64 字符。文件头未写完时留待下次重试。
    return data.base64.length < 32 || data.base64[31] === '=' ? retry(pending) : missing
  }
  const image = { n, path, size }
  if (headerOnly) return { image }
  // 头部可读时像素仍可能在写入。解码成功后再发布路径，让预览栏重绘。
  const thumb = decodeThumb(Uint8Array.fromBase64(data.base64))
  return thumb ? { image, thumb } : retry(pending)
}

async function show($: EngineInterface) {
  // 会话切换时替换整个缓存，旧轮询的异步读取只能写回旧缓存。
  const cache = sessionCache
  const numbers = imageNumbers((await $.prompt.read()).text)
  const active = numbers.slice(0, MAX_PREVIEWS)
  const key = `${numbers.length}:${active.join(',')}`
  if (key === shownKey && nextRetryAt === Infinity) return
  const now = active.length ? await $.clock.now() : 0
  if (cache !== sessionCache || (key === shownKey && now < nextRetryAt)) return

  const due = active.filter(n => {
    const entry = cache.get(n)
    return !entry || (entry.retry && entry.retry.at <= now)
  })
  // 整个会话目录尚未创建时也要退避，每轮最多查找一次。
  if (due.length) {
    const path = await imagesDir($)
    if (cache !== sessionCache) return
    const dir = path === undefined ? undefined : { path }
    for (const n of due) {
      const entry = await describe($, dir, n, now, cache.get(n)?.retry)
      if (cache !== sessionCache) return
      cache.set(n, entry)
    }
  }
  const entries = active.map(n => cache.get(n)!)
  const row = { items: entries.map(entry => entry.image), total: numbers.length }
  const json = JSON.stringify(row)
  if (json !== written) {
    await update($, images, () => row)
    if (cache !== sessionCache) return
    written = json
  }
  // 新预览发布前，渲染器仍可能收到旧列表，必须保留对应的缩略图。
  if (key !== shownKey) {
    const keep = new Set(active)
    for (const n of cache.keys()) if (!keep.has(n)) cache.delete(n)
  }
  shownKey = key
  nextRetryAt = Math.min(...entries.map(entry => entry.retry?.at ?? Infinity))
}

async function check($: EngineInterface) {
  if (isChecking) return
  isChecking = true
  try {
    await show($)
  } finally {
    isChecking = false
  }
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    pictures = undefined
    $.clock.every(POLL_MS, () => check($))
    return next(e)
  })

  on('session.end', (_, e, next) => {
    sessionCache = new Map()
    found = undefined
    shownKey = undefined
    nextRetryAt = Infinity
    written = undefined
    return next(e)
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.surface !== 'terminal' || e.props.hasSurvey) return next(e)
    const { items: list, total } = await read($, images)
    if (!list?.length) return next(e)

    const { Box, Image, Raster, Text } = $.ui.resolve(e)
    const cells = fitRow(list.map(image => image.size), e.props.maxRows, e.props.bodyColumns, total)
    if (cells.length === 0) return next(e)
    const hidden = total - cells.length
    const below = await next(e)

    return (
      <Box flexDirection="column">
        <Box flexDirection="row" columnGap={1}>
          {list.slice(0, cells.length).map((image, i) => {
            const { columns, rows } = cells[i] ?? { columns: 4, rows: 1 }
            const cached = sessionCache.get(image.n)
            const thumb = cached?.image.path === image.path ? cached.thumb : undefined
            return (
              <Box key={`tile-${image.n}`} flexDirection="column" alignItems="center" borderStyle="round" borderDimColor>
                {image.path === null ? (
                  <Box width={columns} height={rows} alignItems="center" justifyContent="center">
                    <Text dimColor wrap="truncate">no preview</Text>
                  </Box>
                ) : thumb ? (
                  <Raster
                    key={`blocks-${image.n}`}
                    columns={columns}
                    rows={rows}
                    cells={blockCells(thumb, columns, rows)}
                  />
                ) : (
                  <Image
                    key={`image-${image.n}`}
                    source={{ file: image.path, format: 'png' }}
                    columns={columns}
                    rows={rows}
                    alt={`[Image #${image.n}]`}
                  />
                )}
                <Text dimColor>#{image.n}</Text>
              </Box>
            )
          })}
          {hidden > 0 && <Text dimColor>+{hidden}</Text>}
        </Box>
        {below}
      </Box>
    )
  })
}
