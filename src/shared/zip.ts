export interface ZipEntry {
  path: string
  data: Uint8Array

  mtime?: number
}

export interface ZipEntrySize {
  path: string
  byteLength: number
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[i] = c >>> 0
  }
  return table
})()

export function crc32(data: Uint8Array): number {
  let crc = 0xffffffff
  for (let i = 0; i < data.length; i++) {
    crc = CRC_TABLE[(crc ^ data[i]!) & 0xff]! ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}


export function estimateZipSize(entries: readonly ZipEntry[]): number {
  return estimateZipSizeFromSizes(
    entries.map((entry) => ({ path: entry.path, byteLength: entry.data.byteLength })),
  )
}


export function estimateZipSizeFromSizes(entries: readonly ZipEntrySize[]): number {
  if (entries.length > 0xffff) throw new Error('The ZIP contains too many entries')
  const encoder = new TextEncoder()
  const paths = new Set<string>()
  let total = 22

  for (const entry of entries) {
    const path = normalizeZipPath(entry.path)
    if (!path || path.endsWith('/')) throw new Error('The ZIP filename is invalid')
    const nameBytes = encoder.encode(path)
    if (!nameBytes.length || nameBytes.length > 0xffff) throw new Error('The ZIP filename is invalid or too long')
    if (!Number.isSafeInteger(entry.byteLength) || entry.byteLength < 0 || entry.byteLength > 0xffffffff) {
      throw new Error(`ZIP file is too large: ${entry.path}`)
    }
    const key = path.toLowerCase()
    if (paths.has(key)) throw new Error(`The ZIP contains a duplicate path: ${entry.path}`)
    paths.add(key)
    total += 76 + nameBytes.byteLength * 2 + entry.byteLength
    if (!Number.isSafeInteger(total) || total > 0xffffffff) {
      throw new Error('The ZIP exceeds ZIP32 limits')
    }
  }
  return total
}

function dosDateTime(ms: number): { date: number; time: number } {
  const d = new Date(ms)
  const year = Math.min(2107, Math.max(1980, d.getUTCFullYear()))
  return {
    date: ((year - 1980) << 9) | ((d.getUTCMonth() + 1) << 5) | d.getUTCDate(),
    time: (d.getUTCHours() << 11) | (d.getUTCMinutes() << 5) | (d.getUTCSeconds() >> 1),
  }
}

export function createZip(entries: ZipEntry[]): Uint8Array<ArrayBuffer> {
  if (entries.length > 0xffff) throw new Error('The ZIP contains too many entries')

  const encoder = new TextEncoder()
  const now = Date.now()
  const paths = new Set<string>()

  const prepared = entries.map((entry) => {
    const path = normalizeZipPath(entry.path)
    if (!path || path.endsWith('/')) throw new Error('The ZIP filename is invalid')
    const nameBytes = encoder.encode(path)
    if (!nameBytes.length || nameBytes.length > 0xffff) throw new Error('The ZIP filename is invalid or too long')
    if (entry.data.byteLength > 0xffffffff) throw new Error(`ZIP file is too large: ${entry.path}`)
    const key = path.toLowerCase()
    if (paths.has(key)) throw new Error(`The ZIP contains a duplicate path: ${entry.path}`)
    paths.add(key)
    return {
      nameBytes,
      data: entry.data,
      crc: crc32(entry.data),
      ...dosDateTime(entry.mtime ?? now),
    }
  })

  const localSize = prepared.reduce((sum, e) => sum + 30 + e.nameBytes.length + e.data.length, 0)
  const centralSize = prepared.reduce((sum, e) => sum + 46 + e.nameBytes.length, 0)
  const totalSize = localSize + centralSize + 22
  if (!Number.isSafeInteger(totalSize) || totalSize > 0xffffffff) {
    throw new Error('The ZIP exceeds ZIP32 limits')
  }
  const out = new Uint8Array(totalSize)
  const dv = new DataView(out.buffer)

  let offset = 0
  const offsets: number[] = []

  for (const e of prepared) {
    offsets.push(offset)
    dv.setUint32(offset, 0x04034b50, true)
    dv.setUint16(offset + 4, 20, true)
    dv.setUint16(offset + 6, 0x0800, true)
    dv.setUint16(offset + 8, 0, true)
    dv.setUint16(offset + 10, e.time, true)
    dv.setUint16(offset + 12, e.date, true)
    dv.setUint32(offset + 14, e.crc, true)
    dv.setUint32(offset + 18, e.data.length, true)
    dv.setUint32(offset + 22, e.data.length, true)
    dv.setUint16(offset + 26, e.nameBytes.length, true)
    dv.setUint16(offset + 28, 0, true)
    offset += 30
    out.set(e.nameBytes, offset)
    offset += e.nameBytes.length
    out.set(e.data, offset)
    offset += e.data.length
  }

  const centralStart = offset
  for (let i = 0; i < prepared.length; i++) {
    const e = prepared[i]!
    dv.setUint32(offset, 0x02014b50, true)
    dv.setUint16(offset + 4, 20, true)
    dv.setUint16(offset + 6, 20, true)
    dv.setUint16(offset + 8, 0x0800, true)
    dv.setUint16(offset + 10, 0, true)
    dv.setUint16(offset + 12, e.time, true)
    dv.setUint16(offset + 14, e.date, true)
    dv.setUint32(offset + 16, e.crc, true)
    dv.setUint32(offset + 20, e.data.length, true)
    dv.setUint32(offset + 24, e.data.length, true)
    dv.setUint16(offset + 28, e.nameBytes.length, true)
    dv.setUint16(offset + 30, 0, true)
    dv.setUint16(offset + 32, 0, true)
    dv.setUint16(offset + 34, 0, true)
    dv.setUint16(offset + 36, 0, true)
    dv.setUint32(offset + 38, 0, true)
    dv.setUint32(offset + 42, offsets[i]!, true)
    offset += 46
    out.set(e.nameBytes, offset)
    offset += e.nameBytes.length
  }

  dv.setUint32(offset, 0x06054b50, true)
  dv.setUint16(offset + 4, 0, true)
  dv.setUint16(offset + 6, 0, true)
  dv.setUint16(offset + 8, prepared.length, true)
  dv.setUint16(offset + 10, prepared.length, true)
  dv.setUint32(offset + 12, offset - centralStart, true)
  dv.setUint32(offset + 16, centralStart, true)
  dv.setUint16(offset + 20, 0, true)

  return out
}


export interface UnzippedEntry {
  path: string
  data: Uint8Array
}

interface ZipIndexOptions {
  maxEntries?: number
  maxDirectoryBytes?: number
}

export interface ReadZipOptions extends ZipIndexOptions {
  maxEntryBytes?: number
  maxTotalBytes?: number
  include?: (path: string) => boolean
}

export interface ZipEntryReader extends ZipEntrySize {
  read(maxBytes: number): Promise<Uint8Array>
}

interface CentralEntry {
  path: string
  method: number
  crc: number
  compressedSize: number
  uncompressedSize: number
  localOffset: number
}

type ZipSource = Uint8Array | Blob

export async function openZip(
  source: ZipSource,
  options: ZipIndexOptions = {},
): Promise<ZipEntryReader[]> {
  const maxEntries = positiveLimit(options.maxEntries, 2500)
  const size = source instanceof Uint8Array ? source.byteLength : source.size
  if (size < 22) throw new Error('This is not a valid ZIP file')

  const tailSize = Math.min(size, 22 + 0xffff)
  const tail = await readRange(source, size - tailSize, tailSize)
  const end = dataView(tail)
  let eocd = -1
  for (let i = tail.length - 22; i >= 0; i--) {
    if (
      end.getUint32(i, true) === 0x06054b50 &&
      i + 22 + end.getUint16(i + 20, true) === tail.length
    ) {
      eocd = i
      break
    }
  }
  if (eocd < 0) throw new Error('This is not a valid ZIP file')
  if (end.getUint16(eocd + 4, true) !== 0 || end.getUint16(eocd + 6, true) !== 0) {
    throw new Error('Split ZIP archives are not supported')
  }
  const diskCount = end.getUint16(eocd + 8, true)
  const count = end.getUint16(eocd + 10, true)
  const centralSize = end.getUint32(eocd + 12, true)
  const centralOffset = end.getUint32(eocd + 16, true)
  if (count === 0xffff || centralSize === 0xffffffff || centralOffset === 0xffffffff) {
    throw new Error('ZIP64 archives are not supported')
  }
  if (diskCount !== count) throw new Error('ZIP entry counts do not match')
  if (count > maxEntries) throw new Error(`ZIP entries exceed the limit of ${maxEntries}`)
  if (options.maxDirectoryBytes !== undefined && centralSize > options.maxDirectoryBytes) {
    throw new Error(`The ZIP central directory exceeds the ${formatBytes(options.maxDirectoryBytes)} limit`)
  }
  requireRange(size - tailSize + eocd, centralOffset, centralSize, 'The ZIP central directory location is invalid')

  const central = await readRange(source, centralOffset, centralSize)
  const dv = dataView(central)
  let pointer = 0
  const entries: ZipEntryReader[] = []
  const seenPaths = new Set<string>()
  for (let i = 0; i < count; i++) {
    requireRange(centralSize, pointer, 46, 'The ZIP central directory is incomplete')
    if (dv.getUint32(pointer, true) !== 0x02014b50) {
      throw new Error('The ZIP central directory is corrupt')
    }
    if (dv.getUint16(pointer + 34, true) !== 0) throw new Error('Split ZIP archives are not supported')
    if (dv.getUint16(pointer + 8, true) & 0x0001) throw new Error('Encrypted ZIP archives are not supported')
    const nameLen = dv.getUint16(pointer + 28, true)
    const extraLen = dv.getUint16(pointer + 30, true)
    const commentLen = dv.getUint16(pointer + 32, true)
    const recordSize = 46 + nameLen + extraLen + commentLen
    requireRange(centralSize, pointer, recordSize, 'A ZIP central directory entry is out of bounds')

    const path = decodePath(central.subarray(pointer + 46, pointer + 46 + nameLen))
    if (path && !path.endsWith('/')) {
      const key = path.toLowerCase()
      if (seenPaths.has(key)) throw new Error(`The ZIP contains a duplicate path: ${path}`)
      seenPaths.add(key)
      const entry: CentralEntry = {
        path,
        method: dv.getUint16(pointer + 10, true),
        crc: dv.getUint32(pointer + 16, true),
        compressedSize: dv.getUint32(pointer + 20, true),
        uncompressedSize: dv.getUint32(pointer + 24, true),
        localOffset: dv.getUint32(pointer + 42, true),
      }
      entries.push({
        path,
        byteLength: entry.uncompressedSize,
        read: (maxBytes) => readZipEntry(source, centralOffset, entry, maxBytes),
      })
    }
    pointer += recordSize
  }
  if (pointer !== centralSize) throw new Error('The ZIP central directory length does not match')
  return entries
}

export async function readZip(
  buffer: Uint8Array,
  options: ReadZipOptions = {},
): Promise<UnzippedEntry[]> {
  const maxEntryBytes = positiveLimit(options.maxEntryBytes, 96 * 1024 * 1024)
  const maxTotalBytes = positiveLimit(options.maxTotalBytes, 96 * 1024 * 1024)
  const entries = await openZip(buffer, options)
  const selected = options.include ? entries.filter((entry) => options.include!(entry.path)) : entries
  assertZipExpandedSize(selected, maxTotalBytes)

  const out: UnzippedEntry[] = []
  for (const entry of selected) {
    out.push({ path: entry.path, data: await entry.read(maxEntryBytes) })
  }
  return out
}

export function assertZipExpandedSize(entries: readonly ZipEntrySize[], maxBytes: number): void {
  if (entries.reduce((sum, entry) => sum + entry.byteLength, 0) > maxBytes) {
    throw new Error(`Expanded ZIP data exceeds the ${formatBytes(maxBytes)} limit`)
  }
}

async function readZipEntry(
  source: ZipSource,
  centralOffset: number,
  entry: CentralEntry,
  maxBytes: number,
): Promise<Uint8Array> {
  if (entry.method !== 0 && entry.method !== 8) {
    throw new Error(`ZIP entry uses an unsupported compression method: ${entry.path}`)
  }
  if (entry.uncompressedSize > maxBytes) throw new Error(`ZIP entry is too large: ${entry.path}`)

  const offset = entry.localOffset
  requireRange(centralOffset, offset, 30, `ZIP local entry is corrupt: ${entry.path}`)
  const local = dataView(await readRange(source, offset, 30))
  if (local.getUint32(0, true) !== 0x04034b50) {
    throw new Error(`ZIP local entry signature is invalid: ${entry.path}`)
  }
  if ((local.getUint16(6, true) & 0x0001) || local.getUint16(8, true) !== entry.method) {
    throw new Error(`ZIP local entry does not match the central directory: ${entry.path}`)
  }
  const nameLen = local.getUint16(26, true)
  requireRange(centralOffset, offset + 30, nameLen, `ZIP local filename is corrupt: ${entry.path}`)
  const localPath = decodePath(await readRange(source, offset + 30, nameLen))
  if (localPath !== entry.path) {
    throw new Error(`ZIP local filename does not match the central directory: ${entry.path}`)
  }
  const start = offset + 30 + nameLen + local.getUint16(28, true)
  requireRange(centralOffset, start, entry.compressedSize, `ZIP data is out of bounds: ${entry.path}`)

  let data: Uint8Array
  if (entry.method === 0) {
    if (entry.compressedSize !== entry.uncompressedSize) {
      throw new Error(`ZIP entry length does not match: ${entry.path}`)
    }
    data = await readRange(source, start, entry.compressedSize)
  } else {
    data = await inflateRaw(source, start, entry.compressedSize, entry.uncompressedSize)
  }
  if (crc32(data) !== entry.crc) throw new Error(`ZIP entry checksum failed: ${entry.path}`)
  return data
}

async function inflateRaw(
  source: ZipSource,
  start: number,
  compressedSize: number,
  uncompressedSize: number,
): Promise<Uint8Array> {
  const end = start + compressedSize
  let offset = start
  const compressed = new ReadableStream<BufferSource>({
    async pull(controller) {
      const size = Math.min(4 * 1024, end - offset)
      if (size === 0) {
        controller.close()
        return
      }
      controller.enqueue(await readRange(source, offset, size) as Uint8Array<ArrayBuffer>)
      offset += size
    },
  })
  const reader = compressed.pipeThrough(new DecompressionStream('deflate-raw')).getReader()
  const out = new Uint8Array(uncompressedSize)
  let length = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (value.byteLength > out.length - length) {
        await reader.cancel().catch(() => {})
        throw new Error('Expanded ZIP entry length does not match')
      }
      out.set(value, length)
      length += value.byteLength
    }
  } finally {
    reader.releaseLock()
  }
  if (length !== out.byteLength) throw new Error('Expanded ZIP entry length does not match')
  return out
}

