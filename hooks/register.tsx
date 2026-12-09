import { atom, memberOf, read, update } from 'claude-code'
import type {
  ElementTable,
  EngineInterface,
  ImageSource,
  Register,
  RenderViewport,
} from 'claude-code'

/**
 * inline-images: draws pictures in the terminal transcript, under the row of
 * the tool call they belong to.
 *
 * - A picture Claude sends with SendUserFile (or attaches to SendUserMessage)
 *   is drawn large: it was sent to be looked at.
 * - An image file Claude reads with Read is drawn as a small preview, under
 *   its own row or under the line a run of reads is folded into. The ctrl+o
 *   transcript shows it large.
 * - Where the terminal reports clicks (Claude Code's fullscreen layout), a
 *   click on a picture switches it between the two sizes.
 *
 * It draws only where the terminal shows Claude Code's `Image` element, which
 * is sent as kitty graphics with Unicode placeholders: kitty, Ghostty, or a
 * terminal the person vouches for with CLAUDE_CODE_FORCE_TERMINAL_IMAGES (a
 * Warp build that has placeholder support). Anywhere else every row is left
 * exactly as Claude Code draws it.
 *
 * The terminal reads each picture from a file, so nothing large crosses the
 * pty. The file it reads is a copy kept under $TMPDIR/claude-inline-images,
 * no larger than the size it is drawn at needs, so a picture already in the
 * transcript stays the same after its original is overwritten or deleted, and
 * a long session of previews stays light for the terminal. macOS clears that
 * folder by itself.
 */

/** The largest box a picture is drawn in at full size, in terminal cells. */
const MAX_COLUMNS = 96
const MAX_ROWS = 28
/** The largest box of a preview. */
const SMALL_COLUMNS = 36
const SMALL_ROWS = 10
/** A cell's width over its height; a picture keeps its shape with this. */
const CELL_ASPECT = 0.48
/** A small picture is not blown up past one cell for this many of its pixels. */
const PIXELS_PER_COLUMN = 8
/**
 * The longest side of the copy the terminal reads, for each size: about what
 * the box holds on a display with two pixels a point.
 */
const LARGE_SIDE_PIXELS = 2048
const SMALL_SIDE_PIXELS = 640
/** A PNG heavier than this is redrawn even when its sides fit. */
const LARGE_FILE_BYTES = 8 * 1024 * 1024
/** The most base64 an `Image` takes as bytes (a PNG of 2 MiB), with room to spare. */
const MAX_INLINE_BASE64 = 2_600_000
/** Previews drawn under one folded run of reads; the rest are counted. */
const MAX_GROUP_PICTURES = 8
/** Tool calls the module keeps a note about (a path, a mark); the oldest go first. */
const MAX_REMEMBERED_CALLS = 2000

type Picture = { source: ImageSource; name: string; width: number; height: number }

/**
 * One picture to draw. `id` is its own, the same on every redraw of its row;
 * `load` makes the copy for a size, or answers null when there is no picture.
 */
type Entry = { id: string; load: (isLarge: boolean) => Promise<Picture | null> }

type Size = { width: number; height: number }

/** What Read stores for an image file: the picture as the model saw it. */
type ImageRead = { type: 'image'; file?: { base64?: unknown; type?: unknown } }

const BASE64 =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

function bytesOf(base64: string): number[] {
  const bytes: number[] = []
  let held = 0
  let bits = 0

  for (const char of base64) {
    const value = BASE64.indexOf(char)
    if (value < 0) {
      continue
    }
    held = ((held << 6) | value) & 0xffff
    bits += 6
    if (bits >= 8) {
      bits -= 8
      bytes.push((held >> bits) & 0xff)
    }
  }

  return bytes
}

/** A short name for a file's content as it is now: FNV-1a over what identifies it. */
function nameFor(text: string): string {
  let hash = 0x811c9dc5

  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }

  return hash.toString(16).padStart(8, '0')
}

function baseName(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1)
}

async function cacheFolder($: EngineInterface): Promise<string> {
  const temp = (await $.env.get('TMPDIR')) ?? '/tmp'

  return `${temp.replace(/\/+$/, '')}/claude-inline-images`
}

