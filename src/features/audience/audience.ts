export type AddContactResult = 'added' | 'skipped' | 'failed'

/**
 * Resend audience sync has been removed (Resend integration dropped).
 * Kept as a no-op so waitlist flow and callers don't break; always 'skipped'.
 */
export async function addContactTo(
  _client: unknown,
  audienceId: string | null,
  _email: string,
): Promise<AddContactResult> {
  if (!_client || !audienceId) return 'skipped'
  return 'skipped'
}

/** Env-bound wrapper: no Resend client is ever built, so this always skips. */
export async function addContact(_email: string): Promise<AddContactResult> {
  return 'skipped'
}
