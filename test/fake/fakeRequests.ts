import { EdgeFetchFunction } from 'edge-core-js/types'

/** What a fake server knows about the requests of the one engine it serves. */
export interface FakeRequests {
  /** How many have no reply yet. */
  open: number
  /** How often `isEndlessRepeat` has seen each request. */
  repeats: Map<string, number>
  /** Every request that the server has no answer for, with the reason. */
  unexpected: string[]
}

export function makeFakeRequests(): FakeRequests {
  return { open: 0, repeats: new Map(), unexpected: [] }
}

/**
 * Counts a request as open until `answer` ends. If `answer` throws, this
 * records the request and the error, since an engine can swallow the error. The
 * error can also come from a bug in the script, so the record has its stack.
 */
export async function trackRequest<T>(
  requests: FakeRequests,
  request: string,
  answer: () => T | Promise<T>
): Promise<T> {
  ++requests.open
  try {
    return await answer()
  } catch (error) {
    const reason = error instanceof Error ? error.stack : String(error)
    requests.unexpected.push(`${request}: ${reason}`)
    throw new Error(
      `The fake server has no answer for ${request}: ${String(error)}`
    )
  } finally {
    --requests.open
  }
}

/** As `trackRequest`, where an empty reply also means that there is none. */
export async function answerRequest<T>(
  requests: FakeRequests,
  request: string,
  answer: () => T | Promise<T>
): Promise<NonNullable<T>> {
  return await trackRequest(requests, request, async () => {
    const reply = await answer()
    if (reply == null) throw new Error('The script gives no reply')
    return reply
  })
}

/** More than any test needs. */
const MAX_REPEATS = 50

/**
 * Some engines repeat a history request with no pause and no end if they cannot
 * read its reply, so that not even Mocha's timeout would run:
 * https://github.com/EdgeApp/edge-currency-accountbased/issues/1187
 *
 * The server awaits this before such a reply. It gives the timeout a turn. Once
 * the engine has sent the same request too often, it also records the request
 * and returns true, and the server ends the loop with an empty page.
 */
export async function isEndlessRepeat(
  requests: FakeRequests,
  request: string
): Promise<boolean> {
  await new Promise(resolve => setImmediate(resolve))
  const count = (requests.repeats.get(request) ?? 0) + 1
  requests.repeats.set(request, count)
  if (count <= MAX_REPEATS) return false
  requests.unexpected.push(
    `${request}: Sent ${count} times, so the engine may not be able to read the reply`
  )
  return true
}

/**
 * Makes a server wait before it answers the requests that `isHeld` picks. They
 * do not count as open while they wait.
 */
export function holdRequests(
  server: { fetch: EdgeFetchFunction },
  isHeld: (uri: string, body: string) => boolean
): { isHolding: () => boolean; release: () => void } {
  const { fetch } = server
  let holding = false
  let release = (): void => {}
  const released = new Promise<void>(resolve => {
    release = resolve
  })
  server.fetch = async (uri, opts) => {
    if (isHeld(uri, String(opts?.body ?? ''))) {
      holding = true
      await released
    }
    return await fetch(uri, opts)
  }
  return { isHolding: () => holding, release }
}

export function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body))
}