/** The size the first 24 bytes of a PNG state, or null when they are not a PNG's. */
function pngSizeOf(b: number[]): Size | null {
  const isPng =
    b.length >= 24 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47
  if (!isPng) {
    return null
  }
  const at = (i: number) =>
    (((b[i] ?? 0) << 24) | ((b[i + 1] ?? 0) << 16) | ((b[i + 2] ?? 0) << 8) | (b[i + 3] ?? 0)) >>> 0
  const width = at(16)
  const height = at(20)

  return width > 0 && height > 0 ? { width, height } : null
}

/** The size a PNG file's header states, or null when the file is not a PNG. */
async function pngSize($: EngineInterface, path: string): Promise<Size | null> {
  const { base64 } = await $.fs.read(path, { as: 'bytes', offset: 0, length: 24 })

  return pngSizeOf(bytesOf(base64))
}

/**
 * Makes the PNG the terminal will read for the picture at `given`, no side
 * longer than `maxSide`, and measures it. Null when there is no such file or
 * no PNG could be made.
 */
async function prepare(
  $: EngineInterface,
  given: string,
  maxSide: number,
): Promise<Picture | null> {
  const path = given.startsWith('/') ? given : `${await $.session.cwd()}/${given}`
  const name = baseName(path)
  const stat = await $.fs.stat(path)
  if (stat.kind !== 'file' || stat.size === 0) {
    return null
  }

  const folder = await cacheFolder($)
  const copy = `${folder}/${nameFor(`${path}|${stat.size}|${stat.mtimeMs}`)}-${maxSide}.png`
  if (!(await $.fs.exists(copy))) {
    // Writing a file is what creates the folder.
    await $.fs.write(
      `${folder}/README.txt`,
      'PNG copies the inline-images mod for Claude Code shows in the terminal. Safe to delete.\n',
    )
    const own = await pngSize($, path)
    const fits =
      own !== null &&
      stat.size <= LARGE_FILE_BYTES &&
      Math.max(own.width, own.height) <= maxSide
    // A PNG that fits is cloned as it is (no disk used on APFS); anything else
    // is redrawn as a PNG by sips, which scales down and never up.
    const argv = fits
      ? ['/bin/cp', '-c', path, copy]
      : ['/usr/bin/sips', '-s', 'format', 'png', '-Z', String(maxSide), path, '--out', copy]
    const made = await $.process.run(argv, { timeoutMs: 30_000 })
    if (made.exitCode !== 0) {
      // No copy could be made (not macOS, or a format sips cannot read): the
      // original is still drawable when it is a PNG.
      return own === null ? null : { source: { file: path, format: 'png' }, name, ...own }
    }
  }

  const size = await pngSize($, copy)

  return size === null ? null : { source: { file: copy, format: 'png' }, name, ...size }
}

/** Read's stored result when the file was an image, else null. */
function imageRead(output: unknown): ImageRead | null {
  const isImage =
    typeof output === 'object' && output !== null && (output as { type?: unknown }).type === 'image'

  return isImage ? (output as ImageRead) : null
}

/** The path a Read call named, when its input is the usual one. */
function readPath(input: unknown): string | null {
  const path =
    typeof input === 'object' && input !== null
      ? (input as { file_path?: unknown }).file_path
      : undefined

  return typeof path === 'string' && path !== '' ? path : null
}

/**
 * The picture a Read result itself holds, for when its file is gone: only a
 * PNG the terminal can take as bytes.
 */
function pictureInResult(result: ImageRead, name: string): Picture | null {
  const base64 = result.file?.base64
  if (
    result.file?.type !== 'image/png' ||
    typeof base64 !== 'string' ||
    base64.length > MAX_INLINE_BASE64
  ) {
    return null
  }
  const size = pngSizeOf(bytesOf(base64.slice(0, 32)))

  return size === null ? null : { source: { png: base64 }, name, ...size }
}

