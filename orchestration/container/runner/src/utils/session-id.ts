export function isValidSessionId(sessionId: string): boolean {
  return sessionId.length <= 192
    && /^[A-Za-z0-9_-]{1,128}(?:~[A-Za-z0-9_-]{1,64})*$/.test(sessionId);
}
