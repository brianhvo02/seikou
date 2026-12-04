// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * Measures an HD DVD's files for `packages/hddvd/FORMAT.md`.
 *
 *   npx tsx scripts/hddvd-probe.ts <disc dir>
 *   npx tsx scripts/hddvd-probe.ts ssh:<host>:<disc dir>
 *
 * For each time map it prints the header, the entry count, and the sums of the entries' sizes and
 * durations against the EVO's length; for each EVO, the stream ids in its first and last packs,
 * the first navigation pack, and the first and last video timestamps. Clips are numbered in name
 * order: it prints numbers only, never a file's name or anything from the playlist.
 */
import { execFileSync } from 'node:child_process'
import { closeSync, openSync, readdirSync, readSync, statSync } from 'node:fs'
import { join } from 'node:path'

const PACK = 2048
const SAMPLE_PACKS = 2000

interface Reader {
  list(dir: string): string[]
  size(path: string): number
  read(path: string, offset: number, length: number): Uint8Array
}

function localReader(root: string): Reader {
  return {
    list: (dir) => readdirSync(join(root, dir)),
    size: (path) => statSync(join(root, path)).size,
    read: (path, offset, length) => {
      const fd = openSync(join(root, path), 'r')
      try {
        const out = new Uint8Array(length)
        const n = readSync(fd, out, 0, length, offset)
        return out.subarray(0, n)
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
    list: (dir) => run(`ls -1 ${quote(`${root}/${dir}`)}`).toString().split('\n').filter(Boolean),
    size: (path) => Number(run(`stat -c %s ${quote(`${root}/${path}`)}`).toString().trim()),
    read: (path, offset, length) =>
      new Uint8Array(
        run(
          `dd if=${quote(`${root}/${path}`)} bs=1M iflag=skip_bytes,count_bytes skip=${offset} count=${length} status=none`,
        ),
      ),
  }
}

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex').replace(/(.{8})/g, '$1 ').trim()
const u16 = (b: Uint8Array, o: number): number => (b[o]! << 8) | b[o + 1]!
const u32 = (b: Uint8Array, o: number): number => ((b[o]! << 24) | (b[o + 1]! << 16) | (b[o + 2]! << 8) | b[o + 3]!) >>> 0

function timestamp(b: Uint8Array, o: number): number {
  return ((b[o]! >> 1) & 7) * 2 ** 30 + ((b[o + 1]! << 22) | ((b[o + 2]! >> 1) << 15) | (b[o + 3]! << 7) | (b[o + 4]! >> 1))
}

interface Packet {
  id: number
  subId: number | null
  pts: number | null
  payload: Uint8Array
}

/** The PES packets of one pack. */
function packets(pack: Uint8Array): Packet[] {
  const out: Packet[] = []
  if (u32(pack, 0) !== 0x000001ba) return out
  let o = 14 + (pack[13]! & 7)
  while (o + 6 <= PACK && pack[o] === 0 && pack[o + 1] === 0 && pack[o + 2] === 1) {
    const id = pack[o + 3]!
    const body = pack.subarray(o + 6, o + 6 + u16(pack, o + 4))
    o += 6 + body.length
    if (id === 0xbb || id === 0xbe || id === 0xbf) {
      out.push({ id, subId: id === 0xbf ? body[0]! : null, pts: null, payload: body })
      continue
    }
    const flags = body[1]!
    const payload = body.subarray(3 + body[2]!)
    const pts = flags & 0x80 ? timestamp(body, 3) : null
    let subId: number | null = null
    if (id === 0xbd) subId = payload[0]!
    if (id === 0xfd && flags & 1) {
      let e = 3 + (flags & 0x80 ? 5 : 0) + (flags & 0x40 ? 5 : 0) + (flags & 0x20 ? 6 : 0) + (flags & 0x10 ? 3 : 0)
      e += (flags & 0x08 ? 1 : 0) + (flags & 0x04 ? 1 : 0) + (flags & 0x02 ? 2 : 0)
      const ext = body[e++]!
      if (ext & 0x80) e += 16
      if (ext & 0x40) e += 1 + body[e]!
      if (ext & 0x20) e += 2
      if (ext & 0x10) e += 2
      if (ext & 0x01) subId = body[e + 1]! & 0x7f
    }
    out.push({ id, subId, pts, payload })
  }
  return out
}

function sample(label: string, bytes: Uint8Array, showNav: boolean): void {
  const seen = new Map<string, { count: number; first: string; firstPts: number | null; lastPts: number | null }>()
  let nav = showNav
  for (let p = 0; p + PACK <= bytes.length; p += PACK) {
    const list = packets(bytes.subarray(p, p + PACK))
    if (nav && list[0]?.id === 0xbb) {
      nav = false
      for (const packet of list) {
        if (packet.id !== 0xbf) continue
        let end = packet.payload.length
        while (end > 0 && packet.payload[end - 1] === 0) end--
        console.log(`    nav packet sub ${packet.subId} length ${packet.payload.length}: ${hex(packet.payload.subarray(0, Math.min(end, 64)))}`)
      }
    }
    for (const packet of list) {
      const key = packet.id.toString(16) + (packet.subId === null ? '' : `/${packet.subId.toString(16)}`)
      const entry = seen.get(key) ?? { count: 0, first: hex(packet.payload.subarray(0, 16)), firstPts: null, lastPts: null }
      entry.count++
      if (packet.pts !== null) {
        entry.firstPts ??= packet.pts
        entry.lastPts = packet.pts
      }
      seen.set(key, entry)
    }
  }
  for (const [key, entry] of [...seen].sort()) {
    const data = key.startsWith('bb') || key.startsWith('be') || key.startsWith('bf') ? '' : ` first bytes ${entry.first}`
    console.log(`    ${label} ${key}: ${entry.count} packets, pts ${entry.firstPts}..${entry.lastPts}${data}`)
  }
}

function probe(reader: Reader): void {
  const dir = reader.list('.').find((name) => name.toUpperCase() === 'HVDVD_TS')
  if (!dir) throw new Error('no HVDVD_TS')
  const names = reader.list(dir).sort()
  const maps = names.filter((name) => /\.MAP$/i.test(name))
  maps.forEach((mapName, index) => {
    const map = reader.read(`${dir}/${mapName}`, 0, reader.size(`${dir}/${mapName}`))
    const evoName = names.find((name) => name.toUpperCase() === mapName.toUpperCase().replace(/\.MAP$/, '.EVO'))
    console.log(`clip ${index + 1}: map ${map.length} bytes, same-named EVO ${evoName ? 'yes' : 'no'}`)
    console.log(`  header 00: ${hex(map.subarray(0, 0x48))}`)
    console.log(`  header 70: ${hex(map.subarray(0x70, 0x90))}`)
    console.log(`  header 180: ${hex(map.subarray(0x180, 0x1a0))}`)
    const start = u32(map, 0x180)
    const count = u16(map, 0x186)
    let packs = 0
    let fields = 0
    const durations = new Map<number, number>()
    for (let i = 0; i < count; i++) {
      const entry = u32(map, start + 4 * i)
      packs += entry & 0x1fff
      const duration = (entry >>> 13) & 0xff
      fields += duration
      durations.set(duration, (durations.get(duration) ?? 0) + 1)
    }
    const after = map.subarray(start + 4 * count)
    console.log(`  entries ${count} from ${start}, sizes sum ${packs} packs, durations sum ${fields}, non-zero bytes after the entries ${after.filter((b) => b !== 0).length}`)
    console.log(`  durations: ${[...durations].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([d, n]) => `${d}×${n}`).join(' ')}`)
    if (!evoName) return
    const size = reader.size(`${dir}/${evoName}`)
    console.log(`  EVO ${size / PACK} packs (${size % PACK === 0 ? 'whole' : 'NOT whole'}), sizes ${packs === size / PACK ? 'match' : 'DIFFER'}`)
    const length = Math.min(size, SAMPLE_PACKS * PACK)
    sample('head', reader.read(`${dir}/${evoName}`, 0, length), true)
    if (size > length) sample('tail', reader.read(`${dir}/${evoName}`, size - length, length), false)
  })
}

const target = process.argv[2]
if (!target) {
  console.error('usage: hddvd-probe <disc dir | ssh:<host>:<disc dir>>')
  process.exit(2)
}
const remote = /^ssh:([^:]+):(.+)$/.exec(target)
probe(remote ? sshReader(remote[1]!, remote[2]!) : localReader(target))