/** The box of cells a picture is drawn in: its own shape, within the limits. */
function boxFor(
  picture: Size,
  available: number,
  isLarge: boolean,
): { columns: number; rows: number } {
  const maxColumns = isLarge ? MAX_COLUMNS : SMALL_COLUMNS
  const maxRows = isLarge ? MAX_ROWS : SMALL_ROWS
  const shape = picture.height / picture.width
  let columns = Math.min(
    maxColumns,
    available,
    Math.max(12, Math.ceil(picture.width / PIXELS_PER_COLUMN)),
  )
  let rows = Math.round(columns * shape * CELL_ASPECT)
  if (rows > maxRows) {
    rows = maxRows
    columns = Math.round(rows / shape / CELL_ASPECT)
  }

  return {
    columns: Math.min(255, Math.max(1, columns)),
    rows: Math.min(255, Math.max(1, rows)),
  }
}

/** Whether this terminal shows an `Image` rather than its alt text. */
async function detect($: EngineInterface): Promise<boolean> {
  if (await $.env.get('CLAUDE_CODE_FORCE_TERMINAL_IMAGES')) {
    return true
  }
  const program = await $.env.get('TERM_PROGRAM')
  const term = await $.env.get('TERM')

  return (
    program === 'ghostty' ||
    program === 'kitty' ||
    term === 'xterm-kitty' ||
    term === 'xterm-ghostty' ||
    Boolean(await $.env.get('KITTY_WINDOW_ID'))
  )
}

/** One value per picture: true once a click switched it from its usual size. */
const isResized = atom({ plugin: 'inline-images', key: 'isResized' } as const, false)

// What the module remembers while it is loaded; a reload starts these over.
let drawsPictures: Promise<boolean> | undefined
/** By picture id and size, so a row keeps its picture after the file is overwritten. */
const prepared = new Map<string, Promise<Picture | null>>()
/** By tool call id: the path a Read named, which its result block does not carry. */
const readPaths = new Map<string, string>()
/**
 * Read calls a run of reads drew unfolded: each is then a row that holds its
 * own result, with no result block after it to draw the picture.
 */
const rowsHoldingResult = new Map<string, true>()
const traced: string[] = []

function canDraw($: EngineInterface): Promise<boolean> {
  drawsPictures ??= detect($).catch(() => false)

  return drawsPictures
}

/** Keeps `map` to the newest notes; the module lives as long as the session. */
function note<V>(map: Map<string, V>, call: string, value: V): void {
  map.set(call, value)
  if (map.size > MAX_REMEMBERED_CALLS) {
    const oldest = map.keys().next().value
    if (oldest !== undefined) {
      map.delete(oldest)
    }
  }
}

/** The picture of the file at `path` at one size, made once for the picture `id`. */
function pictureAt(
  $: EngineInterface,
  id: string,
  path: string,
  isLarge: boolean,
): Promise<Picture | null> {
  const key = `${id}|${isLarge ? 'large' : 'small'}`
  let picture = prepared.get(key)
  if (picture === undefined) {
    picture = prepare($, path, isLarge ? LARGE_SIDE_PIXELS : SMALL_SIDE_PIXELS).catch(() => null)
    prepared.set(key, picture)
  }

  return picture
}

/** The picture of an image file Read read: the file's, else the result's own. */
async function pictureOfRead(
  $: EngineInterface,
  id: string,
  path: string | null,
  result: ImageRead,
  isLarge: boolean,
): Promise<Picture | null> {
  const fromFile = path === null ? null : await pictureAt($, id, path, isLarge)

  return fromFile ?? pictureInResult(result, path === null ? 'image' : baseName(path))
}

/**
 * A line for whoever is debugging the mod. Kept in the file INLINE_IMAGES_TRACE
 * names, or, while the file `trace.on` exists in the cache folder, in
 * `trace.log` beside it; otherwise not at all.
 */
async function trace($: EngineInterface, line: string): Promise<void> {
  try {
    let target = await $.env.get('INLINE_IMAGES_TRACE')
    if (!target) {
      const folder = await cacheFolder($)
      if (!(await $.fs.exists(`${folder}/trace.on`))) {
        return
      }
      target = `${folder}/trace.log`
    }
    traced.push(line)
    await $.fs.write(target, `${traced.join('\n')}\n`)
  } catch {
    // Tracing never gets in the way of drawing.
  }
}

