import { build } from 'esbuild'
import { readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

const { version, agnes } = JSON.parse(await readFile(new URL('./package.json', import.meta.url), 'utf8'))
const manifest = JSON.parse(await readFile(new URL('./src/channel.json', import.meta.url), 'utf8'))
if (version !== manifest.version) throw new Error('Package and channel versions differ')

await build({
  absWorkingDir: fileURLToPath(new URL('.', import.meta.url)),
  entryPoints: ['src/index.ts'],
  outfile: 'dist/index.mjs',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node24',
  external: Object.keys(agnes.hostProvidedExternals),
})
await writeFile(
  new URL('./dist/build-info.json', import.meta.url),
  JSON.stringify({ version, node: process.version, apiRange: agnes.plugins[0].apiRange }, null, 2) + '\n',
)
