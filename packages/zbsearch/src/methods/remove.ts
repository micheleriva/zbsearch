import type { AnyZBSearch, SearchableType, SyncOrAsyncValue } from '../types.js'
import { isVectorType } from '../components/defaults.js'
import { getStoreLayout } from '../components/store.js'
import { runMultipleHook, runSingleHook } from '../components/hooks.js'
import {
  DocumentID,
  findInternalDocumentId,
  getDocumentIdFromInternalId,
  getInternalDocumentId,
  InternalDocumentID
} from '../components/internal-document-id-store.js'
import { isAsyncFunction } from '../utils.js'
import { trackFreezeChange } from './freeze.js'

// Removes from the index a value the documents store does not have. The vector index and the default index remove
// by document ID, using what they kept at insert time; a document that never had the property is left untouched.
function removeUnstoredValue<T extends AnyZBSearch>(
  zbsearch: T,
  prop: string,
  id: DocumentID,
  internalId: InternalDocumentID,
  schemaType: SearchableType,
  language: string | undefined,
  docsCount: number
): SyncOrAsyncValue<unknown> {
  if (isVectorType(schemaType)) {
    zbsearch.data.index.vectorIndexes[prop]?.node.remove(internalId)
    return
  }

  return zbsearch.index.removeUnstored?.(
    zbsearch.index,
    zbsearch.data.index,
    prop,
    id,
    internalId,
    schemaType,
    language,
    zbsearch.tokenizer,
    docsCount
  )
}

export function remove<T extends AnyZBSearch>(
  zbsearch: T,
  id: DocumentID,
  language?: string,
  skipHooks?: boolean
): Promise<boolean> | boolean {
  const asyncNeeded =
    isAsyncFunction(zbsearch.index.beforeRemove) ||
    isAsyncFunction(zbsearch.index.remove) ||
    isAsyncFunction(zbsearch.index.removeUnstored) ||
    isAsyncFunction(zbsearch.index.afterRemove)

  if (asyncNeeded) {
    return removeAsync(zbsearch, id, language, skipHooks)
  }

  return removeSync(zbsearch, id, language, skipHooks)
}

async function removeAsync<T extends AnyZBSearch>(
  zbsearch: T,
  id: DocumentID,
  language?: string,
  skipHooks?: boolean
): Promise<boolean> {
  let result = true
  const { index, docs } = zbsearch.data

  const doc = zbsearch.documentsStore.get(docs, id)
  if (!doc) {
    return false
  }

  const internalId = getInternalDocumentId(zbsearch.internalDocumentIDStore, id)
  const docId = getDocumentIdFromInternalId(zbsearch.internalDocumentIDStore, internalId)
  const docsCount = zbsearch.documentsStore.count(docs)

  if (!skipHooks) {
    await runSingleHook(zbsearch.beforeRemove, zbsearch, docId)
  }

  const indexableProperties = zbsearch.index.getSearchableProperties(index)
  const indexablePropertiesWithTypes = zbsearch.index.getSearchablePropertiesWithTypes(index)
  const values = zbsearch.getDocumentProperties(doc, indexableProperties)

  for (const prop of indexableProperties) {
    const value = values[prop]
    const schemaType = indexablePropertiesWithTypes[prop]

    if (typeof value === 'undefined') {
      // The value may be indexed but not stored (store.exclude, or vectors)
      await removeUnstoredValue(zbsearch, prop, id, internalId, schemaType, language, docsCount)
      continue
    }

    await zbsearch.index.beforeRemove?.(
      zbsearch.data.index,
      prop,
      docId,
      value,
      schemaType,
      language,
      zbsearch.tokenizer,
      docsCount
    )

    if (
      !(await zbsearch.index.remove(
        zbsearch.index,
        zbsearch.data.index,
        prop,
        id,
        internalId,
        value,
        schemaType,
        language,
        zbsearch.tokenizer,
        docsCount
      ))
    ) {
      result = false
    }

    await zbsearch.index.afterRemove?.(
      zbsearch.data.index,
      prop,
      docId,
      value,
      schemaType,
      language,
      zbsearch.tokenizer,
      docsCount
    )
  }

  const sortableProperties = await zbsearch.sorter.getSortableProperties(zbsearch.data.sorting)
  const sortableValues = await zbsearch.getDocumentProperties(doc, sortableProperties)
  const { unstored } = getStoreLayout(zbsearch)
  for (const prop of sortableProperties) {
    if (typeof sortableValues[prop] === 'undefined' && !unstored.has(prop)) {
      continue
    }

    zbsearch.sorter.remove(zbsearch.data.sorting, prop, id)
  }

  if (!skipHooks) {
    await runSingleHook(zbsearch.afterRemove, zbsearch, docId)
  }

  zbsearch.documentsStore.remove(zbsearch.data.docs, id, internalId)
  trackFreezeChange(zbsearch)

  return result
}

