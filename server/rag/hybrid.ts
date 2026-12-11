export type HybridChunk = { chunkId: string; contentHash: string; text: string }
export type HybridCandidate<T extends HybridChunk = HybridChunk> = {
  chunk: T
  score: number
  vectorRank?: number
  lexicalRank?: number
  rewriteRank?: number
  bm25Score?: number
  fusionScore: number
  acceptedBy?: 'similarity' | 'lexical'
}

const RRF_RANK_CONSTANT = 20
const VECTOR_WEIGHT = 0.5
const LEXICAL_WEIGHT = 0.5
const REWRITTEN_QUERY_VECTOR_WEIGHT = 0.2
const LEXICAL_FALLBACK_MIN_SIMILARITY = 0.35
const LEXICAL_FALLBACK_MIN_COVERAGE = 0.6
const QUERY_STOP_WORDS = new Set([
  'а', 'без', 'бы', 'в', 'во', 'вот', 'все', 'для', 'до', 'же', 'за', 'и', 'из', 'или', 'к', 'как', 'когда', 'какая', 'какие', 'какой', 'ко', 'кто', 'ли', 'на', 'над', 'не', 'но', 'о', 'об', 'от', 'перед', 'по', 'под', 'после', 'почему', 'при', 'с', 'со', 'сколько', 'так', 'у', 'что', 'чтобы', 'это', 'этот', 'эта', 'эти',
  'a', 'an', 'and', 'are', 'as', 'at', 'by', 'does', 'for', 'from', 'how', 'if', 'in', 'is', 'it', 'of', 'on', 'or', 'the', 'to', 'what', 'when', 'where', 'which', 'who', 'why', 'with',
])

type CandidateAcceptance = 'similarity' | 'lexical'
type FilteredHybridCandidate<T extends HybridChunk = HybridChunk> = HybridCandidate<T> & { acceptedBy: CandidateAcceptance }

function retrievalTerms(value: string): string[] {
  return [...value.toLocaleLowerCase().replaceAll('ё', 'е').matchAll(/[\p{L}\p{N}_]+/gu)]
    .map(match => match[0]!)
    .filter(term => term.length >= 4 && !QUERY_STOP_WORDS.has(term))
}

function sharesTermRoot(queryTerm: string, chunkTerm: string): boolean {
  if (queryTerm === chunkTerm) return true
  return queryTerm.length >= 5 && chunkTerm.length >= 5 && queryTerm.slice(0, 5) === chunkTerm.slice(0, 5)
}

function queryTermCoverage(query: string, text: string): number {
  const queryTerms = retrievalTerms(query)
  if (queryTerms.length === 0) return 0
  const chunkTerms = retrievalTerms(text)
  const matched = queryTerms.filter(queryTerm => chunkTerms.some(chunkTerm => sharesTermRoot(queryTerm, chunkTerm)))
  return matched.length / queryTerms.length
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
  return phrases.length ? phrases.map(phrase => `"${phrase.replaceAll('"', '""')}"`).join(' OR ') : null
}

