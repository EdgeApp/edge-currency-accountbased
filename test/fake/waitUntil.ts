/** Waits for something a test cannot await, such as a server's side. */
export async function waitUntil(check: () => boolean): Promise<void> {
  const end = Date.now() + 5000
  while (!check()) {
    if (Date.now() > end) throw new Error(`Still waiting: ${String(check)}`)
    await new Promise(resolve => setTimeout(resolve, 1))
  }
}
