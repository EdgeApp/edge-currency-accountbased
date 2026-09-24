import { Disklet } from 'disklet'

export { makeMemoryPluginStore } from '../../cli/memoryPluginStore'

/**
 * A disklet that refuses writes, the way the core's `legacyDisklet` does: an
 * engine may read and delete its old files, never write one.
 */
export const makeReadOnlyDisklet = (disklet: Disklet): Disklet => ({
  delete: async path => await disklet.delete(path),
  getData: async path => await disklet.getData(path),
  getText: async path => await disklet.getText(path),
  list: async path => await disklet.list(path),
  setData: async () => {
    throw new Error("The wallet's local storage is read-only")
  },
  setText: async () => {
    throw new Error("The wallet's local storage is read-only")
  }
})
