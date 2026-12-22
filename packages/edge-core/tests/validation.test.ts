import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it, vi } from 'vitest'

import { appendWalBatch } from '../src/buffer.js'
import { getIndexMeta, saveIndexMeta } from '../src/registry.js'
import { handleRequest } from '../src/router.js'
import { bufferUpsert, createIndex, getStatus, importDocuments, rebuildIndex, runSearch } from '../src/service.js'
import { shardForDoc, shardIndexId } from '../src/shards.js'
import { NoopShardCache } from '../src/storage.js'
import type { BufferOp } from '../src/types.js'
import { makeRequest } from './helpers/http-request.js'
import { MemoryObjectStorage } from './helpers/memory-storage.js'

const cache = new NoopShardCache()
const schema = { title: 'string', embedding: 'vector[2]', place: 'geopoint' } as const

function send(storage: MemoryObjectStorage, method: string, path: string, body?: unknown) {
  return handleRequest({ storage, cache }, makeRequest(method, `/v1/indexes/${path}`, { body }))
}

async function searchIds(storage: MemoryObjectStorage, indexId: string, term = ''): Promise<string[]> {
  const { hits } = (await runSearch(storage, cache, indexId, { term })) as { hits: { id: string }[] }
  return hits.map(({ id }) => id).sort()
}

// Writes to the buffer directly, as versions that did not validate writes could do
async function bufferUnchecked(storage: MemoryObjectStorage, indexId: string, docs: Record<string, unknown>) {
  const ts = new Date().toISOString()
  const ops = Object.entries(docs).map(([id, doc]) => ({ op: 'upsert', id, ts, doc }) as BufferOp)
  const { head } = await appendWalBatch(storage, indexId, ops)
  const meta = await getIndexMeta(storage, indexId)
  await saveIndexMeta(storage, { ...meta, pendingOps: head.pendingOps })
}

describe('write validation', () => {
  it.each([
    ['a wrong type', { title: 5 }],
    ['a null value', { title: null }],
    ['a vector of the wrong size', { embedding: [1] }],
    ['a null vector', { embedding: null }],
    ['a null geopoint', { place: null }],
    ['a body that is not an object', ['title']]
  ])('refuses %s with a 400 on every write route', async (_, doc) => {
    const storage = new MemoryObjectStorage()
    await createIndex(storage, { name: 'i', schema })
    await bufferUpsert(storage, 'i', 'good', { title: 'good' })

    const responses = [
      await send(storage, 'PUT', 'i/documents/bad', doc),
      await send(storage, 'POST', 'i/documents', { id: 'bad', document: doc }),
      await send(storage, 'POST', 'i/documents/batch', {
        operations: [
          { op: 'upsert', id: 'other', doc: { title: 'other' } },
          { op: 'upsert', id: 'bad', doc }
        ]
      })
    ]

    for (const { status, body } of responses) {
      assert.equal(status, 400)
      assert.equal((body as { error: { code: string } }).error.code, 'BAD_REQUEST')
    }
    assert.equal((await getStatus(storage, 'i')).pendingOps, 1)
    assert.deepEqual(await searchIds(storage, 'i'), ['good'])
  })

  it('refuses a missing document or an ID that is not a string', async () => {
    const storage = new MemoryObjectStorage()
    await createIndex(storage, { name: 'i', schema })

    for (const body of [{ id: 'a' }, { document: { title: 'a' } }, { id: 5, document: { title: 'a' } }]) {
      assert.equal((await send(storage, 'POST', 'i/documents', body)).status, 400)
    }
  })

  it('does not write any shard when a batch has an invalid document', async () => {
    const storage = new MemoryObjectStorage()
    await createIndex(storage, { name: 'g', schema, shards: 2 })
    const operations = Array.from({ length: 10 }, (_, i) => ({
      op: 'upsert',
      id: `d${i}`,
      doc: { title: 'x' as unknown }
    }))
    operations[9]!.doc.title = 5

    assert.equal((await send(storage, 'POST', 'g/documents/batch', { operations })).status, 400)
    assert.equal((await getStatus(storage, 'g')).pendingOps, 0)
  })

  it('keeps accepting undeclared properties', async () => {
    const storage = new MemoryObjectStorage()
    await createIndex(storage, { name: 'i', schema })
    await createIndex(storage, { name: 'schemaless' })

    assert.equal((await send(storage, 'PUT', 'i/documents/a', { title: 'a', extra: 5 })).status, 202)
    assert.equal((await send(storage, 'PUT', 'schemaless/documents/a', { anything: 5 })).status, 202)
  })
})

describe('document IDs', () => {
  it('uses the ID of the URL over the one in the body', async () => {
    const storage = new MemoryObjectStorage()
    await createIndex(storage, { name: 'i', schema })

    await send(storage, 'PUT', 'i/documents/x', { id: 'y', title: 'first' })
    await send(storage, 'PUT', 'i/documents/y', { title: 'second' })
    assert.deepEqual(await searchIds(storage, 'i'), ['x', 'y'])

    await rebuildIndex(storage, 'i')
    assert.deepEqual(await searchIds(storage, 'i'), ['x', 'y'])
  })

  it('uses the given ID over the one in the document on import', async () => {
    const storage = new MemoryObjectStorage()
    await createIndex(storage, { name: 'i', schema })

    await importDocuments(storage, 'i', [
      { id: 'x', doc: { id: 'y', title: 'first' } },
      { id: 'y', doc: { title: 'second' } }
    ])
    assert.deepEqual(await searchIds(storage, 'i'), ['x', 'y'])
  })
})

describe('recovery of buffers with invalid documents', () => {
  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('skips and reports them, keeping the previous version', async () => {
    const storage = new MemoryObjectStorage()
    await createIndex(storage, { name: 'i', schema })
    await importDocuments(storage, 'i', [{ id: 'a', doc: { title: 'original' } }])
    await bufferUnchecked(storage, 'i', { a: { title: 5 }, bad: { title: 5 }, good: { title: 'good' } })

    assert.deepEqual(await searchIds(storage, 'i'), ['a', 'good'])
    assert.deepEqual(await searchIds(storage, 'i', 'original'), ['a'])

    const { status, body } = await send(storage, 'POST', 'i/rebuild')
    assert.equal(status, 202)
    const { skippedDocuments } = body as { skippedDocuments: { indexId: string; id: string; reason: string }[] }
    assert.deepEqual(
      skippedDocuments.map(({ indexId, id }) => [indexId, id]),
      [
        ['i', 'a'],
        ['i', 'bad']
      ]
    )
    assert.match(skippedDocuments[0]!.reason, /"title"/)
    assert.equal(vi.mocked(console.warn).mock.calls.length, 2)

    assert.deepEqual(await searchIds(storage, 'i', 'original'), ['a'])
    const meta = await getIndexMeta(storage, 'i')
    assert.equal(meta.documents, 2)
    assert.equal(meta.pendingOps, 0)
    assert.ok(!('skippedDocuments' in meta))

    assert.ok(!('skippedDocuments' in ((await send(storage, 'POST', 'i/rebuild')).body as object)))
  })

  it('reports the skipped documents of every shard', async () => {
    const storage = new MemoryObjectStorage()
    await createIndex(storage, { name: 'g', schema, shards: 2 })
    const shardId = shardIndexId('g', shardForDoc('bad', 2))
    await bufferUnchecked(storage, shardId, { bad: { title: 5 } })

    const result = await rebuildIndex(storage, 'g')
    assert.deepEqual(
      result.skippedDocuments!.map(({ indexId, id }) => [indexId, id]),
      [[shardId, 'bad']]
    )
  })
})
