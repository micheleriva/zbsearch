import { type AnyDocument, type AnySchema, type AnyZBSearch, type SearchableType, components, create } from 'zbsearch'
import { inferSchemaFromDocument } from 'zbsearch/internals'

import { badRequest } from './errors.js'
import { isShardGroupMeta } from './shards.js'
import type { BufferOp, IndexMeta, SkippedDocument } from './types.js'

type WriteOp = Pick<BufferOp, 'op' | 'id'> & { doc?: unknown }

export function infersSchema(meta: IndexMeta): boolean {
  return meta.settings.inferSchema ?? meta.schema === undefined
}

function schemaFromTypes(types: Record<string, string>): AnySchema {
  const schema: AnySchema = {}

  for (const [path, type] of Object.entries(types)) {
    const keys = path.split('.')
    const property = keys.pop()!
    let parent = schema

    for (const key of keys) {
      if (!Object.hasOwn(parent, key)) {
        parent[key] = {}
      }
      parent = parent[key] as AnySchema
    }
    parent[property] = type as AnySchema[string]
  }

  return schema
}

export function getSnapshotSchema(meta: IndexMeta, snapshotDb: AnyZBSearch | null): AnySchema {
  if (!infersSchema(meta) || !snapshotDb) {
    return meta.schema ?? {}
  }

  return schemaFromTypes(snapshotDb.index.getSearchablePropertiesWithTypes(snapshotDb.data.index))
}

function getWriteSchema(meta: IndexMeta): AnySchema {
  return (infersSchema(meta) && meta.inferredSchema) || (meta.schema ?? {})
}

export function getIndexableProperties(
  doc: AnyDocument,
  types: Record<string, SearchableType>,
  paths: string[]
): Record<string, any> {
  const properties: Record<string, any> = {}

  for (const path of paths) {
    try {
      const value = components.getDocumentProperties(doc, [path])[path]
      if (value !== undefined && !components.validateSchema({ [path]: value } as any, { [path]: types[path] })) {
        properties[path] = value
      }
    } catch {
      continue
    }
  }

  return properties
}

class DocumentChecker {
  private db: AnyZBSearch

  constructor(
    private readonly meta: IndexMeta,
    schema: AnySchema
  ) {
    this.db = this.createDb(schema)
  }

  get schema(): AnySchema {
    return this.db.schema
  }

  findError(id: unknown, doc: unknown): string | undefined {
    if (typeof id !== 'string' || id === '') {
      return 'Document id must be a non-empty string'
    }

    if (typeof doc !== 'object' || doc === null || Array.isArray(doc)) {
      return `Document "${id}" must be an object`
    }

    try {
      const property = this.findInvalidProperty({ ...doc, id })
      return property && `Document "${id}" does not match the index schema on property "${property}"`
    } catch (err) {
      return `Document "${id}" does not match the index schema: ${(err as Error).message}`
    }
  }

  private findInvalidProperty(row: { id: string; [key: string]: any }): string | undefined {
    const invalid = components.validateSchema(row, this.schema)
    if (invalid || !this.db.inferSchema) {
      return invalid
    }

    const previousSchema = structuredClone(this.schema)
    if (!inferSchemaFromDocument(this.db, row)) {
      return undefined
    }

    const inconsistent = components.validateSchema(row, this.schema)
    if (inconsistent) {
      this.db = this.createDb(previousSchema)
    }
    return inconsistent
  }

  private createDb(schema: AnySchema): AnyZBSearch {
    return create({
      schema: structuredClone(schema),
      inferSchema: infersSchema(this.meta) && !isShardGroupMeta(this.meta)
    })
  }
}

export function assertValidOps(meta: IndexMeta, ops: WriteOp[]): void {
  const checker = new DocumentChecker(meta, getWriteSchema(meta))

  for (const op of ops) {
    const error = op.op === 'upsert' ? checker.findError(op.id, op.doc) : undefined
    if (error) {
      throw badRequest(error)
    }
  }
}

export function dropInvalidOps(
  meta: IndexMeta,
  ops: BufferOp[],
  schema: AnySchema
): { ops: BufferOp[]; skipped: SkippedDocument[]; schema: AnySchema } {
  const checker = new DocumentChecker(meta, schema)
  const skipped: SkippedDocument[] = []

  const valid = ops.filter((op) => {
    const reason = op.op === 'upsert' ? checker.findError(op.id, op.doc) : undefined
    if (reason) {
      skipped.push({ indexId: meta.id, id: String(op.id), reason })
    }
    return !reason
  })

  return { ops: valid, skipped, schema: checker.schema }
}

export function trackInferredSchema(meta: IndexMeta, ops: BufferOp[]): void {
  if (infersSchema(meta) && meta.inferredSchema) {
    meta.inferredSchema = dropInvalidOps(meta, ops, meta.inferredSchema).schema
  }
}

export function settleInferredSchema(meta: IndexMeta, schema: AnySchema | undefined, pendingOps: number): void {
  if (!infersSchema(meta)) {
    delete meta.inferredSchema
  } else if (!meta.inferredSchema && pendingOps === 0) {
    // With pending operations the types they add are not known yet: the next rebuild settles them
    meta.inferredSchema = schema
  }
}
