import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import Database from 'better-sqlite3'
import { openRagRepository } from '../server/rag/repository'
import { createRagFixture, fixtureBuildId, fixtureProfile } from './rag-fixture'
import { buildAnchoredLexicalQuery } from '../server/rag/hybrid'

let temporary: string | undefined
afterEach(async () => { if (temporary) await rm(temporary, { recursive: true, force: true }) })

it('migrates the existing index and finds exact error text in the selected build', async () => {
  temporary = await mkdtemp(join(tmpdir(), 'rag-lexical-'))
  const path = join(temporary, 'index.sqlite')
  createRagFixture(path, true)
  const repository = openRagRepository(path)
  const build = repository.findReadyBuild({ strategy: 'structure', endpoint: fixtureProfile.endpoint, model: fixtureProfile.model, inputVersion: 'chunk-text-v1' })!
  expect(build.buildId).toBe(fixtureBuildId)
  const hits = repository.searchLexical(build.buildId, '"cron" AND "must" AND "contain" AND "five" AND "fields"', 5)
  expect(hits[0]?.chunkId).toBe('error-chunk')
  expect(repository.searchLexical('wrong-build', '"cron"', 5)).toEqual([])
  repository.close()
  const db = new Database(path, { readonly: true })
  expect(db.pragma('user_version', { simple: true })).toBe(2)
  db.close()
})

it('keeps an exact phrase above many same-word decoys', () => {
  const db = new Database(':memory:')
  db.exec('CREATE VIRTUAL TABLE phrases USING fts5(text)')
  const insert = db.prepare('INSERT INTO phrases(text) VALUES (?)')
  for (let index = 0; index < 20; index += 1) insert.run('fields five contain must cron')
  insert.run('cron must contain five fields in a longer source paragraph')
  const query = buildAnchoredLexicalQuery(['cron must contain five fields'])!
  const matches = db.prepare('SELECT text FROM phrases WHERE phrases MATCH ? ORDER BY rank LIMIT 20').all(query) as Array<{ text: string }>
  expect(matches.map(row => row.text)).toEqual(['cron must contain five fields in a longer source paragraph'])
  db.close()
})
