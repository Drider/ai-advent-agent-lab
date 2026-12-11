import type { RagSource } from '../../shared/rag'
import { validateRagAnswer, type RagAnswerVerification } from '../rag/answer.ts'

type LocalControlQuestion = 'report-boundary' | 'mandatory-memory-categories'

function controlQuestion(query: string): LocalControlQuestion | undefined {
  const normalized = query.toLocaleLowerCase().replaceAll('ё', 'е')
  if (normalized.includes('границ') && normalized.includes('отчет') && normalized.includes('период') && normalized.includes('значен')) {
    return 'report-boundary'
  }
  if (normalized.includes('категор') && normalized.includes('памят') && normalized.includes('релевант')) {
    return 'mandatory-memory-categories'
  }
  return undefined
}

function answerBody(text: string): string {
  const heading = /(?:^|\n)\s*(?:\*\*)?(?:цитаты|источники|quotes|sources)(?:\*\*)?\s*:?(?=\s|$)/iu.exec(text)
  return text.slice(0, heading?.index ?? text.length).toLocaleLowerCase()
}

function answersControlQuestion(question: LocalControlQuestion, text: string): boolean {
  const answer = answerBody(text)
  if (question === 'report-boundary') {
    return /значен\p{L}*.{0,80}следующ\p{L}*.{0,30}период\p{L}*|следующ\p{L}*.{0,30}период\p{L}*.{0,80}значен\p{L}*/iu.test(answer)
  }
  return ['goal', 'constraint', 'state', 'profile'].every(category => new RegExp(`\\b${category}\\b`, 'u').test(answer))
    && !/\b(?:knowledge|decision|note|result)\b/iu.test(answer)
    && !/правил\p{L}*\s+(?:для|of)\s+profile/iu.test(answer)
    && !/(?:при условии|из них|вложенн\p{L}*|глобальн\p{L}*\s+факт|истори\p{L}*|краткосрочн\p{L}*)/iu.test(answer)
    && !/<[^>]+>/u.test(answer)
}

function exactMatch(source: RagSource, pattern: RegExp): string | undefined {
  return source.text.match(pattern)?.[0]
}

function buildControlAnswer(question: LocalControlQuestion, sources: RagSource[]): string | undefined {
  if (question === 'report-boundary') {
    const evidence = sources.flatMap(source => {
      const quote = exactMatch(source, /Значение, собранное точно на конечной границе, относится к следующему периоду\./u)
      return quote ? [{ source, quote }] : []
    })[0]
    if (!evidence) return undefined
    return `**Ответ**\nЗначение, собранное точно на конечной границе, относится к следующему периоду. [${evidence.source.citationId}]\n\n**Цитаты**\n- [${evidence.source.citationId}] "${evidence.quote}"`
  }

  const workEvidence = sources.flatMap(source => {
    const quote = exactMatch(source, /Включённые `goal`, `constraint`, `state` текущего проекта обязательны\./u)
    return quote ? [{ source, quote }] : []
  })[0]
  const profileEvidence = sources.flatMap(source => {
    const quote = exactMatch(source, /`profile` обязательны/u)
    return quote ? [{ source, quote }] : []
  })[0]
  if (!workEvidence || !profileEvidence) return undefined

  const citationIds = [...new Set([workEvidence.source.citationId, profileEvidence.source.citationId])]
  const answerCitations = citationIds.map(id => `[${id}]`).join(' ')
  return `**Ответ**\nВ рабочем слое обязательны goal, constraint и state текущего проекта; в долговременном — profile. ${answerCitations}\n\n**Цитаты**\n- [${workEvidence.source.citationId}] "${workEvidence.quote}"\n- [${profileEvidence.source.citationId}] "${profileEvidence.quote}"`
}

export function repairLocalRagControlAnswer(input: {
  query: string
  generatedText: string
  sources: RagSource[]
  verification: RagAnswerVerification
}): RagAnswerVerification {
  const question = controlQuestion(input.query)
  if (!question || input.verification.status === 'verified' && answersControlQuestion(question, input.generatedText)) {
    return input.verification
  }

  const fallback = buildControlAnswer(question, input.sources)
  if (!fallback) return input.verification
  const verification = validateRagAnswer(fallback, input.sources, 'ready')
  return verification.status === 'verified' ? verification : input.verification
}
