import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it, vi } from 'vitest'

import { appendWalBatch } from '../src/buffer.js'
import { getIndexMeta, saveIndexMeta } from '../src/registry.js'
import { handleRequest } from '../src/router.js'
import {
  bufferDelete,
  bufferUpsert,
  createIndex,
  getStatus,
  importDocuments,
  rebuildIndex,
  runSearch
} from '../src/service.js'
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

describe('inferred schemas', () => {
  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  async function forgetInferredSchema(storage: MemoryObjectStorage, indexId: string) {
    const { inferredSchema: _, ...meta } = await getIndexMeta(storage, indexId)
    await saveIndexMeta(storage, meta)
  }

  it('refuses a type that conflicts with an earlier write, before and after a rebuild', async () => {
    const storage = new MemoryObjectStorage()
    await createIndex(storage, { name: 'i' })
    assert.equal((await send(storage, 'PUT', 'i/documents/a', { title: 'ok', meta: { year: 1 } })).status, 202)

    for (let i = 0; i < 2; i++) {
      assert.equal((await send(storage, 'PUT', 'i/documents/b', { title: 5 })).status, 400)
      assert.equal((await send(storage, 'PUT', 'i/documents/b', { meta: { year: 'x' } })).status, 400)
      assert.deepEqual(await searchIds(storage, 'i'), ['a'])
      await rebuildIndex(storage, 'i')
    }
    assert.deepEqual((await getIndexMeta(storage, 'i')).inferredSchema, { title: 'string', meta: { year: 'number' } })
  })

  it('refuses a batch that conflicts with itself, without keeping its types', async () => {
    const storage = new MemoryObjectStorage()
    await createIndex(storage, { name: 'i' })
    const operations = [
      { op: 'upsert', id: 'a', doc: { title: 'ok' } },
      { op: 'upsert', id: 'b', doc: { title: 5 } }
    ]

    assert.equal((await send(storage, 'POST', 'i/documents/batch', { operations })).status, 400)
    assert.equal((await send(storage, 'PUT', 'i/documents/a', { tags: ['x', 5], title: 'ok' })).status, 400)
    assert.equal((await send(storage, 'PUT', 'i/documents/a', { title: 5 })).status, 202)
  })

  it('does not write any shard when a document conflicts with the types of its shard', async () => {
    const storage = new MemoryObjectStorage()
    await createIndex(storage, { name: 'g', shards: 2 })
    await bufferUpsert(storage, 'g', 'd0', { title: 'ok' })
    const other = Array.from({ length: 20 }, (_, i) => `d${i}`).find(
      (id) => shardForDoc(id, 2) !== shardForDoc('d0', 2)
    )!
    const operations = [
      { op: 'upsert', id: other, doc: { title: 5 } },
      { op: 'upsert', id: 'd0', doc: { title: 5 } }
    ]

    assert.equal((await send(storage, 'POST', 'g/documents/batch', { operations })).status, 400)
    assert.equal((await getStatus(storage, 'g')).pendingOps, 1)
  })

  it('accepts a batch whose types only differ across shards', async () => {
    const storage = new MemoryObjectStorage()
    await createIndex(storage, { name: 'g', shards: 2 })
    const other = Array.from({ length: 20 }, (_, i) => `d${i}`).find(
      (id) => shardForDoc(id, 2) !== shardForDoc('d0', 2)
    )!
    const batch = (...docs: [string, unknown][]) =>
      send(storage, 'POST', 'g/documents/batch', {
        operations: docs.map(([id, title]) => ({ op: 'upsert', id, doc: { title } }))
      })

    assert.equal((await batch(['d0', 'text'], [other, 5])).status, 202)
    assert.deepEqual(await searchIds(storage, 'g'), ['d0', other].sort())
    assert.equal((await batch(['d0', 'text'], [other, 'text'])).status, 400)
    assert.equal((await send(storage, 'POST', 'g/documents', { id: 5, document: {} })).status, 400)
  })

  describe.each([
    ['null', { title: null }],
    ['an empty array', { title: [] }],
    ['an array of objects', { title: [{ a: 1 }] }],
    ['a null parent', { title: null, meta: null }]
  ])('when a property holds %s before its type is known', (_, doc) => {
    const typed = { title: 'hello', meta: { year: 1 } }

    async function expectBoth(storage: MemoryObjectStorage) {
      for (let i = 0; i < 2; i++) {
        assert.deepEqual(await searchIds(storage, 'i'), ['a', 'b'])
        assert.deepEqual(await searchIds(storage, 'i', 'hello'), ['b'])
        const { skippedDocuments, documents } = await rebuildIndex(storage, 'i')
        assert.equal(skippedDocuments, undefined)
        assert.equal(documents, 2)
      }

      await bufferUpsert(storage, 'i', 'c', { title: 'hello' })
      const { hits } = (await runSearch(storage, cache, 'i', {})) as { hits: { id: string; document: unknown }[] }
      assert.deepEqual(hits.find(({ id }) => id === 'a')!.document, { ...doc, id: 'a' })
    }

    it('keeps it when it was imported', async () => {
      const storage = new MemoryObjectStorage()
      await createIndex(storage, { name: 'i' })
      await importDocuments(storage, 'i', [{ id: 'a', doc }])
      await bufferUpsert(storage, 'i', 'b', typed)
      await expectBoth(storage)
    })

    it('keeps it when it was buffered', async () => {
      const storage = new MemoryObjectStorage()
      await createIndex(storage, { name: 'i' })
      await bufferUpsert(storage, 'i', 'a', doc)
      await bufferUpsert(storage, 'i', 'b', typed)
      await expectBoth(storage)
    })

    it('keeps it when a document stored before it gets the type', async () => {
      const storage = new MemoryObjectStorage()
      await createIndex(storage, { name: 'i' })
      await importDocuments(storage, 'i', [
        { id: 'b', doc: { other: 1 } },
        { id: 'a', doc }
      ])
      await bufferUpsert(storage, 'i', 'b', typed)
      await expectBoth(storage)
    })
  })

  it('infers undeclared properties next to the declared ones', async () => {
    const storage = new MemoryObjectStorage()
    await createIndex(storage, { name: 'i', schema: { title: 'string' }, settings: { inferSchema: true } })
    await bufferUpsert(storage, 'i', 'a', { title: 'ok', year: 1 })

    assert.equal((await send(storage, 'PUT', 'i/documents/b', { year: 'x' })).status, 400)
    await rebuildIndex(storage, 'i')
    const meta = await getIndexMeta(storage, 'i')
    assert.deepEqual(meta.schema, { title: 'string' })
    assert.deepEqual(meta.inferredSchema, { title: 'string', year: 'number' })
  })

  it('takes the types from an import', async () => {
    const storage = new MemoryObjectStorage()
    await createIndex(storage, { name: 'i' })
    await bufferUpsert(storage, 'i', 'a', { title: 5 })
    await importDocuments(storage, 'i', [{ id: 'a', doc: { title: 'ok' } }])

    assert.equal((await send(storage, 'PUT', 'i/documents/b', { title: 5 })).status, 400)
    assert.equal((await send(storage, 'PUT', 'i/documents/b', { title: 'ok' })).status, 202)
  })

  it('recovers a buffer with conflicting documents', async () => {
    const storage = new MemoryObjectStorage()
    await createIndex(storage, { name: 'i' })
    await bufferUnchecked(storage, 'i', { a: { title: 'ok' }, b: { title: 5 }, c: { title: 'fine' } })
    await forgetInferredSchema(storage, 'i')

    assert.deepEqual(await searchIds(storage, 'i'), ['a', 'c'])
    const { skippedDocuments } = await rebuildIndex(storage, 'i')
    assert.deepEqual(
      skippedDocuments!.map(({ id }) => id),
      ['b']
    )
    assert.deepEqual(await searchIds(storage, 'i'), ['a', 'c'])
    assert.equal((await send(storage, 'PUT', 'i/documents/b', { title: 5 })).status, 400)
  })

  it('never drops the documents of the snapshot because of a conflicting write', async () => {
    const storage = new MemoryObjectStorage()
    await createIndex(storage, { name: 'i' })
    await importDocuments(storage, 'i', [
      { id: 'a', doc: { meta: { year: 1 } } },
      { id: 'b', doc: { meta: { year: 2 } } }
    ])
    await forgetInferredSchema(storage, 'i')
    await bufferUpsert(storage, 'i', 'a', { meta: { year: 'x' } })
    await bufferUpsert(storage, 'i', 'b', { meta: { year: 3 } })

    assert.deepEqual(await searchIds(storage, 'i'), ['a', 'b'])
    const { skippedDocuments, documents } = await rebuildIndex(storage, 'i')
    assert.equal(skippedDocuments!.length, 1)
    assert.equal(documents, 2)
    const { count } = await runSearch(storage, cache, 'i', { where: { 'meta.year': { gte: 1 } } })
    assert.equal(count, 2)
  })

  it('keeps the types of the writes that land during a rebuild', async () => {
    const storage = new MemoryObjectStorage()
    await createIndex(storage, { name: 'i' })
    await bufferUpsert(storage, 'i', 'a', { title: 'ok' })

    const put = storage.put.bind(storage)
    storage.put = async (key, ...args) => {
      if (key.endsWith('/snapshot.msgpack')) {
        storage.put = put
        await bufferUpsert(storage, 'i', 'b', { year: 1 })
      }
      return put(key, ...args)
    }
    await rebuildIndex(storage, 'i')

    assert.equal((await send(storage, 'PUT', 'i/documents/c', { year: 'x' })).status, 400)
    assert.deepEqual(await searchIds(storage, 'i'), ['a', 'b'])
  })

  it('stops tracking types once inference is turned off', async () => {
    const storage = new MemoryObjectStorage()
    await createIndex(storage, { name: 'i', schema: { title: 'string' }, settings: { inferSchema: true } })
    await bufferUpsert(storage, 'i', 'a', { title: 'ok', year: 1 })
    await send(storage, 'PATCH', 'i', { settings: { inferSchema: false } })

    assert.equal((await send(storage, 'PUT', 'i/documents/b', { year: 'x' })).status, 202)
    await bufferDelete(storage, 'i', 'a')
    await rebuildIndex(storage, 'i')
    assert.equal((await getIndexMeta(storage, 'i')).inferredSchema, undefined)
    assert.deepEqual(await searchIds(storage, 'i'), ['b'])
  })
})