function removeSync<T extends AnyZBSearch>(
  zbsearch: T,
  id: DocumentID,
  language?: string,
  skipHooks?: boolean
): boolean {
  let result = true
  const { index, docs } = zbsearch.data

  const doc = zbsearch.documentsStore.get(docs, id)
  if (!doc) {
    return false
  }

  const internalId = getInternalDocumentId(zbsearch.internalDocumentIDStore, id)
  const docId = getDocumentIdFromInternalId(zbsearch.internalDocumentIDStore, internalId)
  const docsCount = zbsearch.documentsStore.count(docs)

  if (!skipHooks) {
    runSingleHook(zbsearch.beforeRemove, zbsearch, docId)
  }

  const indexableProperties = zbsearch.index.getSearchableProperties(index)
  const indexablePropertiesWithTypes = zbsearch.index.getSearchablePropertiesWithTypes(index)
  const values = zbsearch.getDocumentProperties(doc, indexableProperties)

  for (const prop of indexableProperties) {
    const value = values[prop]
    const schemaType = indexablePropertiesWithTypes[prop]

    if (typeof value === 'undefined') {
      // The value may be indexed but not stored (store.exclude, or vectors)
      removeUnstoredValue(zbsearch, prop, id, internalId, schemaType, language, docsCount)
      continue
    }

    zbsearch.index.beforeRemove?.(
      zbsearch.data.index,
      prop,
      docId,
      value,
      schemaType,
      language,
      zbsearch.tokenizer,
      docsCount
    )

    if (
      !zbsearch.index.remove(
        zbsearch.index,
        zbsearch.data.index,
        prop,
        id,
        internalId,
        value,
        schemaType,
        language,
        zbsearch.tokenizer,
        docsCount
      )
    ) {
      result = false
    }

    zbsearch.index.afterRemove?.(
      zbsearch.data.index,
      prop,
      docId,
      value,
      schemaType,
      language,
      zbsearch.tokenizer,
      docsCount
    )
  }

  const sortableProperties = zbsearch.sorter.getSortableProperties(zbsearch.data.sorting)
  const sortableValues = zbsearch.getDocumentProperties(doc, sortableProperties)
  const { unstored } = getStoreLayout(zbsearch)
  for (const prop of sortableProperties) {
    if (typeof sortableValues[prop] === 'undefined' && !unstored.has(prop)) {
      continue
    }

    zbsearch.sorter.remove(zbsearch.data.sorting, prop, id)
  }

  if (!skipHooks) {
    runSingleHook(zbsearch.afterRemove, zbsearch, docId)
  }

  zbsearch.documentsStore.remove(zbsearch.data.docs, id, internalId)
  trackFreezeChange(zbsearch)

  return result
}

function getDocumentIdForHooks<T extends AnyZBSearch>(zbsearch: T, id: DocumentID): string {
  const store = zbsearch.internalDocumentIDStore
  const internalId = findInternalDocumentId(store, id)
  return internalId === undefined ? id.toString() : getDocumentIdFromInternalId(store, internalId)
}

export function removeMultiple<T extends AnyZBSearch>(
  zbsearch: T,
  ids: DocumentID[],
  batchSize?: number,
  language?: string,
  skipHooks?: boolean
): Promise<number> | number {
  const asyncNeeded =
    isAsyncFunction(zbsearch.index.beforeRemove) ||
    isAsyncFunction(zbsearch.index.remove) ||
    isAsyncFunction(zbsearch.index.removeUnstored) ||
    isAsyncFunction(zbsearch.index.afterRemove) ||
    isAsyncFunction(zbsearch.beforeRemoveMultiple) ||
    isAsyncFunction(zbsearch.afterRemoveMultiple)

  if (asyncNeeded) {
    return removeMultipleAsync(zbsearch, ids, batchSize, language, skipHooks)
  }

  return removeMultipleSync(zbsearch, ids, batchSize, language, skipHooks)
}

async function removeMultipleAsync<T extends AnyZBSearch>(
  zbsearch: T,
  ids: DocumentID[],
  batchSize?: number,
  language?: string,
  skipHooks?: boolean
): Promise<number> {
  let result = 0

  if (!batchSize) {
    batchSize = 1000
  }

  const docIdsForHooks = skipHooks ? [] : ids.map((id) => getDocumentIdForHooks(zbsearch, id))

  if (!skipHooks) {
    await runMultipleHook(zbsearch.beforeRemoveMultiple, zbsearch, docIdsForHooks)
  }

  await new Promise<void>((resolve, reject) => {
    let i = 0
    async function _removeMultiple() {
      const batch = ids.slice(i * batchSize!, ++i * batchSize!)

      if (!batch.length) {
        return resolve()
      }

      for (const doc of batch) {
        try {
          if (await remove(zbsearch, doc, language, skipHooks)) {
            result++
          }
        } catch (err) {
          reject(err)
        }
      }

      setTimeout(_removeMultiple, 0)
    }

    setTimeout(_removeMultiple, 0)
  })

  if (!skipHooks) {
    await runMultipleHook(zbsearch.afterRemoveMultiple, zbsearch, docIdsForHooks)
  }

  return result
}

function removeMultipleSync<T extends AnyZBSearch>(
  zbsearch: T,
  ids: DocumentID[],
  batchSize?: number,
  language?: string,
  skipHooks?: boolean
): number {
  let result = 0

  if (!batchSize) {
    batchSize = 1000
  }

  const docIdsForHooks = skipHooks ? [] : ids.map((id) => getDocumentIdForHooks(zbsearch, id))

  if (!skipHooks) {
    runMultipleHook(zbsearch.beforeRemoveMultiple, zbsearch, docIdsForHooks)
  }

  for (let i = 0; i < ids.length; i += batchSize) {
    const batch = ids.slice(i, i + batchSize)

    for (const doc of batch) {
      if (remove(zbsearch, doc, language, skipHooks)) {
        result++
      }
    }
  }

  if (!skipHooks) {
    runMultipleHook(zbsearch.afterRemoveMultiple, zbsearch, docIdsForHooks)
  }

  return result
}
