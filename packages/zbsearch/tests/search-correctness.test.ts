import { describe, expect, it } from 'vitest'
import {
  type AnyZBSearch,
  count,
  create,
  freeze,
  getByID,
  insert,
  insertMultiple,
  insertPin,
  load,
  loadBinarySync,
  remove,
  removeMultiple,
  save,
  saveBinarySync,
  search,
  suggest
} from '../src/index.js'

function run(db: AnyZBSearch, params: object) {
  return search(db, params as any) as {
    count: number
    hits: { id: string; document: any }[]
    groups?: any[]
    facets?: any
  }
}

function ids(db: AnyZBSearch, params: object): string[] {
  const { count, hits } = run(db, { limit: 100, ...params })
  expect(count).toBe(hits.length)
  return hits.map(({ id }) => id).sort()
}

describe('not filter', () => {
  function createDb() {
    const db = create({ schema: { n: 'number', t: 'string', v: 'vector[2]' } as const })
    insertMultiple(db, [
      { id: '1', n: 1, t: 'one item', v: [1, 0] },
      { id: '2', n: 2, t: 'two item', v: [1, 0] },
      { id: '3', n: 3, t: 'three item', v: [1, 0] }
    ])
    return db
  }

  const where = { not: { n: { eq: 1 } } }

  it('should not return removed documents', () => {
    const db = createDb()
    remove(db, '2')

    expect(ids(db, { where })).toEqual(['3'])
    expect(ids(db, { where: { or: [where, { n: { eq: 1 } }] } })).toEqual(['1', '3'])
    expect(ids(db, { where: { and: [where] } })).toEqual(['3'])
    expect(ids(db, { where: { not: where } })).toEqual(['1'])
    expect(ids(db, { term: 'item', where })).toEqual(['3'])
    expect(ids(db, { mode: 'vector', vector: { value: [1, 0], property: 'v' }, where })).toEqual(['3'])
    expect(ids(db, { mode: 'hybrid', term: 'item', vector: { value: [1, 0], property: 'v' }, where })).toEqual(['3'])
  })

  it('should not return removed documents after a load', () => {
    const db = createDb()
    remove(db, '2')
    const loaded = create({ schema: { n: 'number', t: 'string', v: 'vector[2]' } as const, store: { vectors: true } })
    load(loaded, JSON.parse(JSON.stringify(save(db))))

    expect(ids(loaded, { where })).toEqual(['3'])
  })

  it('should not be affected by lookups of unknown IDs', () => {
    const db = createDb()
    insertPin(db, {
      id: 'pin',
      conditions: [{ pattern: 'item', anchoring: 'is' }],
      consequence: { promote: [{ doc_id: 'missing', position: 0 }] }
    })

    expect(getByID(db, 'nope')).toBeUndefined()
    expect(getByID(db, undefined as any)).toBeUndefined()
    expect(remove(db, 'nope')).toBe(false)
    expect(removeMultiple(db, ['nope'])).toBe(0)
    expect(ids(db, { term: 'item' })).toEqual(['1', '2', '3'])

    expect(ids(db, { where })).toEqual(['2', '3'])
    expect(db.internalDocumentIDStore.internalIdToId).toEqual(['1', '2', '3'])
  })

  it('should pass the given IDs to the removeMultiple hooks', () => {
    const seen: unknown[] = []
    const db = create({
      schema: { n: 'number' } as const,
      plugins: [{ name: 'hooks', beforeRemoveMultiple: (_db, docIds) => void seen.push(...docIds) }]
    })
    insert(db, { id: 'a', n: 1 })
    removeMultiple(db, ['a', 'nope'])

    expect(seen).toEqual(['a', 'nope'])
    expect(count(db)).toBe(0)
  })
})

describe('filters next to logical operators', () => {
  const db = create({ schema: { b: 'boolean', n: 'number', t: 'string' } as const })
  insertMultiple(db, [
    { id: '1', b: true, n: 1, t: 'x' },
    { id: '2', b: false, n: 2, t: 'x' },
    { id: '3', b: true, n: 3, t: 'y' },
    { id: '4', b: true, n: 2, t: 'y' }
  ])

  it.each([
    [{ b: true, or: [{ n: { eq: 1 } }, { n: { eq: 2 } }] }, ['1', '4']],
    [{ or: [{ n: { eq: 1 } }, { n: { eq: 2 } }], b: false }, ['2']],
    [{ b: true, and: [{ n: { gte: 2 } }, { n: { lt: 3 } }] }, ['4']],
    [{ b: true, not: { n: { eq: 1 } } }, ['3', '4']],
    [{ or: [{ n: { eq: 1 } }, { n: { eq: 3 } }], not: { t: 'y' } }, ['1']],
    [{ and: [{ b: true }], or: [{ t: 'x' }, { n: { eq: 3 } }], not: { n: { eq: 1 } }, t: 'y' }, ['3']],
    [{ b: true, or: [{ t: 'x', not: { b: false } }] }, ['1']],
    [{ b: true, or: [] }, []],
    [{ b: true, and: [] }, []]
  ])('should apply every key of %j', (where, expected) => {
    expect(ids(db, { where })).toEqual(expected)
  })

  it('should not change the index', () => {
    ids(db, { where: { b: true, or: [{ b: true }, { b: false }] } })
    expect(ids(db, { where: { b: true } })).toEqual(['1', '3', '4'])
  })

  it('should refuse an unknown property', () => {
    expect(() => run(db, { where: { nope: true, or: [{ b: true }] } })).toThrow('Unknown filter property "nope"')
  })
})

