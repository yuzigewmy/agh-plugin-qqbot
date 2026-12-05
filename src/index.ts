import type { PluginContextFacets } from '@agnes/plugin-runtime'
import type { ChannelConfiguration, ChannelProvider } from '@agnes/plugin-runtime/channel-contract'
import { QQBotAdapter } from './adapter.js'
import manifest from './channel.json' with { type: 'json' }
import { beginPairing } from './pairing.js'

export const qqbotProvider: ChannelProvider = {
  id: manifest.id,
  version: manifest.version,
  manifest: manifest as ChannelProvider['manifest'],
  async startAuth(input) {
    if (input.mode !== 'qr') throw new Error('QQ Bot requires QR authorization')
    return beginPairing(input.signal, { log: input.log })
  },
  credentialAccountKey({ appId }) {
    return appId || undefined
  },
  create() {
    return new QQBotAdapter(qqbotProvider.manifest)
  },
}

export const main = {
  inject: ['profileRuntime', 'services', 'providers'],
  apply(ctx: Pick<PluginContextFacets, 'profileRuntime'>, config: Partial<ChannelConfiguration> = {}) {
    if (!ctx.profileRuntime.registerChannel) throw new Error('QQ Bot requires the AGH channel bridge')
    ctx.profileRuntime.registerChannel(qqbotProvider, { instances: config.instances ?? [] })
  },
}
