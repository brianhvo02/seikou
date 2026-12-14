// SPDX-License-Identifier: LGPL-3.0-or-later
// The Mac's side of reading a NAS disc in the spike: the app has no WebCrypto, so this pairs a device and hands the
// app a session token (good for an hour) at launch. The device's key stays in build/nas-device.json (gitignored).
//   npx tsx js/nas.mts pair <API base> <owner code>    npx tsx js/nas.mts token    npx tsx js/nas.mts base
//   npx tsx js/nas.mts discs [n]   (ids, sizes and counts only: a library's names are private)
import { webcrypto } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

const FILE = new URL('../build/nas-device.json', import.meta.url);
const post = (body: unknown): RequestInit => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const b64url = (b: ArrayBuffer): string => Buffer.from(b).toString('base64url');
const [cmd, ...rest] = process.argv.slice(2);

async function token(): Promise<{ base: string; token: string }> {
  const d = JSON.parse(readFileSync(FILE, 'utf8')) as { base: string; deviceId: string; jwk: webcrypto.JsonWebKey };
  const key = await webcrypto.subtle.importKey('jwk', d.jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const c = await fetch(`${d.base}session/challenge`, post({ deviceId: d.deviceId }));
  if (!c.ok) throw new Error(`challenge: HTTP ${c.status}`);
  const { challenge } = (await c.json()) as { challenge: string };
  const signature = await webcrypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, new TextEncoder().encode(challenge));
  const s = await fetch(`${d.base}session`, post({ deviceId: d.deviceId, challenge, signature: b64url(signature) }));
  if (!s.ok) throw new Error(`session: HTTP ${s.status}`);
  return { base: d.base, token: ((await s.json()) as { token: string }).token };
}

if (cmd === 'pair') {
  const [base, code] = rest as [string, string];
  const key = (await webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])) as webcrypto.CryptoKeyPair;
  const { kty, crv, x, y } = await webcrypto.subtle.exportKey('jwk', key.publicKey);
  const res = await fetch(`${base}pair/redeem`, post({ code: code.trim().toUpperCase(), deviceName: 'Apple TV spike', publicKeyJwk: { kty, crv, x, y } }));
  if (!res.ok) throw new Error(`pairing: HTTP ${res.status}`);
  const { deviceId } = (await res.json()) as { deviceId: string };
  writeFileSync(FILE, JSON.stringify({ base, deviceId, jwk: await webcrypto.subtle.exportKey('jwk', key.privateKey) }), { mode: 0o600 });
  console.log('paired');
} else if (cmd === 'token') {
  process.stdout.write((await token()).token);
} else if (cmd === 'base') {
  process.stdout.write((JSON.parse(readFileSync(FILE, 'utf8')) as { base: string }).base);
} else if (cmd === 'discs') {
  const { base, token: t } = await token();
  const get = async (p: string): Promise<any> => { const r = await fetch(base + p, { headers: { Authorization: `Bearer ${t}` } }); if (!r.ok) throw new Error(`${p.split('?')[0]}: HTTP ${r.status}`); return r.json(); };
  const want = Number(rest[0] ?? 12); let shown = 0;
  const walk = async (path: string): Promise<void> => {
    const l = await get(`library?path=${encodeURIComponent(path)}`);
    for (const d of l.discs ?? []) {
      if (shown >= want) return;
      let m: any; try { m = await get(`discs/${encodeURIComponent(d.id)}/manifest`); } catch { continue; }
      const clips = (m.files as Array<{ path: string; size: number }>).filter((f) => /STREAM\/\d+\.M2TS$/i.test(f.path)).sort((a, b) => b.size - a.size);
      const jars = m.files.filter((f: any) => /\.JAR$/i.test(f.path)).length;
      if (!clips.length) continue;
      if (process.env.FILES && Number(process.env.FILES) !== m.files.length) continue;
      if (process.env.JARS && !jars) continue;
      console.log(`${d.id}  ${m.files.length} files ${(m.files.reduce((n: number, f: any) => n + f.size, 0) / 1e9).toFixed(1)} GB  largest clip ${(clips[0]!.size / 1e9).toFixed(1)} GB (${clips[0]!.path.slice(-10, -5)})  clips ${clips.length}  jars ${jars}`);
      shown++;
    }
    for (const f of l.folders ?? []) { if (shown >= want) return; await walk(f.path ?? `${path}/${f.name}`); }
  };
  await walk('');
} else { console.error('pair | token | base | discs'); process.exit(1); }
