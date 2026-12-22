import { describe, expect, it } from 'vitest'
import { create, insert, getByID, remove, search, update, updateMultiple, upsert, count } from '../src/index.js'

describe('update method', () => {
  it('should remove a document the old document and insert the new one', async () => {
    const db = create({
      schema: {
        quote: 'string',
        author: 'string',
        meta: {
          tags: 'string'
        }
      } as const
    })

    const oldDocId = insert(db, {
      quote: "Life is what happens when you're busy making other plans",
      author: 'John Lennon',
      meta: {
        tags: 'music, life, music'
      }
    }) as string

    const newDocId = await update(db, oldDocId, {
      quote: 'What I cannot create, I do not understand',
      author: 'Richard Feynman',
      meta: {
        tags: 'physics, science, philosophy'
      }
    })

    const oldDoc = getByID(db, oldDocId)
    expect(oldDoc).toBeFalsy()

    const newDoc = getByID(db, newDocId)
    expect(newDoc).toBeTruthy()

    expect(count(db)).toBe(1)
  })

  describe.each([
    ['sync', undefined],
    ['async', { beforeUpdate: async () => {} }]
  ])('when the new document is refused (%s)', (_, hooks) => {
    function createDb() {
      const db = create({
        schema: { title: 'string' } as const,
        plugins: hooks ? [{ name: 'async-hooks', ...hooks }] : []
      })
      insert(db, { id: 'a', title: 'first' })
      insert(db, { id: 'b', title: 'second' })
      return db
    }

    function expectUntouched(db: ReturnType<typeof createDb>) {
      expect(count(db)).toBe(2)
      expect(getByID(db, 'a')).toEqual({ id: 'a', title: 'first' })
      expect(getByID(db, 'b')).toEqual({ id: 'b', title: 'second' })

      const results = search(db, { term: 'first' }) as { hits: { id: string }[] }
      expect(results.hits.map(({ id }) => id)).toEqual(['a'])
    }

    it('should keep the old document if the schema validation fails', async () => {
      const db = createDb()

      await expect(async () => update(db, 'a', { id: 'a', title: 5 } as any)).rejects.toMatchObject({
        code: 'SCHEMA_VALIDATION_FAILURE'
      })
      expectUntouched(db)
    })

    it('should keep the old document when upsert fails the schema validation', async () => {
      const db = createDb()

      await expect(async () => upsert(db, { id: 'a', title: 5 } as any)).rejects.toMatchObject({
        code: 'SCHEMA_VALIDATION_FAILURE'
      })
      expectUntouched(db)
    })

    it('should keep the old document if the new ID belongs to another document', async () => {
      const db = createDb()

      await expect(async () => update(db, 'a', { id: 'b', title: 'third' })).rejects.toMatchObject({
        code: 'DOCUMENT_ALREADY_EXISTS'
      })
      expectUntouched(db)
    })

    it('should keep the old document if the new ID is not a string', async () => {
      const db = createDb()

      await expect(async () => update(db, 'a', { id: 5, title: 'third' } as any)).rejects.toMatchObject({
        code: 'DOCUMENT_ID_MUST_BE_STRING'
      })
      expectUntouched(db)
    })

    it('should still accept the same ID, or the ID of a removed document', async () => {
      const db = createDb()

      expect(await update(db, 'a', { id: 'a', title: 'third' })).toBe('a')
      await remove(db, 'b')
      expect(await update(db, 'a', { id: 'b', title: 'fourth' })).toBe('b')

      expect(count(db)).toBe(1)
      expect(getByID(db, 'b')).toEqual({ id: 'b', title: 'fourth' })
    })
  })

  it.each([
    ['sync', undefined],
    ['async', { beforeInsert: async () => {} }]
  ])('should insert the generated ID that was checked (%s)', async (_, hooks) => {
    let next = 1
    const db = create({
      schema: { title: 'string' } as const,
      components: { getDocumentIndexId: (doc: { id?: string }) => doc.id ?? String(next++) },
      plugins: hooks ? [{ name: 'async-hooks', ...hooks }] : []
    })
    await insert(db, { id: 'a', title: 'first' })
    await insert(db, { id: '2', title: 'second' })

    expect(await update(db, 'a', { title: 'third' })).toBe('1')
    expect(next).toBe(2)

    expect(count(db)).toBe(2)
    expect(getByID(db, '1')).toEqual({ title: 'third' })
    expect(getByID(db, '2')).toEqual({ id: '2', title: 'second' })

    await expect(async () => update(db, '1', { title: 'fourth' })).rejects.toMatchObject({
      code: 'DOCUMENT_ALREADY_EXISTS'
    })
    expect(getByID(db, '1')).toEqual({ title: 'third' })
  })

  it('should not register unused internal IDs when the new ID is generated', () => {
    const db = create({ schema: { title: 'string' } as const })
    insert(db, { id: 'a', title: 'first' })

    const newId = update(db, 'a', { title: 'second' })

    expect(db.internalDocumentIDStore.internalIdToId).toEqual(['a', newId])
  })

  it('should keep the old document if it does not match the inferred schema', () => {
    const db = create({})
    insert(db, { id: 'a', title: 'first' })

    expect(() => update(db, 'a', { id: 'a', title: 5 } as any)).toThrow()
    expect(getByID(db, 'a')).toEqual({ id: 'a', title: 'first' })
  })
})

describe('updateMultiple', () => {
  it('should update the documents', async () => {
    const db = create({
      schema: {
        quote: 'string',
        author: 'string'
      } as const
    })

    const oldDocId1 = await insert(db, {
      quote: "Life is what happens when you're busy making other plans",
      author: 'John Lennon'
    })
    const oldDocId2 = await insert(db, {
      quote: 'What I cannot create, I do not understand'
    })

    const [id1, id2] = await updateMultiple(
      db,
      [oldDocId1, oldDocId2],
      [
        {
          quote: 'He who is brave is free',
          author: 'Seneca'
        },
        {
          quote: 'You must be the change you wish to see in the world',
          author: 'Mahatma Gandhi'
        }
      ]
    )

    expect(getByID(db, oldDocId1)).toBeFalsy()
    expect(getByID(db, oldDocId2)).toBeFalsy()

    expect(getByID(db, id1)).toBeTruthy()
    expect(getByID(db, id2)).toBeTruthy()
  })

  it('should skip the update if a document is not valid', async () => {
    const db = create({
      schema: {
        quote: 'string'
      } as const
    })

    const oldDocId = await insert(db, {
      quote: "Life is what happens when you're busy making other plans",
      author: 'John Lennon'
    })

    expect(() => updateMultiple(db, [oldDocId], [{ quote: 55 }] as any)).toThrow()

    expect(getByID(db, oldDocId)).toBeTruthy()
    expect(count(db)).toBe(1)
  })
})
