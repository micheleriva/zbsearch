import { components } from 'zbsearch'

import { badRequest } from './errors.js'
import type { BufferOp, IndexMeta, SkippedDocument } from './types.js'

function findDocumentError(meta: IndexMeta, id: unknown, doc: unknown): string | undefined {
  if (typeof id !== 'string' || id === '') {
    return 'Document id must be a non-empty string'
  }

  if (typeof doc !== 'object' || doc === null || Array.isArray(doc)) {
    return `Document "${id}" must be an object`
  }

  try {
    const property = components.validateSchema({ ...doc, id }, meta.schema ?? {})
    return property && `Document "${id}" does not match the index schema on property "${property}"`
  } catch (err) {
    return `Document "${id}" does not match the index schema: ${(err as Error).message}`
  }
}

export function assertValidDocument(meta: IndexMeta, id: unknown, doc: unknown): void {
  const error = findDocumentError(meta, id, doc)
  if (error) {
    throw badRequest(error)
  }
}

export function dropInvalidOps(meta: IndexMeta, ops: BufferOp[]): { ops: BufferOp[]; skipped: SkippedDocument[] } {
  const skipped: SkippedDocument[] = []

  const valid = ops.filter((op) => {
    const reason = op.op === 'upsert' ? findDocumentError(meta, op.id, op.doc) : undefined
    if (reason) {
      skipped.push({ indexId: meta.id, id: String(op.id), reason })
    }
    return !reason
  })

  return { ops: valid, skipped }
}
