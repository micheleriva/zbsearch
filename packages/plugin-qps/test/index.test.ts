import { describe, expect, it } from 'vitest'
import { type AnyZBSearch, create, insert, insertMultiple, load, remove, save, search } from 'zbsearch'
import { pluginQPS } from '../src/index.js'
import { radix } from 'zbsearch/trees'

it('a word repeated across sentences is posted once and fully removed', async () => {
  const db = create({
    schema: { name: 'string' } as const,
    plugins: [pluginQPS()]
  })

  await insertMultiple(db, [
    { id: '1', name: 'apple cat. apple dog' },
    { id: '2', name: 'apple pie' }
  ])

  const before = await search(db, { term: 'apple' })
  expect(before.count).toBe(2)
  expect(before.hits.map((hit) => hit.id)).toStrictEqual(['1', '2'])

  await remove(db, '1')

  const after = await search(db, { term: 'apple' })
  expect(after.count).toBe(1)
  expect(after.hits.map((hit) => hit.id)).toStrictEqual(['2'])
})

it('removes the duplicate postings left by an index built before repeated words were posted once', async () => {
  const db = create({
    schema: { name: 'string' } as const,
    plugins: [pluginQPS()]
  })

  await insertMultiple(db, [
    { id: '1', name: 'apple cat. apple dog' },
    { id: '2', name: 'apple pie' }
  ])

  // The earlier implementation inserted a posting per sentence, so `apple` held document 1 twice.
  const tree = db.data.index.indexes.name.node as radix.RadixTree
  const internalId = db.internalDocumentIDStore.idToInternalId.get('1')!
  tree.insert('apple', internalId)
  expect(tree.find({ term: 'apple' }).apple.filter((id) => id === internalId)).toHaveLength(2)

  await remove(db, '1')

  expect(tree.find({ term: 'apple' }).apple).not.toContain(internalId)
  const after = await search(db, { term: 'apple' })
  expect(after.count).toBe(1)
  expect(after.hits.map((hit) => hit.id)).toStrictEqual(['2'])
})

it('plugin-qps', async () => {
  const db = create({
    schema: {
      name: 'string',
      age: 'number',
      isCool: 'boolean',
      algo: 'string[]',
      preferredNumbers: 'number[]'
    } as const,
    plugins: [pluginQPS()]
  })

  await insertMultiple(db, [
    { id: '1', name: 'foo foo foo', age: 33, isCool: true, algo: ['algo1', 'algo2'], preferredNumbers: [20] },
    { id: '2', name: 'bar bar bar', age: 32, isCool: true, algo: ['algo3'], preferredNumbers: [55] },
    { id: '3', name: 'baz baz baz', age: 22, isCool: false, algo: ['algo4'], preferredNumbers: [22] }
  ])

  const result = await search(db, {
    term: 'b'
  })

  expect(result.count).toBe(2)

  const dump = await save(db)
  const restored = JSON.parse(JSON.stringify(dump))

  const db2 = create({
    schema: {
      name: 'string',
      age: 'number',
      isCool: 'boolean',
      algo: 'string[]',
      preferredNumbers: 'number[]'
    } as const,
    plugins: [pluginQPS()]
  })
  await load(db2, restored)

  const result2 = await search(db, {
    term: 'b'
  })
  expect(result2.count).toBe(2)

  await remove(db2, '2')

  const result3 = await search(db2, {
    term: 'b'
  })

  expect(result3.count).toBe(1)
})

it('filter on string', async () => {
  const db = create({
    schema: {
      name: 'string',
      surname: 'string'
    } as const,
    plugins: [pluginQPS()]
  })

  await insertMultiple(db, [{ id: '1', name: 'Tommaso', surname: 'Allevi' }])

  const result1 = await search(db, {
    term: '',
    where: {
      name: 'Tommaso'
    }
  })

  expect(result1.count).toBe(1)

  const result2 = await search(db, {
    term: '',
    where: {
      name: 'Tommaso',
      surname: 'Allevi'
    }
  })

  expect(result2.count).toBe(1)

  const result3 = await search(db, {
    term: '',
    where: {
      name: 'Tommaso',
      surname: 'unknown'
    }
  })

  expect(result3.count).toBe(0)
})

it('string[] is allowed by this plugin', async () => {
  const db = create({
    schema: {
      title: 'string',
      category: 'string'
    }
    // Without the plugin
    // plugins: [pluginQPS()],
  })

  await insertMultiple(db, [
    {
      title: `Harry Potter and the Philosopher's Stone`,
      category: 'movie'
    },
    {
      title: 'Harry Potter and the Chamber of Secrets',
      category: 'book'
    }
  ])

  const found = await search(db, {
    term: 'Harry',
    where: {
      category: ['movie', 'book']
    }
  })

  const db2 = create({
    schema: {
      title: 'string',
      category: 'string'
    },
    plugins: [pluginQPS()]
  })

  await insertMultiple(db2, [
    {
      title: `Harry Potter and the Philosopher's Stone`,
      category: 'movie'
    },
    {
      title: 'Harry Potter and the Chamber of Secrets',
      category: 'book'
    }
  ])

  const found2 = await search(db2, {
    term: 'Harry',
    where: {
      category: ['movie', 'book']
    }
  })

  expect(found.count).toBe(found2.count)
})

