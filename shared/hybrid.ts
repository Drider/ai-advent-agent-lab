export function detectPotentialPrivateData(text: string): boolean {
  return /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/iu.test(text)
    || /(?:\+?7|8)[\s(.-]*(?:\d[\s).-]*){10,}/u.test(text)
    || /\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[A-Z0-9]{16})\b/u.test(text)
    || /(?:^|[^\p{L}\p{N}_])(?:password|passwd|пароль|токен|api[_ -]?key)\s*[:=]\s*\S{6,}/iu.test(text)
    || /\b\d{4}[ -]?\d{6}\b/u.test(text)
}
