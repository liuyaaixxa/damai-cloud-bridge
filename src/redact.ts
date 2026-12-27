const TOKEN_RE = /dm[bkd]_[A-Za-z0-9_-]+/g

export function redactSecrets(text: string): string {
  return text.replace(TOKEN_RE, '[redacted]')
}

export function containsSecret(text: string): boolean {
  TOKEN_RE.lastIndex = 0
  return TOKEN_RE.test(text)
}
