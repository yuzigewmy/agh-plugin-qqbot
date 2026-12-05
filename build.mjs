import { build } from 'esbuild'
import { readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

const { version, agnes } = JSON.parse(await readFile(new URL('./package.json', import.meta.url), 'utf8'))
const manifest = JSON.parse(await readFile(new URL('./src/channel.json', import.meta.url), 'utf8'))
if (version !== manifest.version) throw new Error('Package and channel versions differ')
const icon = await readFile(new URL('./assets/qqbot.png', import.meta.url))
if (icon.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') throw new Error('Invalid PNG icon')
manifest.icon = 'data:image/png;base64,' + icon.toString('base64')
if (manifest.icon.length > 32768) throw new Error('Channel icon exceeds manifest budget')

await build({
  absWorkingDir: fileURLToPath(new URL('.', import.meta.url)),
  entryPoints: ['src/index.ts'],
  outfile: 'dist/index.mjs',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node24',
  external: Object.keys(agnes.hostProvidedExternals),
  plugins: [{
    name: 'channel-icon',
    setup(builder) {
      builder.onLoad({ filter: /[\\/]src[\\/]channel\.json$/ }, () => ({
        contents: JSON.stringify(manifest),
        loader: 'json',
      }))
    },
  }],
})
await writeFile(
  new URL('./dist/build-info.json', import.meta.url),
  JSON.stringify({ version, node: process.version, apiRange: agnes.plugins[0].apiRange }, null, 2) + '\n',
)
