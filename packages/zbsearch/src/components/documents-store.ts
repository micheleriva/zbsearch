import type { Optional } from '../types.js'
import { AnyDocument, AnyDocumentStore, AnyZBSearch, IDocumentsStore, TypedDocument } from '../types.js'
import {
  DocumentID,
  InternalDocumentID,
  InternalDocumentIDStore,
  findInternalDocumentId
} from './internal-document-id-store.js'

export interface DocumentsStore extends AnyDocumentStore {
  sharedInternalDocumentStore: InternalDocumentIDStore
  docs: Record<InternalDocumentID, AnyDocument>
  count: number
}

export function create<T extends AnyZBSearch>(
  _: T,
  sharedInternalDocumentStore: InternalDocumentIDStore
): DocumentsStore {
  return {
    sharedInternalDocumentStore,
    docs: {},
    count: 0
  }
}

export function get<T extends AnyZBSearch, ResultDocument extends TypedDocument<T>>(
  store: DocumentsStore,
  id: DocumentID
): Optional<ResultDocument> {
  const internalId = findInternalDocumentId(store.sharedInternalDocumentStore, id)

  return internalId === undefined ? undefined : (store.docs[internalId] as Optional<ResultDocument>)
}

export function getMultiple<T extends AnyZBSearch, ResultDocument extends TypedDocument<T>>(
  store: DocumentsStore,
  ids: DocumentID[]
): Optional<ResultDocument>[] {
  const idsLength = ids.length
  const found: (ResultDocument | undefined)[] = Array.from({ length: idsLength })

  for (let i = 0; i < idsLength; i++) {
    const internalId = findInternalDocumentId(store.sharedInternalDocumentStore, ids[i])
    found[i] = internalId === undefined ? undefined : (store.docs[internalId] as ResultDocument)
  }

  return found
}

export function getAll<T extends AnyZBSearch, ResultDocument extends TypedDocument<T>>(
  store: DocumentsStore
): Record<InternalDocumentID, ResultDocument> {
  return store.docs
}

export function store(
  store: DocumentsStore,
  id: DocumentID,
  internalId: InternalDocumentID,
  doc: AnyDocument
): boolean {
  if (typeof store.docs[internalId] !== 'undefined') {
    return false
  }

  store.docs[internalId] = doc
  store.count++

  return true
}

export function remove(store: DocumentsStore, id: DocumentID): boolean {
  const internalId = findInternalDocumentId(store.sharedInternalDocumentStore, id)

  if (internalId === undefined || typeof store.docs[internalId] === 'undefined') {
    return false
  }

  delete store.docs[internalId]
  store.count--

  return true
}

export function count(store: DocumentsStore): number {
  return store.count
}

export function load<R = unknown>(sharedInternalDocumentStore: InternalDocumentIDStore, raw: R): DocumentsStore {
  const rawDocument = raw as DocumentsStore

  return {
    docs: rawDocument.docs,
    count: rawDocument.count,
    sharedInternalDocumentStore
  }
}

export function save<R = unknown>(store: DocumentsStore): R {
  return {
    docs: store.docs,
    count: store.count
  } as R
}

export function createDocumentsStore(): IDocumentsStore<DocumentsStore> {
  return {
    create,
    get,
    getMultiple,
    getAll,
    store,
    remove,
    count,
    load,
    save
  }
}