/**
 * The pictures of one row, side by side while they fit, or null when none of
 * them can be drawn. Each is drawn at its usual size unless the view is
 * expanded (then large) or a click switched it.
 */
async function drawn(
  $: EngineInterface,
  table: ElementTable<'terminal'>,
  viewport: RenderViewport | undefined,
  entries: ReadonlyArray<Entry>,
  usual: 'small' | 'large',
  isExpanded: boolean,
) {
  const { Box, Button, Image, Text } = table
  const available = Math.max(12, (viewport?.columns ?? 80) - 6)
  // Only the fullscreen layout reports clicks; elsewhere a Button would be a
  // control that does nothing.
  const takesClicks = viewport?.isFullscreen === true && !isExpanded
  const pictures = []

  for (const { id, load } of entries) {
    const resized = memberOf(isResized, { requestId: id })
    const isLarge = isExpanded || (usual === 'large') !== (await read($, resized))
    const picture = await load(isLarge)
    if (picture === null) {
      await trace($, `  draw ${id}: no picture`)
      continue
    }
    const { columns, rows } = boxFor(picture, available, isLarge)
    const from = 'file' in picture.source ? picture.source.file : 'bytes of the result'
    await trace(
      $,
      `  draw ${id} ${isLarge ? 'large' : 'small'} ${columns}x${rows} clicks=${takesClicks} from ${from} ${picture.width}x${picture.height}`,
    )
    const image = (
      <Image source={picture.source} columns={columns} rows={rows} alt={picture.name} />
    )

    pictures.push(
      takesClicks ? (
        <Button
          key={`picture:${id}`}
          plain
          onPress={() => update($, resized, switched => !switched)}
        >
          <Box flexDirection="column">
            {image}
            <Text dimColor>{isLarge ? 'click to shrink' : 'click to enlarge'}</Text>
          </Box>
        </Button>
      ) : (
        <Box key={`picture:${id}`}>{image}</Box>
      ),
    )
  }
  if (pictures.length === 0) {
    return null
  }

  return (
    <Box flexDirection="row" flexWrap="wrap" columnGap={2} rowGap={1} marginLeft={2} marginTop={1}>
      {pictures}
    </Box>
  )
}

