import { expect } from 'chai'
import { describe, it } from 'mocha'

import { makeMutex } from '../../src/common/utils'

describe('makeMutex', function () {
  it('runs one callback at a time, whenever a call arrives', async function () {
    // A release takes a few microtasks to reach the next in line, so try a
    // call at each point along the way:
    for (let microtasks = 0; microtasks < 10; ++microtasks) {
      const lock = makeMutex()
      let release = (): void => {}
      const gate = new Promise<void>(resolve => {
        release = resolve
      })
      const order: string[] = []
      let running = 0
      let mostRunning = 0
      const run = async (name: string): Promise<void> => {
        await lock(async () => {
          mostRunning = Math.max(mostRunning, ++running)
          order.push(name)
          await new Promise(resolve => setTimeout(resolve, 0))
          --running
        })
      }

      const first = lock(async () => await gate)
      const waiting = run('waiting')
      release()
      for (let i = 0; i < microtasks; ++i) await Promise.resolve()
      await Promise.all([first, waiting, run('late')])
      expect(mostRunning).equals(1)
      expect(order).deep.equals(['waiting', 'late'])
    }
  })

  it('goes on after a callback that fails', async function () {
    const lock = makeMutex()
    const failed = lock(async () => {
      throw new Error('no')
    }).catch((error: unknown) => String(error))
    const next = lock(async () => 'next')
    expect(await Promise.all([failed, next])).deep.equals(['Error: no', 'next'])
    expect(await lock(async () => 'later')).equals('later')
  })
})
