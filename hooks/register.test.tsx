import { expect, test } from 'claude-code/testing'

const ROW = {
  plugin: 'inline-images',
  surface: 'terminal',
  component: 'ToolResult',
  requestId: 'toolu_1',
} as const

const RUN = {
  plugin: 'inline-images',
  surface: 'terminal',
  component: 'ToolGroup',
  requestId: 'collapsed-1',
} as const

// The first 24 bytes of a PNG (signature and IHDR), and of a JPEG, base64.
const PNG_800_BY_600 = 'iVBORw0KGgoAAAANSUhEUgAAAyAAAAJY'
const PNG_2400_BY_400 = 'iVBORw0KGgoAAAANSUhEUgAACWAAAAGQ'
const JPEG = '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBD'
// A whole PNG, 400 x 300 and black: what a Read result holds for an image file.
const PNG_400_BY_300_WHOLE =
  'iVBORw0KGgoAAAANSUhEUgAAAZAAAAEsCAIAAABi1XKVAAABdElEQVR42u3BMQEAAADCoPVPbQwfoAAAAAAAAAAA' +
  'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' +
  'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' +
  'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' +
  'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' +
  'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' +
  'AAAAAAAAAAAAAAD+Bn+3AAHo8fTrAAAAAElFTkSuQmCC'

const RAN = { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false }

function sent(...paths: string[]) {
  return {
    tool_use_id: 'toolu_1',
    tool: 'SendUserFile',
    isErrored: false,
    output: {
      attachments: paths.map(path => ({ path, size: 1000, isImage: !path.endsWith('.pdf') })),
    },
  }
}

/** One call of a run of reads; an image file's result is the picture, any other's its text. */
function readCall(id: string, path: string) {
  const isImage = path.endsWith('.png')

  return {
    tool_use_id: id,
    tool: 'Read',
    input: { file_path: path },
    isRunning: false,
    isErrored: false,
    isInterrupted: false,
    output: isImage
      ? { type: 'image', file: { base64: PNG_800_BY_600, type: 'image/png', originalSize: 1000 } }
      : { type: 'text', file: { filePath: path, content: 'x', numLines: 1, startLine: 1, totalLines: 1 } },
  }
}

function run(isExpanded: boolean, ...calls: ReturnType<typeof readCall>[]) {
  return { calls, isActive: false, isExpanded }
}

test('a PNG that SendUserFile sent is drawn under its row, from a copy', async ($, on) => {
  const ran: string[][] = []
  on('env.get', (_, e) => ({
    value: { CLAUDE_CODE_FORCE_TERMINAL_IMAGES: '1', TMPDIR: '/tmp/t/' }[e.name],
  }))
  on('fs.stat', () => ({ value: { kind: 'file', size: 1000, mtimeMs: 5, isLink: false } }))
  on('fs.exists', () => ({ value: false }))
  on('fs.write', () => ({ value: undefined }))
  on('fs.read', () => ({ value: { base64: PNG_800_BY_600 } }))
  on('process.run', (_, e) => {
    ran.push([...e.argv])

    return { value: RAN }
  })
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)

    return <Text>engine row</Text>
  })

  const ui = await $.ui.mount({ ...ROW, props: sent('/work/shot.png', '/work/report.pdf') })

  // The engine's row stays, and one picture is under it: the PDF is not one.
  expect((await ui.find({ type: 'Text', text: /engine row/ }))?.text).toBe('engine row')
  const image = await ui.find({ type: 'Image' })
  const source = image?.props.source as { file: string; format: string }
  expect(source.format).toBe('png')
  expect(source.file).toMatch(/^\/tmp\/t\/claude-inline-images\/[0-9a-f]{8}-2048\.png$/)
  expect(image?.props.alt).toBe('shot.png')
  // 800 x 600 in the 74 columns an unmeasured terminal leaves: 4:3 at 0.48 cells.
  expect(image?.props.columns).toBe(74)
  expect(image?.props.rows).toBe(27)
  // A PNG that fits is cloned, not redrawn; outside fullscreen nothing is pressable.
  expect(ran).toEqual([['/bin/cp', '-c', '/work/shot.png', source.file]])
  expect(await ui.find({ type: 'Button' })).toBeUndefined()
  await ui.unmount()
})

test('a wide picture is limited by the terminal width, a JPEG goes through sips', async ($, on) => {
  const ran: string[][] = []
  on('env.get', (_, e) => ({ value: { TERM_PROGRAM: 'ghostty', TMPDIR: '/tmp/t' }[e.name] }))
  on('fs.stat', () => ({ value: { kind: 'file', size: 1000, mtimeMs: 5, isLink: false } }))
  on('fs.exists', () => ({ value: false }))
  on('fs.write', () => ({ value: undefined }))
  on('fs.read', (_, e) => ({
    value: { base64: e.path.endsWith('.jpg') ? JPEG : PNG_2400_BY_400 },
  }))
  on('process.run', (_, e) => {
    ran.push([...e.argv])

    return { value: RAN }
  })
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)

    return <Text>engine row</Text>
  })

  const ui = await $.ui.mount({
    ...ROW,
    viewport: { columns: 200, rows: 50 },
    props: sent('/work/photo.jpg'),
  })

  const image = await ui.find({ type: 'Image' })
  // 2400 x 400: the 96-column limit, then 96 / 6 * 0.48 rows.
  expect(image?.props.columns).toBe(96)
  expect(image?.props.rows).toBe(8)
  expect(ran[0]?.slice(0, 6)).toEqual(['/usr/bin/sips', '-s', 'format', 'png', '-Z', '2048'])
  await ui.unmount()
})

