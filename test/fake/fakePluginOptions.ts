import { EdgeCorePluginOptions, makeFakeIo } from 'edge-core-js'

import { fakeLog } from './fakeLog'

const fakeIo = makeFakeIo()

/** Enough environment to construct any plugin in this repo. */
export const fakePluginOptions: EdgeCorePluginOptions = {
  infoPayload: {},
  initOptions: {},
  io: fakeIo,
  log: fakeLog,
  nativeIo: {
    'edge-currency-accountbased': {
      piratechain: {},
      zcash: {}
    },
    monero: {},
    // Mirrors a healthy native module: react-native-zano >=0.5.0 fails
    // closed at construction when the iOS side reports no document
    // directory, since that means the wallet directory could not be
    // created or excluded from device backups.
    zano: { documentDirectory: '/fake/documents' }
  },
  pluginDisklet: fakeIo.disklet
}
