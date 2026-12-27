// Leave time for the outer test to close the socket and the held peer on failure.
export async function waitForImageTurn<T>(
  event: Promise<T>,
  description: string,
) {
  const timeout = Promise.withResolvers<never>()
  const timer = setTimeout(
    () => timeout.reject(Error(`Timed out waiting for ${description}`)),
    5000,
  )
  try {
    return await Promise.race([event, timeout.promise])
  } finally {
    clearTimeout(timer)
  }
}
