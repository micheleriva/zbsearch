import { describe, expect, it } from 'vitest'
import {
  create,
  freeze,
  insertMultiple,
  insertPin,
  load,
  loadBinarySync,
  remove,
  save,
  saveBinarySync,
  search,
  update,
  upsert,
  internals,
  type AnyZBSearch
} from '../src/index.js'
import type { Index } from '../src/components/index.js'
import type { CorpusStatistics } from '../src/internals.js'
import { FROZEN_BLOCK_SIZE } from '../src/trees/frozen.js'
import { expectParity, expectSuggestParity } from './helpers/parity.js'

// Frozen segments (issue #87) must not change any search result: every database below is compared with a reference
// database that went through the same inserts, updates and removals but was never frozen. Rankings must match with
// the standard of the sharded parity tests: same count, scores within 1e-9 at every rank, the same ids in the same
// order except for swaps inside groups of tied scores.

const SCHEMA = {
  text: 'string',
  title: 'string',
  tags: 'string[]',
  meta: { note: 'string' },
  year: 'number',
  collection: 'enum',
  open: 'boolean'
} as const

type Doc = {
  id: string
  text: string
  title: string
  tags?: string[]
  meta?: { note: string }
  year: number
  collection: string
  open: boolean
}

function rng(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const SYLLABLES = ['ka', 'lo', 'mi', 'ne', 'ru', 'sa', 'ti', 'vo', 'ze', 'pa', 'do', 'fi']
const WORDS: string[] = []
for (let i = 0; WORDS.length < 400; i++) {
  let word = ''
  let n = i + SYLLABLES.length
  while (n > 0) {
    word += SYLLABLES[n % SYLLABLES.length]
    n = Math.floor(n / SYLLABLES.length)
  }
  WORDS.push(word)
}

function corpus(seed: number) {
  const random = rng(seed)
  const cdf: number[] = []
  let total = 0
  for (let i = 0; i < WORDS.length; i++) {
    total += 1 / (i + 1)
    cdf.push(total)
  }
  const word = () => {
    const target = random() * total
    let i = 0
    while (cdf[i] < target) i++
    return WORDS[i]
  }
  const sentence = (n: number) => Array.from({ length: n }, word).join(' ')
  let next = 0

  return {
    random,
    word,
    doc(id = `d${next++}`): Doc {
      const doc: Doc = {
        id,
        // Some documents have an empty text (field length 0)
        text: random() < 0.03 ? '' : sentence(3 + Math.floor(random() * 40)),
        title: sentence(1 + Math.floor(random() * 5)),
        year: 1990 + Math.floor(random() * 30),
        collection: `c${Math.floor(random() * 5)}`,
        open: random() < 0.5
      }
      if (random() < 0.7) {
        doc.tags = Array.from({ length: Math.floor(random() * 4) }, () => sentence(1 + Math.floor(random() * 2)))
      }
      if (random() < 0.6) {
        doc.meta = { note: sentence(1 + Math.floor(random() * 6)) }
      }
      return doc
    }
  }
}

type Op =
  | { type: 'insert'; docs: Doc[] }
  | { type: 'remove'; ids: string[] }
  | { type: 'update'; docs: Doc[] }
  | { type: 'upsert'; docs: Doc[] }
  | { type: 'freeze' }

// A history of inserts, freezes, removals, updates and upserts touching frozen and unfrozen documents alike
function history(seed: number, size: number): Op[] {
  const c = corpus(seed)
  const live: string[] = []
  const ops: Op[] = []
  const take = (n: number) => {
    const ids: string[] = []
    for (let i = 0; i < n && live.length > 0; i++) {
      ids.push(live.splice(Math.floor(c.random() * live.length), 1)[0])
    }
    return ids
  }

  const insert = (n: number) => {
    const docs = Array.from({ length: n }, () => c.doc())
    live.push(...docs.map((d) => d.id))
    ops.push({ type: 'insert', docs })
  }

  insert(size)
  ops.push({ type: 'freeze' })
  insert(Math.ceil(size / 4))
  ops.push({ type: 'remove', ids: take(Math.ceil(size / 10)) })
  let ids = take(Math.ceil(size / 8))
  ops.push({ type: 'update', docs: ids.map((id) => c.doc(id)) })
  live.push(...ids)
  ops.push({ type: 'freeze' })
  insert(Math.ceil(size / 5))
  ids = take(Math.ceil(size / 10))
  ops.push({ type: 'upsert', docs: [...ids.map((id) => c.doc(id)), c.doc(), c.doc()] })
  live.push(...ids)
  ops.push({ type: 'remove', ids: take(Math.ceil(size / 12)) })
  ids = take(Math.ceil(size / 12))
  ops.push({ type: 'update', docs: ids.map((id) => c.doc(id)) })
  live.push(...ids)
  return ops
}

type Options = { exclude?: boolean; threshold?: number }

function newDb({ exclude, threshold }: Options = {}): AnyZBSearch {
  return create({
    schema: SCHEMA,
    ...(exclude ? { store: { exclude: ['text', 'tags'] } } : {}),
    ...(threshold ? { freeze: { threshold } } : {})
  } as never) as AnyZBSearch
}

// `freezes`: which freeze operations of the history to apply (the reference applies none)
function build(ops: Op[], options: Options, freezes: (n: number) => boolean): AnyZBSearch {
  const db = newDb(options)
  let n = 0
  for (const op of ops) {
    switch (op.type) {
      case 'insert':
        insertMultiple(db, structuredClone(op.docs) as never)
        break
      case 'remove':
        for (const id of op.ids) remove(db, id)
        break
      case 'update':
        for (const doc of op.docs) update(db, doc.id, structuredClone(doc) as never)
        break
      case 'upsert':
        for (const doc of op.docs) upsert(db, structuredClone(doc) as never)
        break
      case 'freeze':
        if (freezes(n++)) freeze(db)
        break
    }
  }
  return db
}

function queries(seed: number): Record<string, unknown>[] {
  const c = corpus(seed)
  const w = () => c.word()
  const rare = () => WORDS[100 + Math.floor(c.random() * 300)]
  const out: Record<string, unknown>[] = [
    { term: '' },
    { term: '', properties: ['title'] },
    { term: 'zzzz' },
    { term: WORDS[0] },
    { term: WORDS[0].slice(0, 2) },
    { term: WORDS[1], exact: true },
    { term: `${WORDS[0]} ${WORDS[3]}`, threshold: 0 },
    { term: `${WORDS[0]} ${rare()}`, threshold: 0.5 },
    { term: WORDS[2], properties: ['tags'] },
    { term: WORDS[2], properties: ['meta.note'] },
    { where: { collection: { eq: 'c1' } } },
    { where: { title: WORDS[0] } },
    { term: WORDS[0], where: { title: [WORDS[1], WORDS[2]] } },
    { term: WORDS[4], where: { tags: WORDS[3] } }
  ]

  const variants: Array<(term: string) => Record<string, unknown>> = [
    (term) => ({ term }),
    (term) => ({ term, tolerance: 1 }),
    (term) => ({ term, tolerance: 2, limit: 30 }),
    (term) => ({ term, prefix: false }),
    (term) => ({ term, exact: true }),
    (term) => ({ term, threshold: 0 }),
    (term) => ({ term, threshold: 0.3 }),
    (term) => ({ term, boost: { title: 2.5, tags: 0.5 } }),
    (term) => ({ term, properties: ['text', 'meta.note'] }),
    (term) => ({ term, relevance: { k: 1.6, b: 0.4, d: 0.2 } }),
    (term) => ({ term, where: { year: { between: [1995, 2010] } } }),
    (term) => ({ term, where: { or: [{ collection: { in: ['c1', 'c2'] } }, { open: true }] } }),
    (term) => ({ term, where: { not: { year: { lt: 2000 } } } }),
    (term) => ({ term, facets: { collection: {}, open: {}, year: { ranges: [{ from: 1990, to: 2005 }] } } }),
    (term) => ({ term, groupBy: { properties: ['open', 'year'], maxResult: 3 } }),
    (term) => ({ term, sortBy: { property: 'year', order: 'DESC' } }),
    (term) => ({ term, sortBy: { property: 'title' } }),
    (term) => ({ term, limit: 5, offset: 7 }),
    (term) => ({ term, distinctOn: 'collection' }),
    (term) => ({ term, preflight: true })
  ]

  for (let i = 0; i < 70; i++) {
    const n = 1 + Math.floor(c.random() * 3)
    const words = Array.from({ length: n }, () => (c.random() < 0.3 ? rare() : w()))
    // Prefixes and typos
    if (c.random() < 0.25) words[0] = words[0].slice(0, Math.max(1, words[0].length - 2))
    if (c.random() < 0.2) words[0] = `${words[0]}x`
    out.push(variants[i % variants.length](words.join(' ')))
  }
  return out
}

function frozenSegments(db: AnyZBSearch): number {
  const frozen = (db.data.index as Index).frozen ?? {}
  return Object.values(frozen).reduce((n, segments) => n + segments.length, 0)
}

function checkAll(actual: AnyZBSearch, reference: AnyZBSearch, seed: number) {
  for (const params of queries(seed)) {
    expectParity(actual, reference, params)
  }
  for (const term of [WORDS[0].slice(0, 2), `${WORDS[1]} ${WORDS[5].slice(0, 3)}`, WORDS[7]]) {
    expectSuggestParity(actual, reference, term)
    expectSuggestParity(actual, reference, term, 1)
  }
}

describe('frozen segments', () => {
  for (const exclude of [false, true]) {
    describe(exclude ? 'with text and tags excluded from the store' : 'with every property stored', () => {
      const ops = history(exclude ? 11 : 7, 260)
      const reference = build(ops, { exclude }, () => false)

      it('a fully frozen index ranks like the mutable one', () => {
        const db = build(ops, { exclude }, () => true)
        freeze(db)
        expect(frozenSegments(db)).toBeGreaterThan(0)
        checkAll(db, reference, 1)
      })

      it('frozen segments with a mutable tail and tombstones rank like the mutable index', () => {
        // Frozen once: later inserts are in the tail, later removals and updates are tombstones
        const db = build(ops, { exclude }, (n) => n === 0)
        const index = db.data.index as Index
        expect(index.frozen!.text[0].deleted).toBeGreaterThan(0)
        checkAll(db, reference, 2)
      })

      it('several segments from automatic freezes rank like the mutable index', () => {
        // 37 documents per freeze leave 7 segments at the end of the history (17 leaves one, after merges)
        const db = build(ops, { exclude, threshold: 37 }, () => false)
        expect((db.data.index as Index).frozen!.text.length).toBe(7)
        checkAll(db, reference, 3)
        const merged = build(ops, { exclude, threshold: 17 }, () => false)
        expect((merged.data.index as Index).frozen!.text.length).toBe(1)
        checkAll(merged, reference, 10)
      })

      it('JSON and binary snapshots of a frozen index rank like the mutable index', () => {
        const db = build(ops, { exclude }, (n) => n === 0)

        const fromJson = newDb({ exclude })
        load(fromJson, JSON.parse(JSON.stringify(save(db))))
        expect(frozenSegments(fromJson)).toBe(frozenSegments(db))
        checkAll(fromJson, reference, 4)

        const fromBinary = newDb({ exclude })
        loadBinarySync(fromBinary, saveBinarySync(db))
        expect(frozenSegments(fromBinary)).toBe(frozenSegments(db))
        checkAll(fromBinary, reference, 5)

        // The loaded databases keep working: more changes, then a freeze
        const extra = corpus(99)
        const docs = Array.from({ length: 20 }, (_, i) => extra.doc(`x${i}`))
        const replacement = extra.doc('d10')
        for (const target of [fromJson, fromBinary, reference]) {
          insertMultiple(target, structuredClone(docs) as never)
          remove(target, 'd3')
          remove(target, 'x4')
          update(target, 'd10', structuredClone(replacement) as never)
        }
        freeze(fromJson)
        checkAll(fromJson, reference, 6)
        checkAll(fromBinary, reference, 7)
        for (const target of [fromJson, fromBinary, reference]) remove(target, 'x5')
      })
    })
  }

  it('honours the corpus statistics of a sharded index', () => {
    const ops = history(21, 160)
    const reference = build(ops, {}, () => false)
    const frozen = build(ops, {}, () => true)
    const index = reference.data.index as Index
    const stats: CorpusStatistics = {
      docsCount: 1000,
      avgFieldLength: { ...index.avgFieldLength, text: 12.5 },
      documentFrequency: (prop, term) => {
        const tree = index.indexes[prop]
        return tree?.type === 'Radix' ? tree.node.getDocumentFrequency(term) * 3 + 1 : 0
      }
    }
    internals.setCorpusStatistics(reference, stats)
    internals.setCorpusStatistics(frozen, stats)
    checkAll(frozen, reference, 8)
  })

  it('applies pinning rules to frozen indexes', () => {
    const ops = history(31, 120)
    const reference = build(ops, {}, () => false)
    const frozen = build(ops, {}, () => true)
    for (const db of [reference, frozen]) {
      insertPin(db, {
        id: 'rule',
        conditions: [{ anchoring: 'contains', pattern: WORDS[0] }],
        consequence: {
          promote: [
            { doc_id: 'd5', position: 0 },
            { doc_id: 'd60', position: 3 }
          ]
        }
      })
    }
    for (const term of [WORDS[0], `${WORDS[0]} ${WORDS[2]}`, WORDS[1]]) {
      expectParity(frozen, reference, { term })
      expectParity(frozen, reference, { term, limit: 2 })
    }
  })

  it('keeps BM25 statistics exact through removals of frozen documents', () => {
    const ops = history(41, 200)
    const reference = build(ops, { exclude: true }, () => false)
    const frozen = build(ops, { exclude: true }, () => true)
    const a = frozen.data.index as Index
    const b = reference.data.index as Index
    expect(a.avgFieldLength).toStrictEqual(b.avgFieldLength)
    for (const id of ['d1', 'd2', 'd30', 'd31', 'd150']) {
      expect(remove(frozen, id)).toBe(remove(reference, id))
      expect(remove(frozen, id)).toBe(false)
    }
    expect(a.avgFieldLength).toStrictEqual(b.avgFieldLength)
    expect(internals.calculateResultScores).toBeTypeOf('function')
    checkAll(frozen, reference, 9)
  })

  it('ranks like the mutable index on randomized histories', () => {
    for (let seed = 101; seed < 107; seed++) {
      const ops = history(seed, 60 + (seed % 3) * 50)
      const options = { exclude: seed % 2 === 0 }
      const reference = build(ops, options, () => false)
      for (const db of [
        build(ops, options, () => true),
        build(ops, options, (n) => n === 1),
        build(ops, { ...options, threshold: 5 + (seed % 4) * 6 }, () => false)
      ]) {
        checkAll(db, reference, seed)
      }
    }
  })

  it('ranks hybrid searches like the mutable index', () => {
    const c = corpus(51)
    const vector = () => Array.from({ length: 8 }, () => c.random() * 2 - 1)
    const docs = Array.from({ length: 150 }, (_, i) => ({ ...c.doc(`h${i}`), embedding: vector() }))
    const schema = { ...SCHEMA, embedding: 'vector[8]' } as const
    const reference = create({ schema })
    const frozen = create({ schema, store: { exclude: ['text'] } })
    for (const db of [reference, frozen]) {
      insertMultiple(db, structuredClone(docs) as never)
    }
    freeze(frozen)
    for (const db of [reference, frozen]) {
      remove(db, 'h3')
      update(db, 'h4', structuredClone({ ...docs[90], id: 'h4' }) as never)
    }
    for (let i = 0; i < 12; i++) {
      const term = `${c.word()} ${i % 3 === 0 ? c.word().slice(0, 3) : ''}`.trim()
      expectParity(frozen as AnyZBSearch, reference as AnyZBSearch, {
        mode: 'hybrid',
        term,
        vector: { value: vector(), property: 'embedding' },
        similarity: 0.1,
        ...(i % 2 ? { tolerance: 1, where: { year: { gte: 2000 } } } : {}),
        ...(i % 4 === 1 ? { hybridWeights: { text: 0.7, vector: 0.3 } } : {})
      })
    }
  })

  it('freezes long postings lists in blocks and still skips nothing', () => {
    const db = create({ schema: { text: 'string' } as const })
    const reference = create({ schema: { text: 'string' } as const })
    const docs = Array.from({ length: FROZEN_BLOCK_SIZE * 3 + 17 }, (_, i) => ({
      id: `${i}`,
      text: `common ${i % 3 === 0 ? 'third' : 'other'} ${'repeat '.repeat(i % 7)}`
    }))
    insertMultiple(db, docs)
    insertMultiple(reference, docs)
    freeze(db)
    for (const id of ['0', '128', '129', '300']) {
      remove(db, id)
      remove(reference, id)
    }
    for (const term of ['common', 'third', 'repeat', 'rep', 'comon', 'other repeat']) {
      expectParity(db, reference, { term, tolerance: term === 'comon' ? 1 : 0 })
    }
  })

  it('validates the freeze option and rejects custom index components', () => {
    expect(() => create({ schema: { text: 'string' } as const, freeze: { threshold: 0 } })).toThrow(
      'INVALID_FREEZE_CONFIG'.length ? /threshold/ : ''
    )
    expect(() => create({ schema: { text: 'string' } as const, freeze: { threshold: 1.5 } })).toThrow(/threshold/)
    const db = create({ schema: { text: 'string' } as const })
    const custom = create({
      schema: { text: 'string' } as const,
      components: { index: { ...db.index, search: (...args: unknown[]) => (db.index.search as any)(...args) } }
    })
    expect(() => freeze(custom)).toThrow(/built-in index/)
  })

  it('freezing an empty or already frozen database is a no-op', () => {
    const db = create({ schema: { text: 'string' } as const })
    freeze(db)
    expect(search(db, { term: 'x' }).count).toBe(0)
    insertMultiple(db, [{ id: 'a', text: 'hello world' }])
    freeze(db)
    const segments = (db.data.index as Index).frozen!.text
    freeze(db)
    expect((db.data.index as Index).frozen!.text).toBe(segments)
    expect(search(db, { term: 'hello' }).hits.map((h) => h.id)).toStrictEqual(['a'])
  })
})

describe('frozen segments: edge cases', () => {
  it('matches no unrelated word with a fuzzy term longer than the Levenshtein buffer', () => {
    const db = create({ schema: { text: 'string' } as const })
    const reference = create({ schema: { text: 'string' } as const })
    for (const target of [db, reference]) {
      insertMultiple(target, [
        { id: 'a', text: 'cat' },
        { id: 'b', text: 'dog' }
      ])
    }
    freeze(db)
    // The first query grows the buffer: its first row must not be lost
    for (const term of ['x'.repeat(1024) + 'cat', 'x'.repeat(50_000) + 'cat']) {
      expect(search(db, { term, tolerance: 1 }).count).toBe(0)
      expectParity(db, reference, { term, tolerance: 1 })
    }
    expect(search(db, { term: 'cot', tolerance: 1 }).hits.map((h) => h.id)).toStrictEqual(['a'])
  })

  it('round-trips binary snapshots of a segment without terms', () => {
    const db = create({ schema: { text: 'string' } as const })
    insertMultiple(db, [{ id: 'a', text: '' }])
    freeze(db)
    const [segment] = (db.data.index as Index).frozen!.text
    expect(segment.terms.length).toBe(0)
    expect(segment.docCount).toBe(1)

    const loaded = create({ schema: { text: 'string' } as const })
    loadBinarySync(loaded, saveBinarySync(db))
    expect(frozenSegments(loaded)).toBe(1)
    expect(search(loaded, { term: '' }).hits.map((h) => h.id)).toStrictEqual(['a'])
    insertMultiple(loaded, [{ id: 'b', text: 'hello' }])
    expect(search(loaded, { term: 'hello' }).hits.map((h) => h.id)).toStrictEqual(['b'])
  })

  it('round-trips binary snapshots whose last term fills a batch of terms', () => {
    // With 1 KiB segments, a terms record is committed once it reaches 1024 bytes: its tag byte, then each term as a
    // one-byte length and 10 letters, so 93 terms fill it exactly (and so do 186)
    const word = (i: number) => {
      let s = ''
      for (let k = 0; k < 10; k++, i = Math.floor(i / 26)) s = String.fromCharCode(97 + (i % 26)) + s
      return s
    }
    for (const count of [92, 93, 94, 186]) {
      const db = create({ schema: { text: 'string' } as const })
      const reference = create({ schema: { text: 'string' } as const })
      const docs = Array.from({ length: count }, (_, i) => ({ id: `${i}`, text: word(i * 7919 + 12345) }))
      insertMultiple(db, docs)
      insertMultiple(reference, docs)
      freeze(db)
      expect((db.data.index as Index).frozen!.text[0].terms.length).toBe(count)

      const loaded = create({ schema: { text: 'string' } as const })
      loadBinarySync(loaded, saveBinarySync(db, { segmentSize: 1024 }))
      expect((loaded.data.index as Index).frozen!.text[0].terms).toStrictEqual(
        (db.data.index as Index).frozen!.text[0].terms
      )
      for (const term of [docs[0].text, docs[count - 1].text, word(12345).slice(0, 4)]) {
        expectParity(loaded, reference, { term })
      }
    }
  })

  it('finds the mutable tail without scanning every document ever inserted', () => {
    const db = create({ schema: { text: 'string' } as const })
    const reference = create({ schema: { text: 'string' } as const })
    const docs = Array.from({ length: 5000 }, (_, i) => ({ id: `${i}`, text: `common word${i % 50}` }))
    for (const target of [db, reference]) insertMultiple(target, docs)
    freeze(db)

    const tail = [
      { id: 'new1', text: 'common fresh' },
      { id: 'new2', text: 'fresh tail' }
    ]
    for (const target of [db, reference]) {
      insertMultiple(target, tail)
      remove(target, 'new2')
      remove(target, '7')
    }

    const index = db.data.index as Index
    let reads = 0
    index.frequencies.text = new Proxy(index.frequencies.text, {
      get(target, key, receiver) {
        reads++
        return Reflect.get(target, key, receiver)
      }
    })
    freeze(db)
    // A scan of every document id would read `frequencies` 5000 times
    expect(reads).toBeLessThan(50)
    expect(frozenSegments(db)).toBe(1)
    for (const term of ['common', 'fresh', 'tail', 'word7']) {
      expectParity(db, reference, { term })
    }
  })

  it('finds a word that is also a property of Object.prototype, such as constructor', () => {
    const db = create({ schema: { text: 'string' } as const })
    const reference = create({ schema: { text: 'string' } as const })
    const docs = [
      { id: 'a', text: 'call the class constructor' },
      { id: 'b', text: 'connect to the server' }
    ]
    for (const target of [db, reference]) insertMultiple(target, docs)
    freeze(db)

    expect(search(db, { term: 'constructor' }).hits.map((h) => h.id)).toStrictEqual(['a'])
    for (const term of ['constructor', 'con']) {
      expectParity(db, reference, { term })
    }
  })
})
