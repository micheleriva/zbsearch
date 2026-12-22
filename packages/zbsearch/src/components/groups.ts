import { createError } from '../errors.js'
import { getNested, intersect, safeArrayPush } from '../utils.js'
import type {
  AnyDocument,
  AnyZBSearch,
  GroupByParams,
  GroupResult,
  Reduce,
  Result,
  ScalarSearchableValue,
  TokenScore,
  TypedDocument
} from '../types.js'
import { getDocumentIdFromInternalId } from './internal-document-id-store.js'
import { assertPropertyIsStored } from './store.js'

interface Group {
  values: ScalarSearchableValue[]
  indexes: number[]
}

const DEFAULT_REDUCE: Reduce<Result<AnyDocument>[]> = {
  reducer: (_, acc, res, index) => {
    acc[index] = res
    return acc
  },
  getInitialValue: (length) => Array.from({ length })
}

const ALLOWED_TYPES = ['string', 'number', 'boolean']

export function getGroups<T extends AnyZBSearch, ResultDocument = TypedDocument<T>>(
  zbsearch: T,
  results: TokenScore[],
  groupBy: GroupByParams<T, ResultDocument>
): GroupResult<ResultDocument> {
  const properties = groupBy.properties
  const propertiesLength = properties.length

  const schemaProperties = zbsearch.index.getSearchablePropertiesWithTypes(zbsearch.data.index)
  for (let i = 0; i < propertiesLength; i++) {
    const property = properties[i]
    if (typeof schemaProperties[property] === 'undefined') {
      throw createError('UNKNOWN_GROUP_BY_PROPERTY', property)
    }
    if (!ALLOWED_TYPES.includes(schemaProperties[property])) {
      throw createError('INVALID_GROUP_BY_PROPERTY', property, ALLOWED_TYPES.join(', '), schemaProperties[property])
    }
    assertPropertyIsStored(zbsearch, property, 'groupBy')
  }

  const allIDs = results.map(([id]) => getDocumentIdFromInternalId(zbsearch.internalDocumentIDStore, id))

  const allDocs = zbsearch.documentsStore.getMultiple(zbsearch.data.docs, allIDs)
  const allDocsLength = allDocs.length

  // For each property, the indexes of the documents that have each value, in the original order
  const indexesByValue: Map<ScalarSearchableValue, number[]>[] = []
  for (let i = 0; i < propertiesLength; i++) {
    const groupByKey = properties[i]
    const perValue = new Map<ScalarSearchableValue, number[]>()

    for (let j = 0; j < allDocsLength; j++) {
      const value = getNested<ScalarSearchableValue>(allDocs[j] as object, groupByKey)
      // we don't want to consider undefined values
      if (typeof value === 'undefined') {
        continue
      }

      const indexes = perValue.get(value)
      if (indexes) {
        indexes.push(j)
      } else {
        perValue.set(value, [j])
      }
    }

    indexesByValue.push(perValue)
  }

  const listOfValues = indexesByValue.map((perValue) => Array.from(perValue.keys()))
  const returnedCount = groupBy.maxResult || Number.MAX_SAFE_INTEGER

  const combinations = calculateCombination(listOfValues)
  const combinationsLength = combinations.length

  const groups: Group[] = []
  for (let i = 0; i < combinationsLength; i++) {
    const combination = combinations[i]
    const combinationLength = combination.length

    const group: Group = {
      values: [],
      indexes: []
    }
    const indexes: number[][] = []
    for (let j = 0; j < combinationLength; j++) {
      const value = combination[j]
      indexes.push(indexesByValue[j].get(value)!)
      group.values.push(value)
    }
    // We leverage on the index to sort the results by the original order,
    // which is already sorted by the sortBy algorithm: the first ones are the ones to return
    group.indexes = intersect(indexes)
      .sort((a, b) => a - b)
      .slice(0, returnedCount)

    // don't generate empty groups
    if (group.indexes.length === 0) {
      continue
    }

    groups.push(group)
  }

  const groupsLength = groups.length
  const res: GroupResult<ResultDocument> = Array.from({ length: groupsLength })
  for (let i = 0; i < groupsLength; i++) {
    const group = groups[i]

    const reduce = (groupBy.reduce || DEFAULT_REDUCE) as Reduce<Result<ResultDocument>[]>

    const docs = group.indexes.map((index) => {
      return {
        id: allIDs[index],
        score: results[index][1],
        document: allDocs[index]!
      }
    })

    const func = reduce.reducer.bind(null, group.values)
    const initialValue = reduce.getInitialValue(group.indexes.length)
    const aggregationValue = docs.reduce(func, initialValue)

    res[i] = {
      values: group.values,
      result: aggregationValue
    }
  }

  return res
}

function calculateCombination(arrs: ScalarSearchableValue[][], index = 0): ScalarSearchableValue[][] {
  if (index + 1 === arrs.length) return arrs[index].map((item) => [item])

  const head = arrs[index]
  const c = calculateCombination(arrs, index + 1)

  const combinations: ScalarSearchableValue[][] = []
  for (const value of head) {
    for (const combination of c) {
      const result = [value]

      safeArrayPush(result, combination)

      combinations.push(result)
    }
  }

  return combinations
}