export const register: Register = on => {
  // A Read row. Folded into a run of reads it is not drawn at all (the run's
  // line is, below). Unfolded by the ctrl+o transcript or --verbose, the row
  // holds its own result, so the picture goes under the row, large. A row
  // that stands alone is followed by a result block, which draws it instead.
  on('ui.render', { component: 'ToolUse' }, async ($, e, next) => {
    const { tool, tool_use_id: call } = e.props
    if (tool.startsWith('SendUser')) {
      await trace(
        $,
        `ToolUse ${tool} surface=${e.surface} running=${e.props.isRunning} hasOutput=${e.props.output !== undefined}`,
      )
    }
    if (tool !== 'Read') {
      return next(e)
    }

    const path = readPath(e.props.input)
    if (path !== null) {
      note(readPaths, call, path)
    }
    const result = e.props.isErrored ? null : imageRead(e.props.output)
    if (result === null) {
      return next(e)
    }
    const holdsResult = rowsHoldingResult.has(call)
    const drawable = await canDraw($)
    await trace(
      $,
      `ToolUse Read ${call} surface=${e.surface} expanded=${e.props.isExpanded} holdsResult=${holdsResult} fullscreen=${e.viewport?.isFullscreen} drawable=${drawable}`,
    )
    if (e.surface !== 'terminal' || !holdsResult || !drawable) {
      return next(e)
    }

    const table = $.ui.resolve(e)
    const pictures = await drawn(
      $,
      table,
      e.viewport,
      [{ id: call, load: isLarge => pictureOfRead($, call, path, result, isLarge) }],
      'small',
      true,
    )
    if (pictures === null) {
      return next(e)
    }
    const { Box } = table

    return (
      <Box flexDirection="column">
        {await next(e)}
        {pictures}
      </Box>
    )
  })

  // The result block under a row that stands alone: what SendUserFile sent,
  // or the image file a Read read.
  on('ui.render', { component: 'ToolResult' }, async ($, e, next) => {
    const { tool, tool_use_id: call } = e.props
    const isSend = tool === 'SendUserFile' || tool === 'SendUserMessage'
    const result = tool === 'Read' ? imageRead(e.props.output) : null
    if (!isSend && result === null) {
      return next(e)
    }

    const drawable = await canDraw($)
    await trace(
      $,
      `ToolResult ${tool} ${call} surface=${e.surface} errored=${e.props.isErrored} expanded=${e.props.isExpanded} fullscreen=${e.viewport?.isFullscreen} drawable=${drawable} columns=${e.viewport?.columns}`,
    )
    if (e.surface !== 'terminal' || e.props.isErrored || !drawable) {
      return next(e)
    }

    const entries: Entry[] = []
    if (result !== null) {
      const path = readPaths.get(call) ?? null
      entries.push({ id: call, load: isLarge => pictureOfRead($, call, path, result, isLarge) })
    } else {
      const output = e.props.output as
        | { attachments?: ReadonlyArray<{ path?: unknown; isImage?: unknown }> }
        | undefined
      const paths = (output?.attachments ?? [])
        .filter(attachment => attachment.isImage === true && typeof attachment.path === 'string')
        .map(attachment => attachment.path as string)
      for (const [index, path] of paths.entries()) {
        const id = `${call}:${index}`
        entries.push({ id, load: isLarge => pictureAt($, id, path, isLarge) })
      }
    }

    const table = $.ui.resolve(e)
    const pictures = await drawn(
      $,
      table,
      e.viewport,
      entries,
      isSend ? 'large' : 'small',
      e.props.isExpanded === true,
    )
    if (pictures === null) {
      return next(e)
    }
    const { Box } = table

    return (
      <Box flexDirection="column">
        {await next(e)}
        {pictures}
      </Box>
    )
  })

  // A run of reads the transcript folds into one line (`Read 3 files`): the
  // image files among them get their previews under that line.
  on('ui.render', { component: 'ToolGroup' }, async ($, e, next) => {
    const reads = e.props.calls.flatMap((call, index) => {
      const result = call.tool === 'Read' && !call.isErrored ? imageRead(call.output) : null

      return result === null
        ? []
        : [{ id: call.tool_use_id ?? `${e.requestId}:${index}`, path: readPath(call.input), result }]
    })
    if (reads.length === 0) {
      return next(e)
    }
    if (e.props.isExpanded) {
      // Unfolded, each call is drawn as a row that holds its own result: noted
      // before anything is awaited, so the rows find it however they are timed.
      for (const { id } of reads) {
        note(rowsHoldingResult, id, true)
      }
    }

    const drawable = await canDraw($)
    await trace(
      $,
      `ToolGroup ${e.requestId} surface=${e.surface} calls=${e.props.calls.length} imageReads=${reads.length} active=${e.props.isActive} expanded=${e.props.isExpanded} fullscreen=${e.viewport?.isFullscreen} drawable=${drawable}`,
    )
    if (e.surface !== 'terminal' || e.props.isExpanded || !drawable) {
      return next(e)
    }

    const table = $.ui.resolve(e)
    const pictures = await drawn(
      $,
      table,
      e.viewport,
      reads.slice(0, MAX_GROUP_PICTURES).map(({ id, path, result }) => ({
        id,
        load: isLarge => pictureOfRead($, id, path, result, isLarge),
      })),
      'small',
      false,
    )
    if (pictures === null) {
      return next(e)
    }
    const { Box, Text } = table
    const more = reads.length - MAX_GROUP_PICTURES

    return (
      <Box flexDirection="column">
        {await next(e)}
        {pictures}
        {more > 0 ? (
          <Box marginLeft={2}>
            <Text dimColor>{`and ${more} more ${more === 1 ? 'image' : 'images'}`}</Text>
          </Box>
        ) : null}
      </Box>
    )
  })
}
