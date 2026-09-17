import {
  EdgePluginStore,
  EdgeTableSpec,
  EdgeTxDatabase,
  makeMemoryTxDatabase
} from 'edge-core-js'
import { base64 } from 'rfc4648'

/**
 * An in-memory `EdgePluginStore`, the shape the core hands a plugin as
 * `pluginDatabase`. It lasts as long as the process.
 *
 * Plugin options are built synchronously and a memory database opens
 * asynchronously, so every call waits for it.
 */
export const makeMemoryPluginStore = (): EdgePluginStore => {
  const database: Promise<EdgeTxDatabase> = makeMemoryTxDatabase({
    walletId: base64.stringify(new Uint8Array(32)),
    pluginId: 'plugin'
  })
  const out: EdgePluginStore = {
    async defineTables(spec: EdgeTableSpec) {
      const db = await database
      await db.defineTables(spec)
      for (const table of Object.keys(spec.tables)) out[table] = db[table]
    },
    getRows: async requests => await (await database).getRows(requests),
    putRows: async writes => await (await database).putRows(writes),
    putRowsIfAbsent: async writes =>
      await (await database).putRowsIfAbsent(writes),
    removeRows: async removals => await (await database).removeRows(removals),
    findRows: async (table, query) =>
      await (await database).findRows(table, query),
    batchWrite: async ops => await (await database).batchWrite(ops),
    runSql: async (strings, ...values) =>
      await (await database).runSql(strings, ...values)
  }
  return out
}