describe('exact search', () => {
  it('should match the elements of an array', () => {
    const db = create({ schema: { tags: 'string[]' } as const })
    insertMultiple(db, [
      { id: '1', tags: ['Red', 'blue sky'] },
      { id: '2', tags: ['Redder'] },
      { id: '3', tags: [] }
    ])

    expect(ids(db, { term: 'Red', exact: true })).toEqual(['1'])
    expect(ids(db, { term: 'red', exact: true })).toEqual([])
    expect(ids(db, { term: 'Red sky', exact: true })).toEqual(['1'])
  })

  it.each([
    ['café', 'un café noir', true],
    ['café', 'café', true],
    ['été', 'un été, enfin', true],
    ['café', 'cafés', false],
    ['caf', 'café', false],
    ['cafe', 'cafe\u0301', false],
    ['Chris', 'Christopher', false],
    ['Chris', 'by Chris.', true],
    ['word', 'a\nword\nhere', true],
    ['word', 'my_word', false]
  ])('should compare %j with %j', (term, text, matches) => {
    const db = create({ schema: { t: 'string' } as const })
    insert(db, { id: '1', t: text })

    expect(ids(db, { term, exact: true })).toEqual(matches ? ['1'] : [])
  })
})

describe('groupBy', () => {
  it.each(['constructor', 'toString', '__proto__'])('should group by the value %s', (value) => {
    const db = create({ schema: { t: 'string' } as const })
    insertMultiple(db, [
      { id: 'a', t: value },
      { id: 'b', t: value },
      { id: 'c', t: 'other' }
    ])

    const { groups, facets } = run(db, { term: '', groupBy: { properties: ['t'] }, facets: { t: {} } })
    expect(groups!.map(({ values, result }) => [values, result.map(({ id }) => id)])).toEqual([
      [[value], ['a', 'b']],
      [['other'], ['c']]
    ])
    expect(Object.entries(facets.t.values)).toEqual([
      [value, 2],
      ['other', 1]
    ])
  })

  it('should apply maxResult to the combined groups', () => {
    const db = create({ schema: { a: 'number', b: 'boolean' } as const })
    insertMultiple(db, [
      { id: '1', a: 1, b: true },
      { id: '2', a: 1, b: false },
      { id: '3', a: 1, b: false },
      { id: '4', a: 2, b: false }
    ])

    const groupsOf = (maxResult?: number) =>
      run(db, { term: '', groupBy: { properties: ['a', 'b'], maxResult } }).groups!.map(({ values, result }) => [
        values,
        result.map(({ id }) => id)
      ])

    expect(groupsOf(1)).toEqual([
      [[1, true], ['1']],
      [[1, false], ['2']],
      [[2, false], ['4']]
    ])
    expect(groupsOf()).toEqual([
      [[1, true], ['1']],
      [
        [1, false],
        ['2', '3']
      ],
      [[2, false], ['4']]
    ])
  })
})

describe('the word __proto__', () => {
  const schema = { t: 'string', tags: 'string[]' } as const
  const tokenizer = { tokenize: (text: string) => text.split(' '), language: 'english', normalizationCache: new Map() }

  function createDb() {
    return create({ schema, components: { tokenizer: tokenizer as any } })
  }

  function expectFindable(db: AnyZBSearch) {
    for (const params of [{}, { exact: true }, { tolerance: 1 }, { threshold: 0 }, { prefix: false }]) {
      expect(ids(db, { term: '__proto__', ...params })).toEqual(['1', '2'])
    }
    expect(ids(db, { term: '__pro' })).toEqual(['1', '2'])
    expect(ids(db, { term: '', where: { t: '__proto__' } })).toEqual(['1'])
    for (const { score } of run(db, { term: '__proto__' }).hits as any[]) {
      expect(score).toBeGreaterThan(0)
    }
    expect((suggest(db, { term: '__pro' }) as any).suggestions[0].suggestion).toBe('__proto__')
  }

  it('should be found, saved, frozen and removed like any other word', () => {
    const db = createDb()
    insertMultiple(db, [
      { id: '1', t: 'the __proto__ word __proto__' },
      { id: '2', tags: ['a', '__proto__'] },
      { id: '3', t: 'something else' }
    ])
    expectFindable(db)

    const fromJSON = createDb()
    load(fromJSON, JSON.parse(JSON.stringify(save(db))))
    expectFindable(fromJSON)

    const fromBinary = createDb()
    loadBinarySync(fromBinary, saveBinarySync(db))
    expectFindable(fromBinary)

    freeze(fromJSON)
    expectFindable(fromJSON)

    for (const each of [db, fromJSON, fromBinary]) {
      remove(each, '1')
      expect(ids(each, { term: '__proto__' })).toEqual(['2'])
    }
  })
})
