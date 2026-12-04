export type AnswerGroup = { source: string; quotes: string[] }
export type AnswerSpan = { source: string; start: number; end: number }
export type IndexedChunkRange = { chunkId: string; source: string; start: number; end: number }

export function resolveAnswerGroups(groups: AnswerGroup[], documents: Map<string, string>): AnswerSpan[][] {
  if (groups.length === 0) throw new Error('Benchmark question needs an answer group.')
  return groups.map((group) => {
    const text = documents.get(group.source)
    if (text === undefined || group.quotes.length === 0) throw new Error(`Missing benchmark source or quotes: ${group.source}`)
    return group.quotes.map((quote) => {
      const start = text.indexOf(quote)
      if (!quote || start < 0 || text.indexOf(quote, start + 1) >= 0) throw new Error(`Answer quote must occur exactly once in ${group.source}: ${quote}`)
      return { source: group.source, start, end: start + quote.length }
    })
  })
}

function related(chunk: IndexedChunkRange, groups: AnswerSpan[][]): boolean {
  return groups.some(group => group.some(span => chunk.source === span.source && chunk.start < span.end && chunk.end > span.start))
}

function covers(span: AnswerSpan, chunks: IndexedChunkRange[]): boolean {
  const relevant = chunks.filter(chunk => chunk.source === span.source && chunk.start < span.end && chunk.end > span.start)
    .sort((a, b) => a.start - b.start)
  let end = span.start
  for (const chunk of relevant) {
    if (chunk.start > end) return false
    end = Math.max(end, chunk.end)
    if (end >= span.end) return true
  }
  return false
}

export function assessEvidence(ids: string[], chunksById: Map<string, IndexedChunkRange>, groups: AnswerSpan[][]): {
  firstRelevantRank: number | null
  fullyCovered: boolean
  noiseCount: number
  relatedCount: number
  noiseChars: number
  totalChars: number
} {
  const chunks = ids.map((id) => {
    const chunk = chunksById.get(id)
    if (!chunk) throw new Error(`Unknown benchmark chunk: ${id}`)
    return chunk
  })
  const first = chunks.findIndex(chunk => related(chunk, groups))
  const relatedChunks = chunks.filter(chunk => related(chunk, groups))
  const noiseChunks = chunks.filter(chunk => !related(chunk, groups))
  return {
    firstRelevantRank: first < 0 ? null : first + 1,
    fullyCovered: groups.some(group => group.every(span => covers(span, chunks))),
    relatedCount: relatedChunks.length,
    noiseCount: noiseChunks.length,
    noiseChars: noiseChunks.reduce((sum, chunk) => sum + chunk.end - chunk.start, 0),
    totalChars: chunks.reduce((sum, chunk) => sum + chunk.end - chunk.start, 0),
  }
}
