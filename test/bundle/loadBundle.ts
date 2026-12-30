import { EdgeCorePluginOptions, EdgeCurrencyPlugin } from 'edge-core-js/types'
import fs from 'fs'
import path from 'path'
import vm from 'vm'

/** Where `npm run webpack` puts the bundle that the app loads. */
const BUNDLE_PATH = path.resolve(
  __dirname,
  '../../android/src/main/assets/edge-currency-accountbased'
)
const MAIN_SCRIPT = 'edge-currency-accountbased.js'

type CurrencyPluginFactory = (env: EdgeCorePluginOptions) => EdgeCurrencyPlugin

/** The few parts of a script element that webpack's chunk loader uses. */
interface FakeScript {
  src: string
  setAttribute: () => void
  onload?: (event: { type: string; target: FakeScript }) => void
  onerror?: (event: { type: string; target: FakeScript }) => void
}

/**
 * Loads the bundle as the core's web page does: one global scope, which the
 * main script and every chunk share, and script tags that load the chunks.
 * Node's own globals, such as `Buffer`, are there too, so a library that needs
 * one works here and fails in the app.
 */
export function loadBundle(): { [pluginId: string]: CurrencyPluginFactory } {
  if (!fs.existsSync(path.join(BUNDLE_PATH, MAIN_SCRIPT))) {
    throw new Error('There is no bundle to test. Run `npm run webpack` first.')
  }

  const runScript = (src: string): void => {
    const filename = path.join(BUNDLE_PATH, path.basename(src))
    vm.runInThisContext(fs.readFileSync(filename, 'utf8'), { filename })
  }

  const fakeDocument = {
    // Webpack works out each chunk's URL from this, and fails without it.
    // Only the file name counts, since `runScript` reads from the disk:
    currentScript: {
      src: `http://localhost/${MAIN_SCRIPT}`,
      tagName: 'SCRIPT'
    },
    createElement: (): FakeScript => ({ src: '', setAttribute() {} }),
    getElementsByTagName: () => [],
    head: {
      appendChild(script: FakeScript) {
        setTimeout(() => {
          try {
            runScript(script.src)
            script.onload?.({ type: 'load', target: script })
          } catch (error: unknown) {
            console.error(error)
            script.onerror?.({ type: 'error', target: script })
          }
        }, 0)
      }
    }
  }

  let plugins: { [pluginId: string]: CurrencyPluginFactory } | undefined
  Object.assign(globalThis, {
    addEdgeCorePlugins(newPlugins: typeof plugins) {
      plugins = newPlugins
    },
    document: fakeDocument,
    location: new URL('http://localhost/'),
    self: globalThis,
    window: globalThis
  })
  runScript(MAIN_SCRIPT)

  if (plugins == null) throw new Error('The bundle added no plugins')
  return plugins
}
