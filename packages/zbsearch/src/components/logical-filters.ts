import { setIntersection } from '../utils.js'
import type { InternalDocumentID, InternalDocumentIDStore } from './internal-document-id-store.js'

type Filters = Record<string, any>

export function searchLogicalFilters(
  filters: Filters,
  sharedInternalDocumentStore: InternalDocumentIDStore,
  searchProperties: (properties: Filters) => Set<InternalDocumentID>
): Set<InternalDocumentID> {
  const searchFilters = (nested: Filters) => searchLogicalFilters(nested, sharedInternalDocumentStore, searchProperties)
  const { and, or, not, ...properties } = filters
  const results: Set<InternalDocumentID>[] = []

  if (Array.isArray(and)) {
    results.push(setIntersection(...and.map(searchFilters)))
  } else if ('and' in filters) {
    properties.and = and
  }

  if (Array.isArray(or)) {
    results.push(new Set(or.flatMap((filter) => Array.from(searchFilters(filter)))))
  } else if ('or' in filters) {
    properties.or = or
  }

  if (not) {
    const excluded = searchFilters(not)
    const included = new Set<InternalDocumentID>()
    for (let id = 1; id <= sharedInternalDocumentStore.internalIdToId.length; id++) {
      if (!excluded.has(id)) {
        included.add(id)
      }
    }
    results.push(included)
  } else if ('not' in filters) {
    properties.not = not
  }

  if (results.length === 0 || Object.keys(properties).length > 0) {
    results.push(searchProperties(properties))
  }

  return setIntersection(...results)
}
