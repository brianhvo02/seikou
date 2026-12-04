// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * Measures a Super Audio CD image for `packages/sacd/FORMAT.md`.
 *
 *   npx tsx scripts/sacd-probe.ts <image.iso>
 *   npx tsx scripts/sacd-probe.ts nas:<n>
 *
 * `nas:<n>` reads image `n` of `/tmp/sacd-hits.json` (a JSON array of `{ f, size }`) inside the NAS's server
 * container over ssh, at `nice -n 19`, read-only; the host comes from `BLURAY_NAS_HOST` (with the optional
 * `BLURAY_NAS_SSH_OPTS` and `BLURAY_SERVER_CONTAINER`), from the environment or `.env.local` (`scripts/sacd-nas.ts`). It never prints a file's path or name.
 *
 * It prints structure and numbers only. Everything goes through `say`, whose values must be numbers, booleans or
 * `Safe` text; `Safe` text is made only by `masked` (bytes from the image, with every run of three or more printable
 * ASCII bytes, and every run of two or more bytes that holds one at or above 0x80, replaced by `<txtN>`, or
 * `<blankN>` for a run of spaces), by `hex` (one number), by `word` (a literal the probe's own code wrote) and by
 * `text` (a template of those). A known sector signature is printed by name; `SACD_IGL` and `SACD_Man` sectors are
 * never dumped, only mapped.
 *
 * For the image it prints: the signature of each sector 500 to 560; the master table's bytes 8 to 200; for each
 * area table its bytes 8 to 256, and for each signed sector in the table's range the first 160 bytes and the
 * ranges of non-zero bytes; ten sound sector headers at the start, middle and end of each area; and a walk of the
 * first sound sectors of each area, setting each frame's entry against the sectors the frame really spans.
 *
 * It then checks the layouts `packages/sacd/FORMAT.md` records against the sound itself: each track's `SACDTRL1`
 * sectors against the frames at its `SACDTRL2` times; the access list's entries against the frames they point at;
 * the track texts' offsets, counts, types and alignment (lengths only, and how many tracks share a text); each area
 * table against its copy; and, as yes or no only, whether a master or track text of at least six bytes is part of
 * the image's file name (a shorter text is not compared: it would match by chance).
 */
import { closeSync, openSync, readSync, statSync } from 'node:fs'
import { basename } from 'node:path'
import { nasRoute, nasSacdImage } from './sacd-nas'

const SECTOR = 2048
const SIGNATURES = [
  'SACDMTOC',
  'SACDText',
  'SACD_Man',
  'TWOCHTOC',
  'MULCHTOC',
  'SACDTRL1',
  'SACDTRL2',
  'SACD_IGL',
  'SACDTTxt',
  'SACD_ACC',
] as const
type Signature = (typeof SIGNATURES)[number]
/** Sectors whose content is codes or names and is never dumped, only mapped. */
const NEVER_DUMPED: ReadonlySet<string> = new Set<Signature>(['SACD_IGL', 'SACD_Man'])
/** The shortest text compared with the file name. */
const NAME_MIN = 6

// ---------------------------------------------------------------------------------------------------------------
// Printing. `say` is the only place the probe writes; image bytes reach it only through `masked`.

declare const SAFE: unique symbol
/** Text that may be printed: masked bytes, hex of a number, or words the probe's own code wrote. */
type Safe = string & { readonly [SAFE]: true }
type Value = number | boolean | Safe

const join = (strings: TemplateStringsArray, values: readonly Value[]): string =>
  values.reduce<string>((line, v, i) => line + String(v) + strings[i + 1]!, strings[0]!)

/** Prints one line. The template's values must be numbers, booleans or `Safe` text. */
function say(strings: TemplateStringsArray, ...values: Value[]): void {
  process.stdout.write(`${join(strings, values)}\n`)
}

/** `Safe` text from a template whose values are themselves numbers, booleans or `Safe`. */
const text = (strings: TemplateStringsArray, ...values: Value[]): Safe => join(strings, values) as Safe

/** A string literal from the probe's own code, as `Safe` text; a string that is not a literal does not compile. */
const word = <T extends string>(s: string extends T ? never : T): Safe => s as unknown as Safe

/** `Safe` items joined by a separator. */
const list = (items: readonly Safe[], separator: Safe = word(', ')): Safe => items.join(separator) as Safe

/** A number in hex. */
const hex = (v: number, width = 2): Safe => v.toString(16).padStart(width, '0') as Safe

/** A byte's eight bits. */
const bits = (v: number): Safe => v.toString(2).padStart(8, '0') as Safe

const printable = (c: number): boolean => c >= 0x20 && c <= 0x7e
const texty = (c: number): boolean => printable(c) || c >= 0x80

/**
 * The bytes as tokens: each byte in hex, except that a run of three or more printable ASCII bytes, or a run of two
 * or more that holds a byte at or above 0x80, is one token, `<txtN>` (`<blankN>` when it is all spaces). This is the
 * only way bytes from the image become text.
 */
function maskedTokens(b: Uint8Array): { token: Safe; at: number }[] {
  const out: { token: Safe; at: number }[] = []
  for (let i = 0; i < b.length; ) {
    let j = i
    while (j < b.length && texty(b[j]!)) j++
    const run = b.subarray(i, j)
    if (run.length >= 3 || (run.length >= 2 && run.some((c) => c >= 0x80))) {
      const blank = run.every((c) => c === 0x20)
      out.push({ token: (blank ? `<blank${run.length}>` : `<txt${run.length}>`) as Safe, at: i })
      i = j
    } else {
      out.push({ token: hex(b[i]!), at: i })
      i++
    }
  }
  return out
}

/** Bytes as masked tokens on one line, joined by `separator`. */
const masked = (b: Uint8Array | readonly number[], separator: Safe = word(' ')): Safe =>
  list(
    maskedTokens(b instanceof Uint8Array ? b : Uint8Array.from(b)).map((t) => t.token),
    separator,
  )

/**
 * The bytes as masked tokens, sixteen positions to a line, each line headed by the offset of its first position
 * (`base` added). A masked run is printed once, on the line where it starts.
 */
function dump(b: Uint8Array, base: number): void {
  const tokens = maskedTokens(b)
  let line: Safe[] = []
  let row = -1
  const flush = (): void => {
    if (line.length > 0) say`    +${row * 16 + base}: ${list(line, word(' '))}`
  }
  for (const { token, at } of tokens) {
    if (Math.floor(at / 16) !== row) {
      flush()
      line = []
      row = Math.floor(at / 16)
    }
    line.push(token)
  }
  flush()
}

// ---------------------------------------------------------------------------------------------------------------
// Reading.

interface Image {
  size: number
  /** Reads several ranges at once (one round trip for a remote image). */
  read(ranges: readonly (readonly [number, number])[]): Uint8Array[]
  /**
   * Whether each text, folded to lower case, is part of the image's file name: yes or no only, and `null` for a
   * text shorter than `NAME_MIN` bytes, which is not compared.
   */
  nameContains(texts: readonly Uint8Array[]): (boolean | null)[]
}

const contains = (name: string, texts: readonly Uint8Array[]): (boolean | null)[] =>
  texts.map((t) => (t.length < NAME_MIN ? null : name.toLowerCase().includes(Buffer.from(t).toString('latin1').toLowerCase())))

function localImage(path: string): Image {
  return {
    size: statSync(path).size,
    read: (ranges) => {
      const fd = openSync(path, 'r')
      try {
        return ranges.map(([offset, length]) => {
          const out = new Uint8Array(length)
          return out.subarray(0, readSync(fd, out, 0, length, offset))
        })
      } finally {
        closeSync(fd)
      }
    },
    nameContains: (texts) => contains(basename(path), texts),
  }
}

function nasImage(n: number): Image {
  const remote = nasSacdImage(n)
  const run = remote.run
  return {
    size: remote.size,
    read: remote.read,
    nameContains: (texts) => {
      // Short texts are answered here and never sent: the container compares only the rest.
      const long = texts.filter((t) => t.length >= NAME_MIN)
      const list = JSON.stringify(long.map((t) => Buffer.from(t).toString('base64')))
      const out = run(
        `const name = require('path').basename(hit.f).toLowerCase();` +
          ` process.stdout.write(JSON.stringify(${list}.map((b) => name.includes(Buffer.from(b, 'base64').toString('latin1').toLowerCase()))));`,
      )
      const answers = JSON.parse(out) as boolean[]
      let k = 0
      return texts.map((t) => (t.length < NAME_MIN ? null : answers[k++]!))
    },
  }
}

const u16 = (b: Uint8Array, o: number): number => (b[o]! << 8) | b[o + 1]!
const u32 = (b: Uint8Array, o: number): number => ((b[o]! << 24) | (b[o + 1]! << 16) | (b[o + 2]! << 8) | b[o + 3]!) >>> 0

/** The signature of a sector if it is a known one, else `?` (an unknown signature could be text). */
function signature(b: Uint8Array): Signature | '(zero)' | '?' {
  const s = String.fromCharCode(...b.subarray(0, 8))
  const known = SIGNATURES.find((x) => x === s)
  if (known) return known
  if (b.subarray(0, 8).every((c) => c === 0)) return '(zero)'
  return '?'
}

/** The ranges of non-zero bytes (inclusive), with gaps of up to four zeros joined. */
function nonZeroRanges(b: Uint8Array): [number, number][] {
  const out: [number, number][] = []
  let start = -1
  let lastNonZero = -1
  for (let i = 0; i < b.length; i++) {
    if (b[i] === 0) continue
    if (start < 0) start = i
    else if (i - lastNonZero > 4) {
      out.push([start, lastNonZero])
      start = i
    }
    lastNonZero = i
  }
  if (start >= 0) out.push([start, lastNonZero])
  return out
}

/** The ranges of non-zero bytes, as `start-end`. */
const nonZero = (b: Uint8Array): Safe => {
  const ranges = nonZeroRanges(b)
  return ranges.length === 0 ? word('all zero') : list(ranges.map(([a, z]) => text`${a}-${z}`))
}

/** A map of counts as `key×count`, the key in hex or decimal. */
const counts = (m: ReadonlyMap<number, number>, asHex: boolean): Safe =>
  list([...m].map(([k, n]) => (asHex ? text`${hex(k)}×${n}` : text`${k}×${n}`)))

const yesNo = (v: boolean | null): Safe => (v === null ? word('too short to compare') : v ? word('yes') : word('no'))

// ---------------------------------------------------------------------------------------------------------------
// Sound sectors.

interface Header {
  packets: { frameStart: boolean; kind: number; length: number; raw: number }[]
  frames: number[][]
  dst: boolean
  headerLength: number
  byte0: number
}

/** A sound sector's header as the layout under test reads it: entries of four bytes when the area is DST. */
function soundHeader(b: Uint8Array): Header {
  const byte0 = b[0]!
  const packetCount = byte0 >> 5
  const frameCount = (byte0 >> 2) & 7
  const dst = (byte0 & 1) === 1
  const packets: Header['packets'] = []
  let at = 1
  for (let i = 0; i < packetCount; i++) {
    const raw = u16(b, at)
    packets.push({ frameStart: (raw & 0x8000) !== 0, kind: (raw >> 11) & 7, length: raw & 0x7ff, raw })
    at += 2
  }
  const frames: number[][] = []
  const entry = dst ? 4 : 3
  for (let i = 0; i < frameCount; i++) {
    frames.push([...b.subarray(at, at + entry)])
    at += entry
  }
  return { packets, frames, dst, headerLength: at, byte0 }
}

/** A frame entry: its time as numbers, and on DST its fourth byte in hex. */
const entryText = (e: readonly number[]): Safe =>
  e.length === 4 ? text`${e[0]!}:${e[1]!}:${e[2]!}/${hex(e[3]!)}` : text`${e[0] ?? -1}:${e[1] ?? -1}:${e[2] ?? -1}`

function sayHeader(sector: number, h: Header): void {
  const total = h.headerLength + h.packets.reduce((s, p) => s + p.length, 0)
  const packets = list(h.packets.map((p) => text`${p.frameStart ? word('*') : word('')}k${p.kind}:${p.length}`), word(' '))
  const frames = list(h.frames.map(entryText), word(' '))
  say`    ${sector}: byte0 ${hex(h.byte0)} (bits ${bits(h.byte0)}) packets [${packets}] frames [${frames}] header ${h.headerLength} + packets = ${total}`
}

interface FrameStart {
  /** The sector holding the frame's first byte. */
  sector: number
  /** The last sector holding a byte of the frame. */
  last: number
  /** The frame's entry in the header, as bytes. */
  entry: number[]
  /** The entry's time in frames. */
  time: number
  bytes: number
}

/** The frames that start in consecutive sound sectors, with where each one ends (the last one may run on). */
function framesIn(bytes: Uint8Array, first: number): { frames: FrameStart[]; bad: { sector: number; h: Header }[]; kinds: Map<number, number>; bit14: number } {
  const frames: FrameStart[] = []
  const bad: { sector: number; h: Header }[] = []
  const kinds = new Map<number, number>()
  let bit14 = 0
  const count = Math.floor(bytes.length / SECTOR)
  for (let s = 0; s < count; s++) {
    const h = soundHeader(bytes.subarray(s * SECTOR, (s + 1) * SECTOR))
    if (h.headerLength + h.packets.reduce((x, p) => x + p.length, 0) !== SECTOR) bad.push({ sector: first + s, h })
    let f = 0
    for (const p of h.packets) {
      kinds.set(p.kind, (kinds.get(p.kind) ?? 0) + 1)
      if (p.raw & 0x4000) bit14++
      if (p.kind !== 2) continue
      if (p.frameStart) {
        const entry = h.frames[f] ?? []
        frames.push({ sector: first + s, last: first + s, entry, time: (entry[0]! * 60 + entry[1]!) * 75 + entry[2]!, bytes: 0 })
        f++
      }
      const current = frames.at(-1)
      if (current) {
        current.bytes += p.length
        current.last = first + s
      }
    }
  }
  return { frames, bad, kinds, bit14 }
}

/** Walks consecutive sound sectors and sets each frame's entry against the sectors the frame really spans. */
function walkFrames(image: Image, first: number, count: number, label: Safe): void {
  const [bytes] = image.read([[first * SECTOR, count * SECTOR]])
  const { frames, bad, kinds, bit14 } = framesIn(bytes!, first)
  say`  walk of ${label}: ${count} sectors from ${first}; sectors whose header and packets do not total 2048: ${bad.length}`
  for (const { sector, h } of bad.slice(0, 4)) sayHeader(sector, h)
  say`    packet kinds seen: ${counts(kinds, false)}; packets with bit 14 set: ${bit14}`
  const whole = frames.slice(0, -1)
  for (const f of whole.slice(0, 12)) {
    say`      frame at ${f.time}: sectors ${f.sector}..${f.last} (${f.last - f.sector + 1}), entry ${entryText(f.entry)}, ${f.bytes} bytes`
  }
  let steps = 0
  for (let i = 1; i < frames.length; i++) if (frames[i]!.time === frames[i - 1]!.time + 1) steps++
  say`    frames started: ${frames.length}; consecutive entries one frame apart: ${steps} of ${Math.max(0, frames.length - 1)}`
  const fourth = new Map<number, number>()
  let countMatches = 0
  const lowBits = new Map<number, number>()
  for (const f of whole) {
    if (f.entry.length !== 4) continue
    const b = f.entry[3]!
    fourth.set(b, (fourth.get(b) ?? 0) + 1)
    if (((b >> 2) & 0x1f) === f.last - f.sector + 1) countMatches++
    lowBits.set(b & 0x83, (lowBits.get(b & 0x83) ?? 0) + 1)
  }
  if (fourth.size > 0) {
    say`    fourth entry byte values: ${counts(fourth, true)}`
    say`    bits 2-6 equal to the sectors the frame spans: ${countMatches} of ${whole.length}; bits 7, 1, 0: ${counts(lowBits, true)}`
  }
  if (whole.length > 0) say`    frame sizes: min ${Math.min(...whole.map((f) => f.bytes))}, max ${Math.max(...whole.map((f) => f.bytes))}`
}

/**
 * Reads the access list (`SACD_ACC`, sector `at`) and checks sampled entries against the sound: for each, the
 * sectors around the entry's sector are walked for the frame whose time is the entry's index times the interval.
 */
function checkAccessList(image: Image, at: number, sectors: number, label: Safe): void {
  const [acc] = image.read([[at * SECTOR, sectors * SECTOR]])
  const count = u16(acc!, 8)
  const interval = acc![10]!
  say`  ${label} access list at ${at}: bytes 8-9 ${count}, byte 10 ${interval}, bytes 11-15 ${masked(acc!.subarray(11, 16))}`
  const entry = (i: number): number[] => [...acc!.subarray(16 + 5 * i, 21 + 5 * i)]
  const end = 16 + 5 * count
  const lastSector = Math.floor((end - 1) / SECTOR)
  say`    ${count} five-byte entries from byte 16 end at sector ${at + lastSector} byte ${(end - 1) % SECTOR}; non-zero bytes in the next sector: ${nonZero(acc!.subarray((lastSector + 1) * SECTOR, (lastSector + 2) * SECTOR))}`
  const flags = new Map<number, number>()
  let flagged = 0
  for (let i = 0; i < count; i++) {
    const e = entry(i)
    if (e[0]! & 0x80) flagged++
    flags.set(e[0]! & 0x7f, (flags.get(e[0]! & 0x7f) ?? 0) + 1)
  }
  say`    entries with bit 7 of byte 0 set: ${flagged}; byte 0 without bit 7: ${counts(flags, true)}`
  const picks = [0, 1, 2, 3, 4, 5, 6, 7, 100, 500, 1000, 2000, 3000, 4000, 5000, count - 2, count - 1].filter((i) => i >= 0 && i < count)
  const sectorOf = (e: readonly number[]): number => (e[2]! << 16) | (e[3]! << 8) | e[4]!
  const reads = image.read(picks.map((i) => [(sectorOf(entry(i)) - 8) * SECTOR, 24 * SECTOR] as const))
  picks.forEach((i, k) => {
    const e = entry(i)
    const sector = sectorOf(e)
    const { frames } = framesIn(reads[k]!, sector - 8)
    const want = i * interval
    const hit = frames.find((f) => f.time === want)
    const found = hit ? text`${hit.sector} (entry sector ${hit.sector === sector ? word('equals') : text`is ${sector - hit.sector} after`} it)` : word('none of the 24 sectors read')
    say`    entry ${i}: byte 0 ${hex(e[0]!)}, byte 1 ${hex(e[1]!)}, sector ${sector}; frame ${want} starts in ${found}`
  })
}

// ---------------------------------------------------------------------------------------------------------------
// Tables and texts.

/** The text at `at`, up to its zero byte. */
function cString(b: Uint8Array, at: number): Uint8Array {
  let end = at
  while (end < b.length && b[end] !== 0) end++
  return b.subarray(at, end)
}

const same = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((x, i) => x === b[i])
const high = (t: Uint8Array): number => t.filter((c) => c >= 0x80).length
const highNote = (t: Uint8Array): Safe => (high(t) ? text` (${high(t)} bytes ≥ 0x80)` : word(''))

interface TrackText {
  type: number
  text: Uint8Array
}

/**
 * The track texts as the layout under test reads them, from the `SACDTTxt` sector and those after it: one two-byte
 * offset per track from byte 8, counted from the start of the `SACDTTxt` sector; at an offset, a count and three
 * zero bytes, then that many items, each a type byte, the text and a zero byte, the next item at a multiple of four.
 */
function trackTexts(table: Uint8Array, ttxt: number, tracks: number): { items: TrackText[][]; report: Safe[] } {
  const report: Safe[] = []
  const items: TrackText[][] = []
  const offsets: number[] = []
  for (let t = 0; t < tracks; t++) offsets.push(u16(table, ttxt * SECTOR + 8 + 2 * t))
  for (let t = 0; t < tracks; t++) {
    let at = ttxt * SECTOR + offsets[t]!
    const count = table[at]!
    const pad = [...table.subarray(at + 1, at + 4)].every((x) => x === 0)
    at += 4
    const found: TrackText[] = []
    for (let i = 0; i < count; i++) {
      const type = table[at]!
      const item = cString(table, at + 1)
      found.push({ type, text: item })
      at = at + 1 + item.length + 1
      const aligned = (at + 3) & ~3
      if (!table.subarray(at, aligned).every((x) => x === 0)) report.push(text`track ${t + 1} item ${i}: non-zero bytes before the next multiple of four`)
      at = aligned
    }
    const next = t + 1 < tracks ? ttxt * SECTOR + offsets[t + 1]! : -1
    const ends = next < 0 ? word('') : at === next ? word('; ends at the next offset') : text`; ends ${next - at} bytes before the next offset`
    const described = list(found.map((x) => text`type ${x.type} length ${x.text.length}${highNote(x.text)}`), word('; '))
    report.push(text`track ${t + 1}: offset ${hex(offsets[t]!, 4)}, count ${count}, three zero bytes ${pad}, items ${described}${ends}`)
    items.push(found)
  }
  return { items, report }
}

/** Checks each track's start and end in TRL1 against the frames at its TRL2 start and last frame. */
function checkTracks(image: Image, t1: Uint8Array, t2: Uint8Array, tracks: number, label: Safe): void {
  const time = (b: Uint8Array, o: number): number => (b[o]! * 60 + b[o + 1]!) * 75 + b[o + 2]!
  const ranges: [number, number][] = []
  const rows: { start: number; length: number; from: number; duration: number; fourths: Safe }[] = []
  for (let t = 0; t < tracks; t++) {
    const start = u32(t1, 8 + 4 * t)
    const length = u32(t1, 8 + 4 * 255 + 4 * t)
    const from = time(t2, 8 + 4 * t)
    const duration = time(t2, 8 + 4 * 255 + 4 * t)
    rows.push({ start, length, from, duration, fourths: text`${hex(t2[11 + 4 * t]!)}/${hex(t2[8 + 4 * 255 + 3 + 4 * t]!)}` })
    ranges.push([(start - 12) * SECTOR, 24 * SECTOR], [(start + length - 1 - 12) * SECTOR, 24 * SECTOR])
  }
  const reads = image.read(ranges)
  say`  ${label} tracks (TRL1 start, length; TRL2 start, duration in frames; fourth bytes):`
  rows.forEach((r, t) => {
    const head = framesIn(reads[2 * t]!, r.start - 12).frames.find((f) => f.time === r.from)
    const tail = framesIn(reads[2 * t + 1]!, r.start + r.length - 1 - 12).frames.find((f) => f.time === r.from + r.duration - 1)
    const next = rows[t + 1]
    const starts = head ? text`${head.sector}` : word('not found')
    const ends = tail && tail.last !== tail.sector + 23 ? text`${tail.last}` : word('not found')
    const gap = next ? text`; next track from frame ${next.from} (gap ${next.from - r.from - r.duration})` : word('')
    say`    track ${t + 1}: ${r.start} +${r.length}; ${r.from} +${r.duration}; ${r.fourths}; frame ${r.from} starts in ${starts}; frame ${r.from + r.duration - 1} ends in ${ends} (start + length - 1 = ${r.start + r.length - 1})${gap}`
  })
}

const areaTexts: TrackText[] = []
const areaTableTexts: Uint8Array[] = []

function probeArea(image: Image, tableSector: number, tableLength: number, label: Safe, copy: number): void {
  if (copy !== 0) {
    const [a, b] = image.read([[tableSector * SECTOR, tableLength * SECTOR], [copy * SECTOR, tableLength * SECTOR]])
    say`${label} area table copy at ${copy}: ${same(a!, b!) ? word('equal to') : word('differs from')} the first (${tableLength} sectors)`
  }
  say`${label} area table at ${tableSector}, ${tableLength} sectors`
  const [table] = image.read([[tableSector * SECTOR, tableLength * SECTOR]])
  const t = table!.subarray(0, SECTOR)
  const sectorOf = (s: number): Uint8Array => table!.subarray(s * SECTOR, (s + 1) * SECTOR)
  say`  signature ${word(signature(t))}`
  dump(t.subarray(8, 256), 8)
  const firstSound = u32(t, 72)
  const lastSound = u32(t, 76)
  say`  byte20 ${t[20]!} byte21 ${t[21]!} byte32 ${t[32]!} time ${t[64]!}:${t[65]!}:${t[66]!} byte69 ${t[69]!} sound ${firstSound}..${lastSound}`
  for (let s = 1; s < tableLength; s++) {
    const b = sectorOf(s)
    const sig = signature(b)
    say`  sector ${tableSector + s}: ${word(sig)}; non-zero bytes ${nonZero(b)}`
    if (NEVER_DUMPED.has(sig)) continue
    if (sig === '(zero)') {
      for (const [from, to] of nonZeroRanges(b)) dump(b.subarray(from, Math.min(to + 1, from + 96)), from)
      continue
    }
    dump(b.subarray(0, 160), 0)
    for (const [from, to] of nonZeroRanges(b)) {
      if (to < 160) continue
      const start = Math.max(from, 160)
      dump(b.subarray(start, Math.min(to + 1, start + 96)), start)
    }
  }
  const span = lastSound - firstSound + 1
  for (const [name, from] of [
    [word('start'), firstSound],
    [word('middle'), firstSound + Math.floor(span / 2)],
    [word('end'), lastSound - 9],
  ] as const) {
    say`  sound headers, ${name}:`
    const [bytes] = image.read([[from * SECTOR, 10 * SECTOR]])
    for (let s = 0; s < 10; s++) sayHeader(from + s, soundHeader(bytes!.subarray(s * SECTOR, (s + 1) * SECTOR)))
  }
  walkFrames(image, firstSound, 400, label)
  const tracks = t[69]!
  const at = (sig: Signature): number => {
    for (let s = 1; s < tableLength; s++) if (signature(sectorOf(s)) === sig) return s
    return -1
  }
  say`  signed sectors from the table's start: TRL1 +${at('SACDTRL1')}, TRL2 +${at('SACDTRL2')}, IGL +${at('SACD_IGL')}, TTxt +${at('SACDTTxt')} (u16 at 128: ${u16(t, 128)}), ACC +${at('SACD_ACC')} (u16 at 132: ${u16(t, 132)})`
  checkTracks(image, table!.subarray(at('SACDTRL1') * SECTOR), table!.subarray(at('SACDTRL2') * SECTOR), tracks, label)
  const ttxt = at('SACDTTxt')
  if (ttxt > 0) {
    const { items, report } = trackTexts(table!, ttxt, tracks)
    say`  ${label} track texts:`
    for (const line of report) say`    ${line}`
    const types = new Set(items.flat().map((x) => x.type))
    for (const type of types) {
      const texts = items.map((found) => found.find((x) => x.type === type)?.text).filter((x): x is Uint8Array => x !== undefined)
      const distinct = texts.filter((x, i) => texts.findIndex((y) => same(x, y)) === i).length
      const answers = image.nameContains(texts)
      say`    type ${type}: in ${texts.length} tracks, ${distinct} distinct; part of the file name: ${answers.filter((x) => x === true).length}, not compared (shorter than ${NAME_MIN}): ${answers.filter((x) => x === null).length}`
    }
    areaTexts.push(...items.flat())
  }
  const areaText = [u16(t, 144), u16(t, 146), u16(t, 148), u16(t, 150)].map((o) => (o ? cString(t, o) : new Uint8Array()))
  say`  area table texts at the offsets in bytes 144-151: lengths ${list(areaText.map((x) => text`${x.length}`))}`
  areaTableTexts.push(...areaText)
  for (let s = 1; s < tableLength; s++) {
    if (signature(sectorOf(s)) === 'SACD_ACC') checkAccessList(image, tableSector + s, tableLength - s, label)
  }
}

function main(): void {
  const target = process.argv[2]
  if (!target) {
    say`usage: sacd-probe.ts <image.iso> | nas:<n>`
    process.exit(2)
  }
  const nas = /^nas:(\d+)$/.exec(target)
  if (nas && !nasRoute()) {
    say`usage: sacd-probe.ts nas:<n> needs BLURAY_NAS_HOST (the NAS's ssh host; BLURAY_NAS_SSH_OPTS and BLURAY_SERVER_CONTAINER are optional), in the environment or in .env.local`
    process.exit(2)
  }
  const image = nas ? nasImage(Number(nas[1])) : localImage(target)
  say`size ${image.size} bytes, ${image.size / SECTOR} sectors (whole: ${image.size % SECTOR === 0})`
  const [head] = image.read([[500 * SECTOR, 61 * SECTOR]])
  const sectorAt = (s: number): Uint8Array => head!.subarray((s - 500) * SECTOR, (s - 499) * SECTOR)
  const sigs: Safe[] = []
  for (let s = 500; s <= 560; s++) sigs.push(text`${s} ${word(signature(sectorAt(s)))}`)
  say`signatures: ${list(sigs)}`
  const master = sectorAt(510)
  say`master table, bytes 8 to 200:`
  dump(master.subarray(8, 200), 8)
  say`  master non-zero bytes ${nonZero(master)}`
  for (const s of [520, 530]) say`  copy at ${s} equal to 510: ${same(sectorAt(s), master)}`
  for (let s = 511; s <= 518; s++) {
    const b = sectorAt(s)
    say`text sector ${s}: ${word(signature(b))}; non-zero bytes ${nonZero(b)}`
    if (signature(b) === 'SACDText') dump(b.subarray(0, 160), 0)
  }
  const stereo = [u32(master, 64), u32(master, 68), u16(master, 84)] as const
  const multi = [u32(master, 72), u32(master, 76), u16(master, 86)] as const
  say`stereo table ${stereo[0]} and ${stereo[1]}, ${stereo[2]} sectors; multichannel ${multi[0]} and ${multi[1]}, ${multi[2]} sectors`
  if (stereo[0] !== 0) probeArea(image, stereo[0], stereo[2], word('stereo'), stereo[1])
  if (multi[0] !== 0) probeArea(image, multi[0], multi[2], word('multichannel'), multi[1])
  // The master text: sixteen two-byte offsets from byte 16 of the first SACDText sector.
  const textSector = sectorAt(511)
  const masterTexts: { at: number; text: Uint8Array }[] = []
  for (let o = 16; o < 48; o += 2) if (u16(textSector, o)) masterTexts.push({ at: o, text: cString(textSector, u16(textSector, o)) })
  const inName = image.nameContains(masterTexts.map((m) => m.text))
  say`master texts (byte of the offset: length; part of the file name; equal to):`
  masterTexts.forEach((m, i) => {
    const equal = masterTexts.filter((n) => n !== m && same(n.text, m.text)).map((n) => text`master ${n.at}`)
    const types = [...new Set(areaTexts.filter((x) => same(x.text, m.text)).map((x) => x.type))].map((type) => text`track type ${type}`)
    const offsets = [...new Set(areaTableTexts.flatMap((x, k) => (same(x, m.text) ? [144 + 2 * (k % 4)] : [])))].map((o) => text`area table offset ${o}`)
    const all = [...equal, ...types, ...offsets]
    say`  ${m.at}: ${m.text.length}${highNote(m.text)}; ${yesNo(inName[i] ?? null)}; ${all.length > 0 ? list(all) : word('nothing')}`
  })
  const catalogue = [master.subarray(24, 40), master.subarray(88, 104)] as const
  const trimmed = catalogue.map((c) => {
    const s = cString(c, 0)
    let e = s.length
    while (e > 0 && s[e - 1] === 0x20) e--
    return s.subarray(0, e)
  })
  const kind = (c: Uint8Array): Safe =>
    c.every((x) => x === 0) ? word('zero') : c.every((x) => x === 0x20) ? word('spaces') : text`${c.filter(printable).length} printable bytes`
  say`catalogue fields at 24 and 88: ${kind(catalogue[0])}, ${kind(catalogue[1])}; equal ${same(catalogue[0], catalogue[1])}; part of the file name: ${list(image.nameContains(trimmed).map(yesNo))}`
}

main()
