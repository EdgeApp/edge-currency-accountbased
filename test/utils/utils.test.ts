import { assert } from 'chai'
import { before, describe, it } from 'mocha'

import { asyncWaterfall } from '../../src/common/promiseUtils'
import { snooze, snoozeReject } from '../../src/common/utils'
import { useFakeTimers } from '../fakeTimers'

describe(`Utils testing`, function () {
  before('', function (done) {
    done()
  })

  it('Async Waterfall 1', async function () {
    const funcs = [
      async () => {
        await snooze(3000)
        return 1
      },
      async () => {
        await snooze(2000)
        return 2
      },
      async () => {
        await snooze(200)
        return 3
      }
    ]
    const result = await asyncWaterfall(funcs, 250)
    assert.equal(result, 3)
  })

  it('Async Waterfall 2', async function () {
    const funcs = [
      async () => {
        await snooze(3000)
        return 1
      },
      async () => {
        await snooze(400)
        return 2
      },
      async () => {
        await snoozeReject(1000)
        return 3
      }
    ]
    const result = await asyncWaterfall(funcs, 250)
    assert.equal(result, 2)
  })

  it('Async Waterfall 3', async function () {
    const funcs = [
      async () => {
        await snoozeReject(50)
        return 1
      },
      async () => {
        await snoozeReject(50)
        return 2
      },
      async () => {
        await snooze(200)
        return 3
      }
    ]
    const result = await asyncWaterfall(funcs, 250)
    assert.equal(result, 3)
  })

  it('Async Waterfall 4', async function () {
    const funcs = [
      async () => {
        await snoozeReject(50)
        return 1
      },
      async () => {
        await snoozeReject(50)
        return 2
      },
      async () => {
        await snooze(500)
        return 3
      }
    ]
    const result = await asyncWaterfall(funcs, 250)
    assert.equal(result, 3)
  })

  it('Async Waterfall keeps a slow first call when a later one fails', async function () {
    const funcs = [
      async () => {
        await snooze(500)
        return 1
      },
      async () => {
        await snoozeReject(50)
        return 2
      }
    ]
    const result = await asyncWaterfall(funcs, 300)
    assert.equal(result, 1)
  })

  it('Async Waterfall keeps a running later call when the first fails late', async function () {
    const funcs = [
      async () => {
        await snoozeReject(400)
        return 1
      },
      async () => {
        await snooze(300)
        return 2
      }
    ]
    const result = await asyncWaterfall(funcs, 300)
    assert.equal(result, 2)
  })

  it('Async Waterfall rejects with the last error when every call fails', async function () {
    const funcs = [
      async () => {
        await snooze(10)
        throw new Error('first')
      },
      async () => {
        await snooze(10)
        throw new Error('second')
      }
    ]
    const error = await asyncWaterfall(funcs, 300).then(
      () => undefined,
      (error: unknown) => error
    )
    assert.instanceOf(error, Error)
    assert.equal(error.message, 'second')
  })

  it('Async Waterfall gives a call that never settles one more stagger', async function () {
    const clock = useFakeTimers()
    try {
      const funcs = [
        async () => await new Promise<number>(() => {}),
        async () => {
          throw new Error('second')
        }
      ]
      const outcome: { error?: Error } = {}
      asyncWaterfall(funcs, 300).catch((error: Error) => {
        outcome.error = error
      })

      // The second call starts and fails at 300 ms; the first gets 300 more:
      await clock.advance(590)
      assert.equal(outcome.error, undefined)
      await clock.advance(20)
      assert.equal(outcome.error?.message, 'second')
    } finally {
      clock.restore()
    }
  })

  it('Async Waterfall waits out the last call once an earlier one fails', async function () {
    const clock = useFakeTimers()
    try {
      const funcs = [
        async () => {
          throw new Error('first')
        },
        async () => {
          await snooze(1000)
          return 2
        }
      ]
      const outcome: { result?: number } = {}
      asyncWaterfall(funcs, 300).then((result: number) => {
        outcome.result = result
      }, assert.fail)

      // Nothing is left to start and nothing failed after the second call
      // began, so no stagger limits it:
      await clock.advance(1010)
      assert.equal(outcome.result, 2)
    } finally {
      clock.restore()
    }
  })

  it('Async Waterfall waits out the last call when an earlier one fails after it starts', async function () {
    const clock = useFakeTimers()
    try {
      const funcs = [
        async () => {
          await snoozeReject(400)
          return 1
        },
        async () => {
          await snooze(2000)
          return 2
        }
      ]
      const outcome: { result?: number } = {}
      asyncWaterfall(funcs, 300).then((result: number) => {
        outcome.result = result
      }, assert.fail)

      // The first call fails at 400 ms, after the second began at 300 ms.
      // The second is the last to start, so no stagger limits it:
      await clock.advance(2310)
      assert.equal(outcome.result, 2)
    } finally {
      clock.restore()
    }
  })

  it('Async Waterfall resolves undefined for an empty list', async function () {
    const result = await asyncWaterfall([], 300)
    assert.isUndefined(result)
  })
})
