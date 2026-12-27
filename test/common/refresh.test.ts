import { expect } from 'chai'
import { EdgeLog } from 'edge-core-js/types'
import { describe, it } from 'mocha'

import { makeEngineRefresh, runRefreshChecks } from '../../src/common/refresh'
import { makeRecordingLog } from '../fake/fakeLog'
import { BackoffTimer, holdBackoffTimers } from '../holdBackoffTimers'

const DEADLINE_WARNING = 'refresh still running after 30000 ms'
const FINISHED = /^refresh finished in \d+ ms$/

interface FakeEngine {
  engine: { engineOn: boolean; log: EdgeLog }
  infos: string[]
  warnings: string[]
}

function makeFakeEngine(): FakeEngine {
  const { log, infos, warnings } = makeRecordingLog()
  return { engine: { engineOn: true, log }, infos, warnings }
}

interface HeldTask {
  runs: Array<{ stopped: () => boolean; finish: () => void }>
  task: (stopped: () => boolean) => Promise<void>
}

/** A task that records each run and settles it only when the test says so. */
function makeHeldTask(): HeldTask {
  const runs: HeldTask['runs'] = []
  return {
    runs,
    task: async stopped => {
      await new Promise<void>(resolve => {
        runs.push({ stopped, finish: resolve })
      })
    }
  }
}

describe('runRefreshChecks', function () {
  it('names the check that failed and runs the others', async function () {
    const { log, warnings } = makeRecordingLog()
    let isChecked = false
    await runRefreshChecks(log, {
      checkNonce: async () => {
        throw new Error('server down')
      },
      checkBalance: async () => {
        isChecked = true
      }
    })
    expect(isChecked).equals(true)
    expect(warnings).deep.equals([
      'refresh error in checkNonce: Error: server down'
    ])
  })
})

describe('makeEngineRefresh', function () {
  let timer: BackoffTimer
  beforeEach(function () {
    timer = holdBackoffTimers()
  })
  afterEach(function () {
    timer.restore()
  })

  it('runs no refresh while the engine is off', async function () {
    const { engine, infos, warnings } = makeFakeEngine()
    engine.engineOn = false
    const { runs, task } = makeHeldTask()

    await makeEngineRefresh(engine, task)()

    expect(runs.length).equals(0)
    expect(infos).deep.equals([])
    expect(warnings).deep.equals([])
  })

  it('runs the task once for two refresh calls at once', async function () {
    const { engine, infos } = makeFakeEngine()
    const { runs, task } = makeHeldTask()
    const refresh = makeEngineRefresh(engine, task)

    const calls = [refresh(), refresh()]
    expect(runs.length).equals(1)
    runs[0].finish()
    await Promise.all(calls)

    expect(runs.length).equals(1)
    expect(infos.length).equals(1)
    expect(infos[0]).matches(FINISHED)
  })

  it('runs the task again once the first refresh ends', async function () {
    const { engine, infos } = makeFakeEngine()
    let runs = 0
    const refresh = makeEngineRefresh(engine, async () => {
      ++runs
    })

    await refresh()
    await refresh()

    expect(runs).equals(2)
    expect(infos.length).equals(2)
  })

  it('resolves and logs one warning when the refresh task throws', async function () {
    const { engine, warnings } = makeFakeEngine()
    await makeEngineRefresh(engine, () => {
      throw new Error('no address')
    })()
    expect(warnings).deep.equals(['refresh error: Error: no address'])
  })

  it('resolves and logs one warning when the refresh task rejects', async function () {
    const { engine, infos, warnings } = makeFakeEngine()
    await makeEngineRefresh(engine, async () => {
      throw new Error('server down')
    })()
    expect(warnings).deep.equals(['refresh error: Error: server down'])
    expect(infos.length).equals(1)

    // The deadline ended with the task:
    timer.fire(30000)
    expect(warnings.length).equals(1)
  })

  it('gives up on a refresh task that never settles, and the next call runs again', async function () {
    const { engine, infos, warnings } = makeFakeEngine()
    const { runs, task } = makeHeldTask()
    const refresh = makeEngineRefresh(engine, task)

    const first = refresh()
    expect(runs[0].stopped()).equals(false)
    timer.fire(30000)
    await first
    expect(runs[0].stopped()).equals(true)
    expect(warnings).deep.equals([DEADLINE_WARNING])

    const second = refresh()
    expect(runs.length).equals(2)
    expect(runs[1].stopped()).equals(false)
    expect(runs[0].stopped()).equals(true)
    runs[1].finish()
    await second
    expect(warnings).deep.equals([DEADLINE_WARNING])
    expect(infos.length).equals(1)
  })

  it('stops the refresh task once the engine is off', async function () {
    const { engine } = makeFakeEngine()
    const { runs, task } = makeHeldTask()

    const call = makeEngineRefresh(engine, task)()
    expect(runs[0].stopped()).equals(false)
    engine.engineOn = false
    expect(runs[0].stopped()).equals(true)
    runs[0].finish()
    await call
  })

  for (const outcome of ['resolves', 'rejects']) {
    it(`logs no second line when a refresh task ${outcome} after its deadline`, async function () {
      const { engine, infos, warnings } = makeFakeEngine()
      let settle = (): void => {}
      const call = makeEngineRefresh(engine, async () => {
        await new Promise<void>((resolve, reject) => {
          settle =
            outcome === 'resolves' ? resolve : () => reject(new Error('late'))
        })
      })()
      timer.fire(30000)
      await call

      settle()
      await new Promise(resolve => setTimeout(resolve, 0))
      expect(warnings).deep.equals([DEADLINE_WARNING])
      expect(infos).deep.equals([])
    })
  }
})
