// Packs a disc folder into one file the app can bundle: a JSON index line, then the files' bytes.
// node js/pack.mjs <disc dir> <out file> [--max-bytes-per-file N]
import { readdirSync, statSync, openSync, readSync, closeSync, writeFileSync, appendFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
const [dir, out, streamsArg] = process.argv.slice(2);
// --streams 00000=230,00007=80: megabytes kept of those clips, none of any other clip
const streams = streamsArg ? new Map(streamsArg.replace('--streams=', '').split(',').map((s) => { const [n, mb] = s.split('='); return [n, Number(mb) * 1e6]; })) : null;
const cap = (p) => { const m = /STREAM\/(\d+)\.m2ts$/i.exec(p); return m && streams ? (streams.get(m[1]) ?? 0) : Infinity; };
const files = [];
const walk = (d) => { for (const n of readdirSync(d).sort()) { if (n.startsWith('.')) continue; const p = join(d, n); if (statSync(p).isDirectory()) walk(p); else files.push(p); } };
walk(dir);
const index = files.map((p) => ({ path: relative(dir, p).split(sep).join('/'), size: statSync(p).size, kept: Math.min(statSync(p).size, cap(p.split(sep).join('/'))) }));
const head = Buffer.from(JSON.stringify(index) + '\n');
writeFileSync(out, head);
for (let i = 0; i < files.length; i++) {
  const fd = openSync(files[i], 'r'); let at = 0;
  while (at < index[i].kept) { const b = Buffer.alloc(Math.min(8 << 20, index[i].kept - at)); readSync(fd, b, 0, b.length, at); appendFileSync(out, b); at += b.length; }
  closeSync(fd);
}
console.log(out, files.length, 'files', (statSync(out).size / 1e6).toFixed(1), 'MB');
