import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { expect, it } from 'vitest'
import type * as Tencent from '../src/tencent.js'

it('loads the external Tencent connector with a legacy CommonJS dependency through the AGH importer', async () => {
  const require = createRequire(import.meta.url)
  const runtimeEntry = require.resolve('@agnes/plugin-runtime/channel-contract')
  // prepareSdk links the runtime to the Harness checkout. Use its patched Jiti dependency.
  const host = resolve(dirname(runtimeEntry), '../../host-extensions/package.json')
  const hostRequire = createRequire(host)
  const { createJiti } = hostRequire('jiti') as {
    createJiti(path: string, options: Record<string, boolean>): { import(path: string): Promise<unknown> }
  }

  const directory = await mkdtemp(join(tmpdir(), 'agh-qq-connector-'))
  const abort = new AbortController()
  try {
    const source = join(directory, 'tencent.ts')
    const connector = join(directory, 'node_modules/@tencent-connect/qqbot-connector')
    const legacy = join(directory, 'node_modules/terminal-fixture')
    const qr = 'https://q.qq.com/qqbot/fixture'
    await Promise.all([
      copyFile(new URL('../src/tencent.ts', import.meta.url), source),
      mkdir(join(connector, 'dist/cjs'), { recursive: true }),
      mkdir(join(connector, 'dist/esm'), { recursive: true }),
      mkdir(legacy, { recursive: true }),
    ])
    await Promise.all([
      writeFile(join(connector, 'package.json'), JSON.stringify({
        name: '@tencent-connect/qqbot-connector',
        version: '1.2.0',
        type: 'module',
        exports: { '.': { require: './dist/cjs/index.js', import: './dist/esm/index.js' } },
      })),
      writeFile(join(connector, 'dist/cjs/index.js'), 'module.exports = {}'),
      writeFile(join(connector, 'dist/esm/index.js'), `
        import marker from 'terminal-fixture'
        export function startQrConnect(callbacks) {
          if (marker.charCodeAt(0) !== 27) throw new Error('Incorrect CommonJS export')
          callbacks.onQrDisplayed(${JSON.stringify(qr)})
          return () => {}
        }
      `),
      // qrcode-terminal publishes this octal escape as ordinary non-strict CommonJS.
      writeFile(join(legacy, 'index.js'), String.raw`module.exports = '\033[0m'`),
    ])

    const jiti = createJiti(host, {
      moduleCache: false,
      fsCache: false,
      tryNative: false,
      forceTranspile: true,
      interopDefault: true,
      tsconfigPaths: false,
    })
    const { startTencentQr } = await jiti.import(source) as Pick<typeof Tencent, 'startTencentQr'>
    const observed = await new Promise<string>((resolve, reject) => {
      startTencentQr({
        signal: abort.signal,
        onQr: resolve,
        onExpired() {},
        onSuccess() {},
        onFailure: reject,
      })
    })
    expect(observed).toBe(qr)
  } finally {
    abort.abort()
    await rm(directory, { recursive: true, force: true })
  }
})
