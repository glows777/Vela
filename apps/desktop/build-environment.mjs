import { fileURLToPath } from 'node:url'
import { builtCheckout } from '../../packages/vela/dist/shared/environment.js'

// Forge starts (including preview) pass command=serve, even though they
// bundle Node entry points. A release variable alone cannot promote them.
export function withEnvironment(config) {
  return ({ command, forgeConfig }) => {
    const release =
      command === 'build' &&
      forgeConfig &&
      process.env.VELA_DESKTOP_RELEASE === '1'
    const checkout = release
      ? null
      : builtCheckout(fileURLToPath(new URL('../..', import.meta.url)))
    return {
      ...config,
      define: { ...config.define, __VELA_CHECKOUT__: JSON.stringify(checkout) },
    }
  }
}
