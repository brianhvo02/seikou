// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * Measures a Video CD image for `packages/vcd/FORMAT.md`.
 *
 *   npx tsx scripts/vcd-probe.ts <folder holding cue sheets>
 *   npx tsx scripts/vcd-probe.ts ssh:<host>:<folder>
 *
 * Every cue sheet in the folder, or one level below it, is one disc. For each it prints the tracks and their
 * modes; for each track the kinds of sector at its start and end, the pack clock against the sector count, the
 * stream ids, and the video and audio headers; the standard folders of the file system (`VCD`, `SVCD`, `MPEGAV`,
 * `MPEG2`, `SEGMENT`, `EXT`, `CDI`) with each file's sector and size; and the info and entry tables as numbers.
 * Discs and tracks go by number: it never prints a cue's or a file's own name, the volume label or the album id.
 */
import { execFileSync } from 'node:child_process'
import { closeSync, openSync, readdirSync, readSync, statSync } from 'node:fs'
import { join } from 'node:path'

const RAW = 2352
const SAMPLE = 3000
const STANDARD = new Set(['VCD', 'SVCD', 'MPEGAV', 'MPEG2', 'SEGMENT', 'EXT', 'CDI', 'KARAOKE', 'CDDA'])

interface Reader {
  /** Files under the root, as paths relative to it, at most two levels deep. */
  files(): { path: string; size: number }[]
  read(path: string, offset: number, length: number): Uint8Array
}

function localReader(root: string): Reader {
  return {
    files: () => {
      const out: { path: string; size: number }[] = []
      for (const name of readdirSync(root)) {
        const st = statSync(join(root, name))
        if (st.isFile()) out.push({ path: name, size: st.size })
        else if (st.isDirectory()) {
          for (const inner of readdirSync(join(root, name))) {
            const s = statSync(join(root, name, inner))
            if (s.isFile()) out.push({ path: `${name}/${inner}`, size: s.size })
          }
        }
      }
      return out
    },
    read: (path, offset, length) => {
      const fd = openSync(join(root, path), 'r')
      try {
        const out = new Uint8Array(length)
        return out.subarray(0, readSync(fd, out, 0, length, offset))
      } finally {
        closeSync(fd)
      }
    },
  }
}

