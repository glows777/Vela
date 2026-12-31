/**
 * Shared OAuth credential rotation detection and verification-failure reporting
 * for core `daemon/settings-service.ts` and Desktop `main/settings/models-direct*.ts`.
 */

type CredentialLike =
  | { type: 'api_key'; key: string }
  | { type: 'oauth'; access: string; refresh: string; expires: number }

/**
 * Returns `checked` when both credentials are OAuth credentials and verification
 * rotated either the access or refresh token; otherwise returns `undefined`.
 */
export function detectRotatedOAuth<T extends CredentialLike>(
  stored: T | undefined,
  checked: T | undefined,
): T | undefined {
  if (stored?.type !== 'oauth' || checked?.type !== 'oauth') return undefined
  return checked.access === stored.access && checked.refresh === stored.refresh
    ? undefined
    : checked
}

/**
 * Persists any rotated OAuth credential that happened during a failed model
 * verification probe and throws a normalized user-facing Error.
 */
export async function rethrowModelVerifyFailure<
  T extends CredentialLike,
>(params: {
  error: unknown
  keyProvided: boolean
  stored: T | undefined
  checked: T | undefined
  saveRotated: (rotated: T) => Promise<unknown>
}): Promise<never> {
  const kept = params.keyProvided
    ? undefined
    : detectRotatedOAuth(params.stored, params.checked)
  if (kept) {
    await params.saveRotated(kept)
  }
  const { error } = params
  if (
    error instanceof Error &&
    (error.name === 'TimeoutError' || error.name === 'AbortError')
  ) {
    throw new Error(
      kept
        ? 'The provider did not answer within a minute. The renewed sign-in was saved.'
        : 'The provider did not answer within a minute',
    )
  }
  const message = error instanceof Error ? error.message : String(error)
  throw new Error(kept ? `${message}. The renewed sign-in was saved.` : message)
}
