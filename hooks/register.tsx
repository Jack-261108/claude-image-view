import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { PastedImage } from '../types'
import { blockCells, drawsPictures, fitRow, imageNumbers, pngSize } from './layout'
import type { Size } from './layout'
import { decodeThumb } from './png'
import type { Thumb } from './png'

// Pasting an image raises no prompt.edit (the tag only shows up on the next keystroke),
// so the draft is polled instead.
const POLL_MS = 200
// 预览栏从左到右显示。最多保留 32 张，缩略图的 RGB 数据合计不超过 864 KiB。
const MAX_PREVIEWS = 32

const images = atom({ plugin: 'image-view', key: 'images' } as const, { items: [] as PastedImage[], total: 0 })

let tmpRoot: string | undefined
let found: { sessionId: string; dir: string } | undefined
// The image numbers last drawn, so an unchanged draft doesn't rewrite state; undefined
// while a drawn image's file is still missing, so the next poll looks again.
let shownKey: string | undefined
// The list last written, so a poll that finds the same tiles doesn't redraw the band.
let written: string | undefined
let isChecking = false
// 每个图片编号只保留一条记录，包括无效 PNG 和转换失败的来源路径。
type CachedPreview = { source: string; preview: { size: Size | null; thumb: Thumb | null } | null }
type PreviewCache = Map<number, CachedPreview>
let sessionCache: PreviewCache = new Map()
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

// Pastes are cached as <n>.png or <n>.webp (or another format), but the terminal only
// decodes PNG, so anything else is converted once to <session>/image-view-<n>.png.
// sips ships with macOS only, so on Linux a non-PNG paste still shows "no preview".
async function pngFor($: EngineInterface, cache: PreviewCache, dir: string, n: number): Promise<string | undefined> {
  const png = `${dir}/${n}.png`
  if (await $.fs.exists(png)) return png
  const out = `${dir.replace(/\/images$/, '')}/image-view-${n}.png`
  if (await $.fs.exists(out)) return out
  const entries = await $.fs.list(dir).catch(() => [])
  const source = entries.find(entry => entry.kind === 'file' && entry.name.startsWith(`${n}.`))
  if (source === undefined) {
    cache.delete(n)
    return undefined
  }
  const sourcePath = `${dir}/${source.name}`
  const cached = cache.get(n)
  if (cached?.source === sourcePath && !cached.preview) return undefined
  const { exitCode } = await $.process
    .run(['sips', '-s', 'format', 'png', '-Z', '800', sourcePath, '--out', out])
    .catch(() => ({ exitCode: 1 }))
  if (exitCode === 0) return out
  cache.set(n, { source: sourcePath, preview: null })
  return undefined
}

async function describe($: EngineInterface, cache: PreviewCache, dir: string | undefined, n: number): Promise<PastedImage> {
  const missing = { n, path: null, size: null }
  const path = dir === undefined ? undefined : await pngFor($, cache, dir, n)
  if (path === undefined) return missing
  const cached = cache.get(n)
  if (cached?.source === path) return cached.preview ? { n, path, size: cached.preview.size } : missing

  const headerOnly = await canDrawPictures($)
  const data = await $.fs.read(path, headerOnly ? { as: 'bytes', length: 24 } : { as: 'bytes' }).catch(() => undefined)
  const size = data && pngSize(data.base64)
  if (data && size === null) {
    // 前 24 字节编码为 32 个无填充的 Base64 字符。文件头未写完时留待下次重试。
    if (data.base64.length >= 32 && data.base64[31] !== '=') cache.set(n, { source: path, preview: null })
    else cache.delete(n)
    return missing
  }
  const thumb = data && !headerOnly ? decodeThumb(Uint8Array.fromBase64(data.base64)) : null
  cache.set(n, { source: path, preview: { size: size ?? null, thumb } })
  return { n, path, size: size ?? null }
}

async function show($: EngineInterface) {
  // 会话切换时替换整个缓存，旧轮询的异步读取只能写回旧缓存。
  const cache = sessionCache
  const numbers = imageNumbers((await $.prompt.read()).text)
  const active = numbers.slice(0, MAX_PREVIEWS)
  const key = `${numbers.length}:${active.join(',')}`
  if (key === shownKey) return
  const keep = new Set(active)
  for (const n of cache.keys()) if (!keep.has(n)) cache.delete(n)

  const dir = active.length > 0 ? await imagesDir($) : undefined
  if (cache !== sessionCache) return
  const items: PastedImage[] = []
  for (const n of active) {
    items.push(await describe($, cache, dir, n))
    if (cache !== sessionCache) return
  }
  shownKey = items.every(image => image.path !== null) ? key : undefined
  const row = { items, total: numbers.length }
  const json = JSON.stringify(row)
  if (json === written) return
  await update($, images, () => row)
  if (cache === sessionCache) written = json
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
            const thumb = cached?.source === image.path ? cached.preview?.thumb : null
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