test('a terminal that cannot show pictures keeps the engine row alone', async ($, on) => {
  on('env.get', (_, e) => ({ value: { TERM_PROGRAM: 'WarpTerminal', TMPDIR: '/tmp/t' }[e.name] }))
  on('fs.stat', () => ({ value: { kind: 'file', size: 1000, mtimeMs: 5, isLink: false } }))
  on('fs.exists', () => ({ value: true }))
  on('fs.write', () => ({ value: undefined }))
  on('fs.read', () => ({ value: { base64: PNG_800_BY_600 } }))
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)

    return <Text>engine row</Text>
  })

  const ui = await $.ui.mount({ ...ROW, props: sent('/work/shot.png') })
  expect((await ui.find({ type: 'Text', text: /engine row/ }))?.text).toBe('engine row')
  expect(await ui.find({ type: 'Image' })).toBeUndefined()
  await ui.unmount()

  const reads = await $.ui.mount({ ...RUN, props: run(false, readCall('toolu_a', '/work/a.png')) })
  expect((await reads.find({ type: 'Text', text: /engine row/ }))?.text).toBe('engine row')
  expect(await reads.find({ type: 'Image' })).toBeUndefined()
  await reads.unmount()
})

test('another tool, or a send with no picture, is left to the engine', async ($, on) => {
  on('env.get', (_, e) => ({
    value: { CLAUDE_CODE_FORCE_TERMINAL_IMAGES: '1', TMPDIR: '/tmp/t' }[e.name],
  }))
  on('fs.exists', () => ({ value: false }))
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)

    return <Text>engine row</Text>
  })

  const bash = await $.ui.mount({
    ...ROW,
    props: { tool_use_id: 'toolu_1', tool: 'Bash', isErrored: false, output: { stdout: 'x' } },
  })
  expect(await bash.find({ type: 'Image' })).toBeUndefined()
  await bash.unmount()

  const pdf = await $.ui.mount({ ...ROW, props: sent('/work/report.pdf') })
  expect(await pdf.find({ type: 'Image' })).toBeUndefined()
  await pdf.unmount()

  const text = await $.ui.mount({ ...RUN, props: run(false, readCall('toolu_t', '/work/notes.md')) })
  expect(await text.find({ type: 'Image' })).toBeUndefined()
  await text.unmount()
})

test('the image files of a folded run of reads get small previews under its line', async ($, on) => {
  const ran: string[][] = []
  on('env.get', (_, e) => ({
    value: { CLAUDE_CODE_FORCE_TERMINAL_IMAGES: '1', TMPDIR: '/tmp/t' }[e.name],
  }))
  on('fs.stat', () => ({ value: { kind: 'file', size: 1000, mtimeMs: 5, isLink: false } }))
  on('fs.exists', () => ({ value: false }))
  on('fs.write', () => ({ value: undefined }))
  on('fs.read', () => ({ value: { base64: PNG_800_BY_600 } }))
  on('process.run', (_, e) => {
    ran.push([...e.argv])

    return { value: RAN }
  })
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)

    return <Text>Read 3 files</Text>
  })

  const ui = await $.ui.mount({
    ...RUN,
    props: run(
      false,
      readCall('toolu_a', '/work/a.png'),
      readCall('toolu_t', '/work/notes.md'),
      readCall('toolu_b', '/work/b.png'),
    ),
  })

  expect((await ui.find({ type: 'Text', text: /Read 3 files/ }))?.text).toBe('Read 3 files')
  const images = await ui.findAll({ type: 'Image' })
  expect(images.map(image => image.props.alt)).toEqual(['a.png', 'b.png'])
  // 800 x 600 in the preview's 36 x 10: ten rows, and the columns that keep 4:3.
  expect(images.map(image => [image.props.columns, image.props.rows])).toEqual([[28, 10], [28, 10]])
  // The terminal reads a copy scaled for the preview, not the whole file.
  const source = images[0]?.props.source as { file: string }
  expect(source.file).toMatch(/^\/tmp\/t\/claude-inline-images\/[0-9a-f]{8}-640\.png$/)
  expect(ran[0]).toEqual(['/usr/bin/sips', '-s', 'format', 'png', '-Z', '640', '/work/a.png', '--out', source.file])
  expect(await ui.find({ type: 'Button' })).toBeUndefined()
  await ui.unmount()
})

