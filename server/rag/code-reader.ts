import ts from 'typescript'
import { CODE_PARSER_VERSION, lineNumberAt, lineStarts, makeSnapshot, normalizeText } from './snapshot.ts'
import type { CorpusSource, DocumentSnapshot, OffsetRange, SourceSpan, StructureSpan } from './types.ts'

const FUNCTION_KINDS = new Set([
  ts.SyntaxKind.FunctionDeclaration,
  ts.SyntaxKind.FunctionExpression,
  ts.SyntaxKind.ArrowFunction,
  ts.SyntaxKind.MethodDeclaration,
  ts.SyntaxKind.Constructor,
  ts.SyntaxKind.GetAccessor,
  ts.SyntaxKind.SetAccessor,
])

type ParsedCode = { references: StructureSpan[]; units: OffsetRange[]; parseErrors: number }

function nameOf(node: ts.Node): string | undefined {
  const namedNode = node as ts.NamedDeclaration
  if (namedNode.name && ts.isIdentifier(namedNode.name)) return namedNode.name.text
  if (ts.isVariableDeclaration(node.parent) && ts.isIdentifier(node.parent.name)) return node.parent.name.text
  if (ts.isPropertyAssignment(node.parent) && (ts.isIdentifier(node.parent.name) || ts.isStringLiteral(node.parent.name))) {
    return node.parent.name.text
  }
  return undefined
}

function parseCode(text: string, fileName: string): ParsedCode {
  const extension = fileName.split('.').at(-1)?.toLowerCase()
  const scriptKind = extension === 'tsx' ? ts.ScriptKind.TSX
    : ['mjs', 'js', 'jsx'].includes(extension ?? '') ? ts.ScriptKind.JS : ts.ScriptKind.TS
  const file = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, scriptKind)
  const references: StructureSpan[] = []
  const visit = (node: ts.Node) => {
    if (FUNCTION_KINDS.has(node.kind)) {
      const start = node.getStart(file)
      const body = (node as ts.FunctionLikeDeclarationBase).body
      const signatureEnd = body ? body.getStart(file) : node.getEnd()
      references.push({
        start,
        end: node.getEnd(),
        kind: 'function',
        ...(nameOf(node) ? { label: nameOf(node) } : {}),
        signatureEnd,
        method: 'parsed',
      })
    }
    if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
      const start = node.getStart(file)
      references.push({ start, end: node.getEnd(), kind: 'code_block', label: nameOf(node), method: 'parsed' })
    }
    ts.forEachChild(node, visit)
  }
  visit(file)

  const units: OffsetRange[] = []
  for (const statement of file.statements) {
    if (ts.isClassDeclaration(statement) || ts.isClassExpression(statement)) {
      const start = statement.getStart(file)
      let position = start
      const firstMember = statement.members[0]
      if (firstMember) {
        const memberStart = firstMember.getStart(file)
        if (memberStart > position) units.push({ start: position, end: memberStart })
        position = memberStart
      }
      for (const member of statement.members) {
        const memberStart = member.getStart(file)
        if (memberStart > position) units.push({ start: position, end: memberStart })
        const end = member.getEnd()
        units.push({ start: memberStart, end })
        position = end
      }
      if (statement.getEnd() > position) units.push({ start: position, end: statement.getEnd() })
    } else {
      units.push({ start: statement.getStart(file), end: statement.getEnd() })
    }
  }
  const parseDiagnostics = (file as ts.SourceFile & { parseDiagnostics?: readonly ts.Diagnostic[] }).parseDiagnostics ?? []
  return { references, units, parseErrors: parseDiagnostics.length }
}

export function analyzeCodeFragment(text: string, offset = 0, language = 'ts'): { references: StructureSpan[]; parseErrors: number } {
  const parsed = parseCode(text, `fragment.${language}`)
  return {
    parseErrors: parsed.parseErrors,
    references: parsed.references.map(reference => ({
      ...reference,
      start: reference.start + offset,
      end: reference.end + offset,
      ...(reference.signatureEnd === undefined ? {} : { signatureEnd: reference.signatureEnd + offset }),
    })),
  }
}

export function readCode(bytes: Uint8Array, source: CorpusSource): DocumentSnapshot {
  const text = normalizeText(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  const parsed = parseCode(text, source.path)
  const starts = lineStarts(text)
  const sourceSpans: SourceSpan[] = [{
    start: 0,
    end: text.length,
    lineStart: 1,
    lineEnd: Math.max(1, lineNumberAt(starts, Math.max(0, text.length - 1))),
  }]
  const diagnostics = [] as DocumentSnapshot['diagnostics']
  if (!parsed.references.some(reference => reference.kind === 'function')) {
    diagnostics.push({ code: 'NO_FUNCTIONS', message: 'No function-like syntax was recognized in this file.' })
  }
  if (parsed.parseErrors > 0) {
    diagnostics.push({ code: 'CODE_SYNTAX_ERRORS', message: `TypeScript parser reported ${parsed.parseErrors} syntax error${parsed.parseErrors === 1 ? '' : 's'}; function boundary metrics are partial.` })
  }
  return makeSnapshot({
    source,
    sourceBytes: bytes,
    text,
    parserVersion: CODE_PARSER_VERSION,
    references: parsed.references,
    units: parsed.units,
    sourceSpans,
    diagnostics,
    analysisCoverage: {
      function: parsed.parseErrors > 0 ? 'partial' : 'complete',
      code_block: parsed.parseErrors > 0 ? 'partial' : 'complete',
      sentence: 'not_evaluated', table: 'not_evaluated', list: 'not_evaluated',
    },
  })
}

export function codeLineRange(text: string, range: OffsetRange): { lineStart: number; lineEnd: number } {
  const starts = lineStarts(text)
  return {
    lineStart: lineNumberAt(starts, range.start),
    lineEnd: lineNumberAt(starts, Math.max(range.start, range.end - 1)),
  }
}