async function readRange(source: ZipSource, offset: number, length: number): Promise<Uint8Array> {
  return source instanceof Uint8Array
    ? source.subarray(offset, offset + length)
    : new Uint8Array(await source.slice(offset, offset + length).arrayBuffer())
}

function dataView(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
}

function decodePath(bytes: Uint8Array): string {
  let name: string
  try {
    name = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes)
  } catch {
    throw new Error('A ZIP filename is not valid UTF-8')
  }
  return normalizeZipPath(name)
}

function requireRange(size: number, offset: number, length: number, message: string): void {
  if (offset < 0 || length < 0 || offset > size - length) throw new Error(message)
}

function normalizeZipPath(input: string): string {
  if (!input || input.includes('\0')) throw new Error('The ZIP filename is invalid')
  const path = input.replace(/\\/g, '/')
  if (path.startsWith('/') || /^[a-z]:\//i.test(path)) throw new Error('The ZIP contains an absolute path')

  const segments = path.split('/')
  const normalized: string[] = []
  for (const segment of segments) {
    if (!segment || segment === '.') continue
    if (segment === '..') throw new Error('The ZIP contains a parent traversal path')
    normalized.push(segment)
  }
  return normalized.join('/') + (path.endsWith('/') ? '/' : '')
}

function positiveLimit(value: number | undefined, fallback: number): number {
  return Number.isSafeInteger(value) && value! > 0 ? value! : fallback
}

function formatBytes(bytes: number): string {
  return bytes >= 1024 * 1024
    ? `${Math.ceil(bytes / (1024 * 1024))} MB`
    : `${Math.ceil(bytes / 1024)} KB`
}
