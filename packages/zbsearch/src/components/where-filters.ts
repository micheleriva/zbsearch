import type { AnyZBSearch, WhereCondition } from '../types.js'
import type { InternalDocumentID } from './internal-document-id-store.js'

type LogicalFilters = { and?: unknown; or?: unknown; not?: unknown }

function hasNegation(filters: LogicalFilters | undefined): boolean {
  if (!filters || typeof filters !== 'object') {
    return false
  }
  if (filters.not) {
    return true
  }
  return [filters.and, filters.or].some((clauses) => Array.isArray(clauses) && clauses.some(hasNegation))
}

export function getWhereFiltersIDs<T extends AnyZBSearch>(
  zbsearch: T,
  where: Partial<WhereCondition<T['schema']>>,
  language: string | undefined
): Set<InternalDocumentID> {
  const ids = zbsearch.index.searchByWhereClause(zbsearch.data.index, zbsearch.tokenizer, where, language)
  const { documentsStore, internalDocumentIDStore } = zbsearch
  const { docs } = zbsearch.data

  // `not` starts from every internal ID, including the ones of removed documents
  if (!hasNegation(where) || documentsStore.count(docs) === internalDocumentIDStore.internalIdToId.length) {
    return ids
  }

  const liveIds = new Set<InternalDocumentID>()
  for (const id of ids) {
    if (documentsStore.get(docs, id) !== undefined) {
      liveIds.add(id)
    }
  }
  return liveIds
}