export function fuseCandidates<T extends HybridChunk>(
  vectors: Array<{ chunk: T; score: number }>,
  lexical: Array<{ chunk: T; bm25Score: number; score?: number }>,
  topK: number,
  options: { rewriteVectors?: Array<{ chunk: T; score: number }>; preserveVectorCount?: number } = {},
): HybridCandidate<T>[] {
  const candidates = new Map<string, HybridCandidate<T>>()
  const reciprocalRank = (rank: number, weight: number) => weight / (RRF_RANK_CONSTANT + rank)
  const vectorWeight = options.rewriteVectors?.length ? VECTOR_WEIGHT - REWRITTEN_QUERY_VECTOR_WEIGHT / 2 : VECTOR_WEIGHT
  const lexicalWeight = options.rewriteVectors?.length ? LEXICAL_WEIGHT - REWRITTEN_QUERY_VECTOR_WEIGHT / 2 : LEXICAL_WEIGHT
  const rewriteWeight = options.rewriteVectors?.length ? REWRITTEN_QUERY_VECTOR_WEIGHT : 0
  vectors.forEach((item, index) => {
    candidates.set(item.chunk.chunkId, { ...item, vectorRank: index + 1, fusionScore: reciprocalRank(index + 1, vectorWeight) })
  })
  lexical.forEach((item, index) => {
    const previous = candidates.get(item.chunk.chunkId)
    candidates.set(item.chunk.chunkId, {
      chunk: item.chunk,
      score: previous?.score ?? item.score ?? -1,
      ...(previous?.vectorRank === undefined ? {} : { vectorRank: previous.vectorRank }),
      ...(previous?.rewriteRank === undefined ? {} : { rewriteRank: previous.rewriteRank }),
      lexicalRank: index + 1,
      bm25Score: item.bm25Score,
      fusionScore: (previous?.fusionScore ?? 0) + reciprocalRank(index + 1, lexicalWeight),
    })
  })
  options.rewriteVectors?.forEach((item, index) => {
    const previous = candidates.get(item.chunk.chunkId)
    candidates.set(item.chunk.chunkId, {
      chunk: item.chunk,
      score: previous?.score ?? item.score,
      ...(previous?.vectorRank === undefined ? {} : { vectorRank: previous.vectorRank }),
      ...(previous?.lexicalRank === undefined ? {} : { lexicalRank: previous.lexicalRank }),
      ...(previous?.bm25Score === undefined ? {} : { bm25Score: previous.bm25Score }),
      rewriteRank: index + 1,
      fusionScore: (previous?.fusionScore ?? 0) + reciprocalRank(index + 1, rewriteWeight),
    })
  })
  const seen = new Set<string>()
  const ranked = [...candidates.values()]
    .sort((a, b) => b.fusionScore - a.fusionScore || a.chunk.chunkId.localeCompare(b.chunk.chunkId))
    .filter(candidate => seen.has(candidate.chunk.contentHash) ? false : (seen.add(candidate.chunk.contentHash), true))
  const preserve = Math.min(options.preserveVectorCount ?? 0, topK)
  if (!preserve) return ranked.slice(0, topK)
  const protectedContent = new Set<string>()
  const protectedVectors = vectors.slice(0, preserve).flatMap((item) => {
    const candidate = candidates.get(item.chunk.chunkId)
    if (!candidate || protectedContent.has(candidate.chunk.contentHash)) return []
    protectedContent.add(candidate.chunk.contentHash)
    return [candidate]
  })
  return [
    ...protectedVectors,
    ...ranked.filter(candidate => !protectedContent.has(candidate.chunk.contentHash)),
  ].slice(0, topK)
}

export function containsAnchor(text: string, anchor: string): boolean {
  const normalized = anchor.replace(/\s+/gu, ' ')
  const escaped = normalized.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&').replaceAll(' ', '\\s+')
  const isVersion = /^\d+(?:\.\d+){2,}$/u.test(anchor)
  const before = isVersion ? '[\\p{L}\\p{N}_.]' : '[\\p{L}\\p{N}_]'
  const after = isVersion ? '(?![\\p{L}\\p{N}_]|\\.\\d)' : '(?![\\p{L}\\p{N}_])'
  return new RegExp(`(?<!${before})${escaped}${after}`, 'u').test(text)
}

export function filterCandidates<T extends HybridChunk>(
  candidates: HybridCandidate<T>[],
  minSimilarity: number,
  topK: number,
  options: { query?: string; allowLexicalFallback?: boolean } = {},
): FilteredHybridCandidate<T>[] {
  const bySimilarity = candidates.filter(candidate => candidate.score >= minSimilarity).slice(0, topK)
  if (bySimilarity.length > 0) return bySimilarity.map(candidate => ({ ...candidate, acceptedBy: 'similarity' }))
  if (topK < 1 || !options.allowLexicalFallback || !options.query) return []

  const lexicalLeader = candidates.find(candidate => candidate.lexicalRank === 1
    && candidate.score >= LEXICAL_FALLBACK_MIN_SIMILARITY
    && queryTermCoverage(options.query!, candidate.chunk.text) >= LEXICAL_FALLBACK_MIN_COVERAGE)
  return lexicalLeader ? [{ ...lexicalLeader, acceptedBy: 'lexical' }] : []
}