test('a run drawn unfolded leaves each picture to its row, which draws it large', async ($, on) => {
  on('env.get', (_, e) => ({
    value: { CLAUDE_CODE_FORCE_TERMINAL_IMAGES: '1', TMPDIR: '/tmp/t' }[e.name],
  }))
  on('fs.stat', () => ({ value: { kind: 'file', size: 1000, mtimeMs: 5, isLink: false } }))
  on('fs.exists', () => ({ value: true }))
  on('fs.write', () => ({ value: undefined }))
  on('fs.read', () => ({ value: { base64: PNG_800_BY_600 } }))
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)

    return <Text>engine row</Text>
  })
  const row = (id: string) => ({
    plugin: 'inline-images',
    surface: 'terminal',
    component: 'ToolUse',
    requestId: id,
    props: { ...readCall(id, '/work/a.png'), isExpanded: true },
  } as const)

  // A row that stands alone has a result block after it: the row draws nothing.
  const alone = await $.ui.mount(row('toolu_alone'))
  expect(await alone.find({ type: 'Image' })).toBeUndefined()
  await alone.unmount()

  // The ctrl+o transcript unfolds the run: its line draws no preview...
  const unfolded = await $.ui.mount({ ...RUN, props: run(true, readCall('toolu_a', '/work/a.png')) })
  expect(await unfolded.find({ type: 'Image' })).toBeUndefined()
  await unfolded.unmount()

  // ...and the row, which holds its own result there, draws the picture large.
  const ui = await $.ui.mount(row('toolu_a'))
  const image = await ui.find({ type: 'Image' })
  expect([image?.props.columns, image?.props.rows]).toEqual([74, 27])
  expect((image?.props.source as { file: string }).file).toMatch(/-2048\.png$/)
  await ui.unmount()
})

test('a Read result block draws the picture, from the result itself when no file is known', async ($, on) => {
  on('env.get', (_, e) => ({
    value: { CLAUDE_CODE_FORCE_TERMINAL_IMAGES: '1', TMPDIR: '/tmp/t' }[e.name],
  }))
  on('fs.exists', () => ({ value: false }))
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)

    return <Text>Read image (1KB)</Text>
  })
  const block = (isExpanded: boolean) => ({
    ...ROW,
    requestId: 'toolu_r',
    props: {
      tool_use_id: 'toolu_r',
      tool: 'Read',
      isErrored: false,
      isExpanded,
      output: {
        type: 'image',
        file: { base64: PNG_400_BY_300_WHOLE, type: 'image/png', originalSize: 1000 },
      },
    },
  })

  // No row told the block which file it was: the picture is the result's own bytes.
  const small = await $.ui.mount(block(false))
  const preview = await small.find({ type: 'Image' })
  expect(preview?.props.source).toEqual({ png: PNG_400_BY_300_WHOLE })
  expect(preview?.props.alt).toBe('image')
  expect([preview?.props.columns, preview?.props.rows]).toEqual([28, 10])
  await small.unmount()

  // The fullscreen ctrl+o transcript draws the block in full: the picture is
  // large, as far as its 400 pixels go at 8 to a column.
  const large = await $.ui.mount(block(true))
  const picture = await large.find({ type: 'Image' })
  expect([picture?.props.columns, picture?.props.rows]).toEqual([50, 18])
  await large.unmount()
})

test('in the fullscreen layout a click switches a picture between the two sizes', async ($, on) => {
  on('env.get', (_, e) => ({
    value: { CLAUDE_CODE_FORCE_TERMINAL_IMAGES: '1', TMPDIR: '/tmp/t' }[e.name],
  }))
  on('fs.stat', () => ({ value: { kind: 'file', size: 1000, mtimeMs: 5, isLink: false } }))
  on('fs.exists', () => ({ value: true }))
  on('fs.write', () => ({ value: undefined }))
  on('fs.read', () => ({ value: { base64: PNG_800_BY_600 } }))
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)

    return <Text>Read 1 file</Text>
  })

  const ui = await $.ui.mount({
    ...RUN,
    viewport: { columns: 120, rows: 40, isFullscreen: true },
    props: run(false, readCall('toolu_a', '/work/a.png')),
  })
  const size = async () => {
    const image = await ui.find({ type: 'Image' })

    return [image?.props.columns, image?.props.rows]
  }

  expect(await ui.find({ key: 'picture:toolu_a' })).toBeDefined()
  expect(await size()).toEqual([28, 10])
  expect(await ui.find({ type: 'Text', text: /click to enlarge/ })).toBeDefined()

  await ui.press({ key: 'picture:toolu_a' })
  // 800 x 600 at full size: the 28-row limit, and the columns that keep 4:3.
  expect(await size()).toEqual([78, 28])
  expect(await ui.find({ type: 'Text', text: /click to shrink/ })).toBeDefined()

  await ui.press({ key: 'picture:toolu_a' })
  expect(await size()).toEqual([28, 10])
  await ui.unmount()
})
