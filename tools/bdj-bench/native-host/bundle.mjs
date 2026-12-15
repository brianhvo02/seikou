// SPDX-License-Identifier: LGPL-3.0-or-later
// Bundles a benchmark entry for the native host as run.sh needs it (ESM, no imports or exports left, import.meta.url
// defined): node tools/bdj-bench/native-host/bundle.mjs <entry> <out file> [link]. With `link`, the functions that
// build the C loop's tables and code when a class is linked or a method first runs (packages/bdj/src/jvm/native/
// tables.ts, code-check.ts) are timed: each is renamed in the bundle and wrapped by one of the same name that adds its
// time and calls to globalThis.__linkTimes (the wrapper's own cost included; a call inside another is counted in both).
import { readFile } from 'node:fs/promises';
import { build } from 'esbuild';

const [entry, outfile, mode] = process.argv.slice(2);
/** The functions timed with `link`, by the file that exports them. */
const TIMED = {
  'tables.ts': ['tableClassLinked', 'codeFor', 'tableLoneMethod', 'tableClassInitialised'],
  'code-check.ts': ['checkMethodCode'],
};

const linkTimes = {
  name: 'link-times',
  setup(b) {
    b.onLoad({ filter: /packages\/bdj\/src\/jvm\/native\/(tables|code-check)\.ts$/ }, async (args) => {
      let source = await readFile(args.path, 'utf8');
      const names = TIMED[args.path.split('/').pop()];
      for (const name of names) {
        const head = `export function ${name}(`;
        if (!source.includes(head)) throw new Error(`${args.path} has no ${head}`);
        source = source.replace(head, `function ${name}__timed(`);
        source += `
export function ${name}(...a: Parameters<typeof ${name}__timed>): ReturnType<typeof ${name}__timed> {
  const t0 = performance.now();
  try {
    return ${name}__timed(...a);
  } finally {
    const all = ((globalThis as { __linkTimes?: Record<string, { calls: number; ms: number }> }).__linkTimes ??= {});
    const e = (all['${name}'] ??= { calls: 0, ms: 0 });
    e.calls++;
    e.ms += performance.now() - t0;
  }
}
`;
      }
      return { contents: source, loader: 'ts' };
    });
  },
};

// the layout version of the layout.ts the bundle is built from, which the host compares with its C code's at start
const layout = await readFile(new URL('../../../packages/bdj/src/jvm/native/layout.ts', import.meta.url), 'utf8');
const version = /^export const LAYOUT_VERSION = 0x([0-9a-f]+);$/m.exec(layout)?.[1];
if (version === undefined) throw new Error('layout.ts has no LAYOUT_VERSION');

await build({
  entryPoints: [entry],
  bundle: true,
  format: 'esm',
  platform: 'neutral',
  mainFields: ['module', 'main'],
  define: { 'import.meta.url': '"file:///bundle.js"' },
  outfile,
  banner: { js: `// bdj-layout-version: ${version}` },
  logLevel: 'warning',
  plugins: mode === 'link' ? [linkTimes] : [],
});
