import { expect, it } from 'vitest'
import { ragPreparationErrorMessage } from '../server/rag/errors'

it('tells the user how to migrate an older index', () => {
  expect(ragPreparationErrorMessage(new Error('RAG database schema is missing or unsupported. Run rag:migrate before searching.'))).toContain('rag:migrate')
})