// https://github.com/oramasearch/orama/issues/995
it('matches accented content when the query is typed without accents', async () => {
  const db = create({
    schema: { title: 'string' } as const,
    plugins: [pluginQPS()]
  })

  await insertMultiple(db, [
    { id: '1', title: 'Invitation gâteau au chocolat' },
    { id: '2', title: 'Crème brûlée recipe' }
  ])

  for (const term of ['Gateau', 'Gâteau', 'gateau au chocolat']) {
    const result = await search(db, { term })
    expect(result.count, `"${term}" finds the gâteau document`).toBe(1)
    expect(result.hits[0].id).toBe('1')
  }

  for (const term of ['creme brulee', 'Crème brûlée']) {
    const result = await search(db, { term })
    expect(result.count, `"${term}" finds the crème brûlée document`).toBe(1)
    expect(result.hits[0].id).toBe('2')
  }
})

describe('logical filters', () => {
  const schema = { name: 'string', age: 'number', cool: 'boolean' } as const
  const docs = [
    { id: '1', name: 'foo one', age: 10, cool: true },
    { id: '2', name: 'foo two', age: 20, cool: false },
    { id: '3', name: 'bar three', age: 30, cool: true }
  ]

  function createDbs() {
    const db = create({ schema, plugins: [pluginQPS()] })
    insertMultiple(db, structuredClone(docs))
    const loaded = create({ schema, plugins: [pluginQPS()] })
    load(loaded, JSON.parse(JSON.stringify(save(db))))
    return [db, loaded]
  }

  function ids(db: AnyZBSearch, where: object, term = ''): string[] {
    const { hits } = search(db, { term, where } as any) as { hits: { id: string }[] }
    return hits.map(({ id }) => id).sort()
  }

  it.each([
    [{ and: [{ age: { gt: 10 } }, { cool: true }] }, ['3']],
    [{ or: [{ age: { eq: 10 } }, { age: { eq: 30 } }] }, ['1', '3']],
    [{ not: { age: { eq: 10 } } }, ['2', '3']],
    [{ or: [{ and: [{ age: { lt: 30 } }, { not: { cool: true } }] }, { age: { gte: 30 } }] }, ['2', '3']],
    [{ cool: true, or: [{ age: { eq: 10 } }, { age: { eq: 20 } }] }, ['1']],
    [{ or: [{ cool: true, not: { age: { eq: 10 } } }] }, ['3']],
    [{ and: [] }, []],
    [{ or: [] }, []],
    [{ or: [{ name: 'one' }, { name: 'three' }] }, ['1', '3']],
    [{ not: { name: 'foo' } }, ['3']],
    [{ name: 'foo', not: { cool: true } }, ['2']],
    [{ and: [{ name: 'foo', cool: true }] }, ['1']]
  ])('supports %j', (where, expected) => {
    for (const db of createDbs()) {
      expect(ids(db, where)).toEqual(expected)
    }
  })

  it('applies them to a term search', () => {
    for (const db of createDbs()) {
      expect(ids(db, { not: { age: { eq: 10 } } }, 'foo')).toEqual(['2'])
    }
  })

  it('leaves removed documents out of `not`', () => {
    for (const db of createDbs()) {
      remove(db, '2')
      expect(ids(db, { not: { age: { eq: 10 } } })).toEqual(['3'])
      expect((search(db, { where: { not: { age: { eq: 10 } } } } as any) as any).count).toBe(1)
    }
  })

  it('refuses an unknown property', () => {
    const [db] = createDbs()
    expect(() => ids(db, { nope: 1 })).toThrow('Unknown filter property "nope"')
    expect(() => ids(db, { not: { nope: 1 } })).toThrow('Unknown filter property "nope"')
  })
})

describe('string properties without data', () => {
  const schema = { title: 'string', subtitle: 'string' } as const

  it('searches an empty database', () => {
    const db = create({ schema, plugins: [pluginQPS()] })
    expect((search(db, { term: 'foo' }) as any).count).toBe(0)
  })

  it('skips a property that no document has, also after a load', () => {
    const db = create({ schema, plugins: [pluginQPS()] })
    insert(db, { id: '1', title: 'foo' })
    const loaded = create({ schema, plugins: [pluginQPS()] })
    load(loaded, JSON.parse(JSON.stringify(save(db))))

    for (const each of [db, loaded]) {
      expect((search(each, { term: 'foo' }) as any).count).toBe(1)
      expect((search(each, { term: 'foo', properties: ['subtitle'] }) as any).count).toBe(0)
      insert(each, { id: '2', subtitle: 'foo' })
      expect((search(each, { term: 'foo' }) as any).count).toBe(2)
    }
  })
})

describe('string[] scoring', () => {
  function createDb(tags: string[]) {
    const db = create({ schema: { tags: 'string[]' } as const, plugins: [pluginQPS()] })
    insert(db, { id: '1', tags })
    return db
  }

  const scoreOf = (db: AnyZBSearch) => (search(db, { term: 'foo' }) as any).hits[0].score

  it('counts the tokens of every item', () => {
    const score = scoreOf(createDb(['foo bar', 'foo baz']))

    // 2 occurrences out of 4 tokens, plus the exact match
    expect(score).toBe((2 * 2) / 4 + 1)
    expect(scoreOf(createDb(['foo bar', 'foo baz', '']))).toBe(score)
    expect(scoreOf(createDb(['', 'foo bar', 'foo baz']))).toBe(score)
  })

  it('posts a token shared between items once, and removes it', () => {
    const db = createDb(['foo bar', 'foo baz'])
    const tree = db.data.index.indexes.tags.node as radix.RadixTree
    expect(tree.find({ term: 'foo' }).foo).toHaveLength(1)

    remove(db, '1')
    expect((search(db, { term: 'foo' }) as any).count).toBe(0)

    insert(db, { id: '1', tags: ['foo'] })
    expect(scoreOf(db)).toBe(2)
  })
})
