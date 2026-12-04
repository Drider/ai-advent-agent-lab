export type HybridChunk = { chunkId: string; contentHash: string; text: string }
export type HybridCandidate<T extends HybridChunk = HybridChunk> = {
  chunk: T
  score: number
  vectorRank?: number
  lexicalRank?: number
  bm25Score?: number
  fusionScore: number
}

export function exactAnchors(query: string): string[] {
  const found = [...query.matchAll(/`([^`]+)`|"([^"]+)"|\b[A-Za-z][A-Za-z0-9]*(?:-[A-Za-z0-9]+)+\b|\b[A-Z][A-Z_]{2,}\b|\b[A-Za-z]+[A-Z][A-Za-z]*\b|\b\d+(?:\.\d+){2,}\b/gu)]
  return [...new Set(found.map(match => (match[1] ?? match[2] ?? match[0]!).trim()).filter(Boolean))]
}

export function buildLexicalQuery(query: string): string | null {
  const terms = [...query.matchAll(/[\p{L}\p{N}_]+/gu)].slice(0, 32).map(match => match[0]!)
  return terms.length ? terms.map(term => `"${term.replaceAll('"', '""')}"`).join(' OR ') : null
}

export function buildAnchoredLexicalQuery(anchors: string[]): string | null {
  const phrases = anchors.slice(0, 16).map(anchor => anchor.trim()).filter(Boolean)
  return phrases.length ? phrases.map(phrase => `"${phrase.replaceAll('"', '""')}"`).join(' AND ') : null
}

export function fuseCandidates<T extends HybridChunk>(
  vectors: Array<{ chunk: T; score: number }>,
  lexical: Array<{ chunk: T; bm25Score: number; score?: number }>,
  topK: number,
): HybridCandidate<T>[] {
  const candidates = new Map<string, HybridCandidate<T>>()
  vectors.forEach((item, index) => {
    candidates.set(item.chunk.chunkId, { ...item, vectorRank: index + 1, fusionScore: 1 / (61 + index) })
  })
  lexical.forEach((item, index) => {
    const previous = candidates.get(item.chunk.chunkId)
    candidates.set(item.chunk.chunkId, {
      chunk: item.chunk,
      score: previous?.score ?? item.score ?? -1,
      ...(previous?.vectorRank === undefined ? {} : { vectorRank: previous.vectorRank }),
      lexicalRank: index + 1,
      bm25Score: item.bm25Score,
      fusionScore: (previous?.fusionScore ?? 0) + 1 / (61 + index),
    })
  })
  const seen = new Set<string>()
  return [...candidates.values()]
    .sort((a, b) => b.fusionScore - a.fusionScore || a.chunk.chunkId.localeCompare(b.chunk.chunkId))
    .filter(candidate => seen.has(candidate.chunk.contentHash) ? false : (seen.add(candidate.chunk.contentHash), true))
    .slice(0, topK)
}

export function containsAnchor(text: string, anchor: string): boolean {
  const normalized = anchor.replace(/\s+/gu, ' ')
  const escaped = normalized.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&').replaceAll(' ', '\\s+')
  const isVersion = /^\d+(?:\.\d+){2,}$/u.test(anchor)
  const before = isVersion ? '[\\p{L}\\p{N}_.]' : '[\\p{L}\\p{N}_]'
  const after = isVersion ? '(?![\\p{L}\\p{N}_]|\\.\\d)' : '(?![\\p{L}\\p{N}_])'
  return new RegExp(`(?<!${before})${escaped}${after}`, 'u').test(text)
}

export function filterCandidates<T extends HybridChunk>(candidates: HybridCandidate<T>[], minSimilarity: number, anchors: string[], topK: number): HybridCandidate<T>[] {
  return candidates.filter(candidate =>
    anchors.length ? anchors.every(anchor => containsAnchor(candidate.chunk.text, anchor)) : candidate.score >= minSimilarity,
  ).slice(0, topK)
}
