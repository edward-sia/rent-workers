/** Never pass through a raw upstream message, response body or field value. */
export function safeFailure(cause: unknown): Error {
  const message = cause instanceof Error ? cause.message : '';
  const http = /^Airtable (?:fetch|create|update) \[\w+\]: (HTTP \d{3}):/.exec(message)?.[1];
  if (http) return Error(http);
  if (message.startsWith('Airtable schema mismatch')) return Error('Airtable schema mismatch');
  if (/timeout|aborted/i.test(message)) return Error('timeout');
  return Error('request failed');
}