function sshReader(host: string, root: string): Reader {
  const quote = (s: string): string => `'${s.replaceAll("'", `'\\''`)}'`
  const run = (command: string): Buffer =>
    execFileSync('ssh', ['-o', 'BatchMode=yes', host, command], { maxBuffer: 64 * 1024 * 1024 })
  return {
    files: () =>
      run(`cd ${quote(root)} && find . -maxdepth 2 -type f -printf '%s\\t%P\\n'`)
        .toString()
        .split('\n')
        .filter(Boolean)
        .map((line) => ({ size: Number(line.slice(0, line.indexOf('\t'))), path: line.slice(line.indexOf('\t') + 1) })),
    read: (path, offset, length) =>
      new Uint8Array(
        run(`dd if=${quote(`${root}/${path}`)} bs=1M iflag=skip_bytes,count_bytes skip=${offset} count=${length} status=none`),
      ),
  }
}

const u16be = (b: Uint8Array, o: number): number => (b[o]! << 8) | b[o + 1]!
const u32le = (b: Uint8Array, o: number): number => (b[o]! | (b[o + 1]! << 8) | (b[o + 2]! << 16) | (b[o + 3]! << 24)) >>> 0
const bcd = (v: number): number => (v >> 4) * 10 + (v & 15)
const ascii = (b: Uint8Array): string => String.fromCharCode(...b)

interface Track {
  number: number
  file: string
  mode: string
  index0: number | null
  index1: number
}

function parseCue(text: string): Track[] {
  const tracks: Track[] = []
  let file = ''
  for (const line of text.split(/\r?\n/)) {
    const f = /^\s*FILE\s+"(.+)"\s+\S+\s*$/.exec(line) ?? /^\s*FILE\s+(\S+)\s+\S+\s*$/.exec(line)
    if (f) file = f[1]!
    const t = /^\s*TRACK\s+(\d+)\s+(\S+)/.exec(line)
    if (t) tracks.push({ number: Number(t[1]), file, mode: t[2]!, index0: null, index1: 0 })
    const i = /^\s*INDEX\s+(\d+)\s+(\d+):(\d+):(\d+)/.exec(line)
    const last = tracks.at(-1)
    if (i && last) {
      const sectors = (Number(i[2]) * 60 + Number(i[3])) * 75 + Number(i[4])
      if (Number(i[1]) === 0) last.index0 = sectors
      else if (Number(i[1]) === 1) last.index1 = sectors
    }
  }
  return tracks
}

/** The pack clock of an MPEG-1 (`0010` marker) or MPEG-2 (`01`) pack header, in 90 kHz ticks; null for neither. */
function packClock(p: Uint8Array): { clock: number; mpeg: 1 | 2; muxRate: number } | null {
  if (p[0] !== 0 || p[1] !== 0 || p[2] !== 1 || p[3] !== 0xba) return null
  if (p[4]! >> 4 === 2) {
    const clock = ((p[4]! >> 1) & 7) * 2 ** 30 + ((p[5]! << 22) | ((p[6]! >> 1) << 15) | (p[7]! << 7) | (p[8]! >> 1))
    return { clock, mpeg: 1, muxRate: (((p[9]! & 0x7f) << 15) | (p[10]! << 7) | (p[11]! >> 1)) * 400 }
  }
  if (p[4]! >> 6 === 1) {
    const clock =
      ((p[4]! >> 3) & 7) * 2 ** 30 +
      (((p[4]! & 3) << 28) | (p[5]! << 20) | ((p[6]! >> 3) << 15) | ((p[6]! & 3) << 13) | (p[7]! << 5) | (p[8]! >> 3))
    return { clock, mpeg: 2, muxRate: ((p[10]! << 14) | (p[11]! << 6) | (p[12]! >> 2)) * 400 }
  }
  return null
}

/** The stream ids of one pack's packets, walking the packet lengths. */
function streamIds(p: Uint8Array, mpeg: 1 | 2): number[] {
  const ids: number[] = []
  let at = mpeg === 1 ? 12 : 14 + (p[13]! & 7)
  while (at + 6 <= p.length && p[at] === 0 && p[at + 1] === 0 && p[at + 2] === 1) {
    const id = p[at + 3]!
    if (id === 0xb9) break
    ids.push(id)
    at += 6 + u16be(p, at + 4)
  }
  return ids
}

function find(haystack: Uint8Array, needle: number[], from = 0): number {
  outer: for (let i = from; i + needle.length <= haystack.length; i++) {
    for (let j = 0; j < needle.length; j++) if (haystack[i + j] !== needle[j]) continue outer
    return i
  }
  return -1
}

function probeTrack(reader: Reader, path: string, size: number, track: Track, raw: boolean): void {
  const sectorSize = raw ? RAW : 2336
  const dataAt = raw ? 24 : 8
  const subAt = raw ? 16 : 0
  const sectors = Math.floor(size / sectorSize)
  console.log(`  track ${track.number}: ${track.mode}, ${sectors} sectors in its file, index 0 ${track.index0 ?? 'none'}, index 1 ${track.index1}`)
  const stretch = (from: number, count: number, label: string): { first: [number, number] | null; last: [number, number] | null } => {
    const bytes = reader.read(path, from * sectorSize, count * sectorSize)
    const kinds = new Map<string, number>()
    const ids = new Map<number, number>()
    let first: [number, number] | null = null
    let last: [number, number] | null = null
    let mpeg = 0
    let muxRate = 0
    let video = ''
    let audio = ''
    for (let i = 0; i + sectorSize <= bytes.length; i++) {
      const s = bytes.subarray(i * sectorSize, (i + 1) * sectorSize)
      if (s.length < sectorSize) break
      const key = `submode ${s[subAt + 2]!.toString(16).padStart(2, '0')} coding ${s[subAt + 3]!.toString(16).padStart(2, '0')}`
      kinds.set(key, (kinds.get(key) ?? 0) + 1)
      const form2 = (s[subAt + 2]! & 0x20) !== 0
      const data = s.subarray(dataAt, dataAt + (form2 ? 2324 : 2048))
      const pack = packClock(data)
      if (!pack) continue
      mpeg = pack.mpeg
      muxRate = pack.muxRate
      first ??= [from + i, pack.clock]
      last = [from + i, pack.clock]
      for (const id of streamIds(data, pack.mpeg)) ids.set(id, (ids.get(id) ?? 0) + 1)
      if (!video) {
        const k = find(data, [0, 0, 1, 0xb3])
        if (k >= 0 && k + 12 <= data.length) {
          const q = data.subarray(k + 4)
          video = `${(q[0]! << 4) | (q[1]! >> 4)}x${((q[1]! & 15) << 8) | q[2]!}, aspect code ${q[3]! >> 4}, rate code ${q[3]! & 15}, ${(((q[4]! << 10) | (q[5]! << 2) | (q[6]! >> 6)) * 400)} bit/s`
        }
      }
      if (!audio) {
        const k = find(data, [0, 0, 1, 0xc0])
        if (k >= 0) {
          for (let j = k + 6; j + 4 <= Math.min(data.length, k + 40); j++) {
            if (data[j] === 0xff && (data[j + 1]! & 0xf0) === 0xf0) {
              const h = data.subarray(j, j + 4)
              audio = `header ${Buffer.from(h).toString('hex')}: version bit ${(h[1]! >> 3) & 1}, layer code ${(h[1]! >> 1) & 3}, bit rate index ${h[2]! >> 4}, sample rate index ${(h[2]! >> 2) & 3}, mode ${h[3]! >> 6}`
              break
            }
          }
        }
      }
    }
    const list = [...kinds].map(([k, n]) => `${k}: ${n}`).join('; ')
    console.log(`    ${label}: ${list}`)
    if (first) {
      console.log(
        `      packs MPEG-${mpeg}, mux rate ${muxRate} bit/s, stream ids ${[...ids].map(([id, n]) => `0x${id.toString(16)}: ${n}`).join(', ')}`,
      )
      if (video) console.log(`      video ${video}`)
      if (audio) console.log(`      audio ${audio}`)
    }
    return { first, last }
  }
  const head = stretch(0, Math.min(SAMPLE, sectors), 'start')
  const tail = sectors > SAMPLE ? stretch(sectors - SAMPLE, SAMPLE, 'end') : head
  if (head.first && tail.last && tail.last[0] > head.first[0]) {
    const span = tail.last[0] - head.first[0]
    const seconds = (tail.last[1] - head.first[1]) / 90_000
    console.log(
      `    first pack at sector ${head.first[0]} (clock ${head.first[1]}), last at ${tail.last[0]}: ${span} sectors in ${seconds.toFixed(3)} s, ${(span / seconds).toFixed(4)} sectors per second; by 75 per second the end is off by ${(seconds - span / 75).toFixed(3)} s`,
    )
  }
  // the pack clock against the sector count at ten points across the track
  if (head.first && sectors > 20 * SAMPLE) {
    let worst = 0
    for (let n = 1; n <= 9; n++) {
      const at = Math.floor((sectors * n) / 10)
      const bytes = reader.read(path, at * sectorSize, 40 * sectorSize)
      for (let i = 0; (i + 1) * sectorSize <= bytes.length; i++) {
        const s = bytes.subarray(i * sectorSize, (i + 1) * sectorSize)
        const pack = packClock(s.subarray(dataAt))
        if (!pack) continue
        const off = (pack.clock - head.first[1]) / 90_000 - (at + i - head.first[0]) / 75
        worst = Math.abs(off) > Math.abs(worst) ? off : worst
        break
      }
    }
    console.log(`    the pack clock against 75 sectors per second at nine points: furthest ${worst.toFixed(4)} s`)
  }
}

function probeVolume(reader: Reader, path: string, raw: boolean, tracks: Track[]): void {
  const sectorSize = raw ? RAW : 2336
  const dataAt = raw ? 24 : 8
  const sector = (n: number): Uint8Array => reader.read(path, n * sectorSize + dataAt, 2048)
  const pvd = sector(16)
  if (ascii(pvd.subarray(1, 6)) !== 'CD001') {
    console.log('  no ISO 9660 volume at sector 16 of track 1')
    return
  }
  console.log(`  volume: descriptor type ${pvd[0]}, system "${ascii(pvd.subarray(8, 40)).trim()}", ${u32le(pvd, 80)} sectors, block ${pvd[128]! | (pvd[129]! << 8)}`)
  const found = new Map<string, { lba: number; size: number }>()
  const walk = (lba: number, size: number, dir: string, depth: number): void => {
    for (let s = 0; s * 2048 < size; s++) {
      const block = sector(lba + s)
      for (let at = 0; at < 2048; ) {
        const length = block[at]!
        if (length === 0) break
        const record = block.subarray(at, at + length)
        const nameLength = record[32]!
        const name = ascii(record.subarray(33, 33 + nameLength)).replace(/;\d+$/, '')
        const isDir = (record[25]! & 2) !== 0
        const system = record.subarray(33 + nameLength + (nameLength % 2 === 0 ? 1 : 0))
        if (nameLength > 1 || record[33]! > 1) {
          const standard = depth === 0 ? STANDARD.has(name) : true
          if (standard) {
            const full = dir ? `${dir}/${name}` : name
            if (!isDir) found.set(full, { lba: u32le(record, 2), size: u32le(record, 10) })
            console.log(`    ${full}${isDir ? '/' : ''}: sector ${u32le(record, 2)}, ${u32le(record, 10)} bytes, system use ${Buffer.from(system).toString('hex')}`)
            if (isDir && depth < 2) walk(u32le(record, 2), u32le(record, 10), full, depth + 1)
          } else if (depth === 0) {
            console.log(`    (a ${isDir ? 'folder' : 'file'} outside the standard folders, not named)`)
          }
        }
        at += length
      }
    }
  }
  walk(u32le(pvd, 158), u32le(pvd, 166), '', 0)
  for (const name of ['VCD/INFO.VCD', 'SVCD/INFO.SVD']) {
    const file = found.get(name)
    if (!file) continue
    const b = sector(file.lba)
    console.log(
      `  ${name}: id "${ascii(b.subarray(0, 8))}", version ${b[8]}, profile ${b[9]}, volume ${u16be(b, 28)} of ${u16be(b, 26)}, bytes 30-55 ${Buffer.from(b.subarray(30, 56)).toString('hex')} (album id at 10-25 not printed)`,
    )
  }
  for (const name of ['VCD/ENTRIES.VCD', 'SVCD/ENTRIES.SVD']) {
    const file = found.get(name)
    if (!file) continue
    const b = sector(file.lba)
    const count = u16be(b, 10)
    console.log(`  ${name}: id "${ascii(b.subarray(0, 8))}", version ${b[8]}, byte 9 ${b[9]}, ${count} entries`)
    for (let i = 0; i < count; i++) {
      const e = b.subarray(12 + 4 * i, 16 + 4 * i)
      const lba = (bcd(e[1]!) * 60 + bcd(e[2]!)) * 75 + bcd(e[3]!) - 150
      console.log(`    track ${bcd(e[0]!)} at ${bcd(e[1]!)}:${bcd(e[2]!)}:${bcd(e[3]!)} (disc sector ${lba})`)
    }
  }
  // where each AVSEQ file starts, to set against the tracks' files
  const starts = [...found].filter(([name]) => /^(MPEGAV|MPEG2)\/AVSEQ/.test(name)).map(([name, f]) => `${name} at ${f.lba}`)
  if (starts.length > 0) console.log(`  stream files: ${starts.join('; ')}`)
  let lba = 0
  for (const t of tracks) {
    console.log(`  track ${t.number} would start at disc sector ${lba + t.index1} if the files follow one another with nothing between`)
    lba += Math.floor(reader.files().find((f) => f.path.endsWith(t.file))!.size / sectorSize)
  }
}

function main(): void {
  const target = process.argv[2]
  if (!target) {
    console.error('usage: vcd-probe.ts <folder> | ssh:<host>:<folder>')
    process.exit(2)
  }
  const remote = /^ssh:([^:]+):(.+)$/.exec(target)
  const reader = remote ? sshReader(remote[1]!, remote[2]!) : localReader(target)
  const files = reader.files()
  const cues = files.filter((f) => /\.cue$/i.test(f.path)).sort((a, b) => a.path.localeCompare(b.path))
  cues.forEach((cue, n) => {
    console.log(`disc ${n + 1}`)
    const tracks = parseCue(new TextDecoder().decode(reader.read(cue.path, 0, cue.size)))
    const dir = cue.path.includes('/') ? cue.path.slice(0, cue.path.lastIndexOf('/') + 1) : ''
    const scoped: Reader = { files: () => files, read: reader.read }
    tracks.forEach((t) => {
      const file = files.find((f) => f.path === dir + t.file)
      if (!file) {
        console.log(`  track ${t.number}: its file is missing`)
        return
      }
      const raw = /2352/.test(t.mode)
      if (t.number === 1) probeVolume(scoped, file.path, raw, tracks.map((x) => ({ ...x, file: dir + x.file })))
      if (/^MODE2/.test(t.mode)) probeTrack(reader, file.path, file.size, t, raw)
      else console.log(`  track ${t.number}: ${t.mode}, not read`)
    })
  })
  if (cues.length === 0) console.log('no cue sheet found')
}

main()
