import { EdgeApiError as EdgeApiErrorClass } from './errors.js'
import type { WalCoordinator } from './coordinator.js'
import type { ObjectStorage, ShardCache } from './storage.js'
import {
  bufferDelete,
  bufferBatch,
  bufferUpsert,
  createIndex,
  getIndexManifest,
  getStatus,
  maybeScheduleRebuild,
  rebuildIndex,
  runSearch,
  type CreateIndexInput,
  type ScheduleRebuildOptions,
  type SearchInput,
  type SearchOptions,
  type SnapshotDbCacheOptions
} from './service.js'
import { deleteIndexMeta, getIndexMeta, listIndexMetas, saveIndexMeta } from './registry.js'
import { isShardGroupMeta, physicalShardIds, shardIndexIds } from './shards.js'
import type { IndexSettings } from './types.js'

export interface RouterContext {
  storage: ObjectStorage
  cache: ShardCache
  /** @deprecated Full-access key kept for backwards compatibility. Prefer writeApiKey + readApiKey. */
  apiKey?: string
  readApiKey?: string
  writeApiKey?: string
  scheduleBackground?: ScheduleRebuildOptions['schedule']
  rebuildThresholdOps?: number
  builderWebhookUrl?: string
  snapshotCache?: SnapshotDbCacheOptions
  walCoordinator?: WalCoordinator
  shardSearchExecutor?: SearchOptions['executeShardSearch']
}

function scheduleOptions(ctx: RouterContext): ScheduleRebuildOptions {
  return {
    schedule: ctx.scheduleBackground,
    threshold: ctx.rebuildThresholdOps,
    builderWebhookUrl: ctx.builderWebhookUrl,
    walCoordinator: ctx.walCoordinator,
    source: 'threshold'
  }
}

async function afterBufferedWrite(ctx: RouterContext, indexId: string): Promise<void> {
  await maybeScheduleRebuild(ctx.storage, indexId, scheduleOptions(ctx))
}

export interface HttpRequest {
  method: string
  pathname: string
  searchParams: URLSearchParams
  headers: Headers
  json<T>(): Promise<T>
}

export interface HttpResponse {
  status: number
  headers?: Record<string, string>
  body?: unknown
}

function json(status: number, body: unknown): HttpResponse {
  return {
    status,
    headers: { 'content-type': 'application/json' },
    body
  }
}

function writeKey(ctx: RouterContext): string | undefined {
  return ctx.writeApiKey ?? ctx.apiKey
}

function readKey(ctx: RouterContext): string | undefined {
  return ctx.readApiKey ?? writeKey(ctx)
}

function bearerToken(req: HttpRequest): string | null {
  const auth = req.headers.get('authorization')
  return auth?.startsWith('Bearer ') ? auth.slice('Bearer '.length) : null
}

function ensureReadAuth(ctx: RouterContext, req: HttpRequest): void {
  const key = readKey(ctx)
  if (!key) {
    return
  }
  const token = bearerToken(req)
  const admin = writeKey(ctx)
  if (token === key || (admin !== undefined && token === admin)) {
    return
  }
  throw new EdgeApiErrorClass(401, 'UNAUTHORIZED', 'Invalid or missing API key')
}

function ensureWriteAuth(ctx: RouterContext, req: HttpRequest): void {
  const key = writeKey(ctx)

  if (!key) {
    if (ctx.readApiKey) {
      throw new EdgeApiErrorClass(403, 'FORBIDDEN', 'Writes are disabled: no write API key configured')
    }
    return
  }

  if (bearerToken(req) !== key) {
    throw new EdgeApiErrorClass(401, 'UNAUTHORIZED', 'Invalid or missing write API key')
  }
}

const WRITE_METHODS = new Set(['PUT', 'PATCH', 'DELETE'])

function isWriteRoute(req: HttpRequest): boolean {
  if (WRITE_METHODS.has(req.method)) {
    return true
  }

  return req.method === 'POST' && matchPath(req.pathname, '/v1/indexes/:indexId/search') === null
}

function matchPath(pathname: string, pattern: string): Record<string, string> | null {
  const patternParts = pattern.split('/').filter(Boolean)
  const pathParts = pathname.split('/').filter(Boolean)
  if (patternParts.length !== pathParts.length) {
    return null
  }
  const params: Record<string, string> = {}
  for (let i = 0; i < patternParts.length; i++) {
    const part = patternParts[i]!
    const value = pathParts[i]!
    if (part.startsWith(':')) {
      params[part.slice(1)] = value
    } else if (part !== value) {
      return null
    }
  }
  return params
}

export async function handleRequest(ctx: RouterContext, req: HttpRequest): Promise<HttpResponse> {
  try {
    if (req.pathname === '/health') {
      return json(200, { ok: true })
    }

    if (req.pathname === '/v1/info') {
      return json(200, { name: 'zbsearch-edge', version: '0.1.0' })
    }

    if (isWriteRoute(req)) {
      ensureWriteAuth(ctx, req)
    } else {
      ensureReadAuth(ctx, req)
    }

    if (req.method === 'GET' && req.pathname === '/v1/indexes') {
      const indexes = await listIndexMetas(ctx.storage)
      const hidden = physicalShardIds(indexes)

      return json(200, { indexes: indexes.filter((meta) => !hidden.has(meta.id)) })
    }

    if (req.method === 'POST' && req.pathname === '/v1/indexes') {
      const body = await req.json<CreateIndexInput>()
      const index = await createIndex(ctx.storage, body)
      return json(201, index)
    }

    const indexMatch = matchPath(req.pathname, '/v1/indexes/:indexId')
    if (indexMatch) {
      const indexId = indexMatch.indexId!

      if (req.method === 'GET') {
        const meta = await getIndexMeta(ctx.storage, indexId)
        return json(200, meta)
      }

      if (req.method === 'PATCH') {
        const meta = await getIndexMeta(ctx.storage, indexId)
        const patch = await req.json<{ settings?: IndexSettings }>()

        meta.settings = { ...meta.settings, ...patch.settings }

        await saveIndexMeta(ctx.storage, meta)

        if (isShardGroupMeta(meta)) {
          for (const shardId of shardIndexIds(meta.id, meta.shards!.count)) {
            const shardMeta = await getIndexMeta(ctx.storage, shardId)
            shardMeta.settings = { ...shardMeta.settings, ...patch.settings }
            await saveIndexMeta(ctx.storage, shardMeta)
          }
        }
        return json(200, meta)
      }

      if (req.method === 'DELETE') {
        let groupShardIds: string[] = []

        try {
          const meta = await getIndexMeta(ctx.storage, indexId)
          if (isShardGroupMeta(meta)) {
            groupShardIds = shardIndexIds(meta.id, meta.shards!.count)
          }
        } catch (err) {
          if (!(err instanceof EdgeApiErrorClass && err.status === 404)) {
            throw err
          }
        }

        await deleteIndexMeta(ctx.storage, indexId)

        for (const shardId of groupShardIds) {
          await deleteIndexMeta(ctx.storage, shardId)
        }

        return json(202, { status: 'deleting', indexId })
      }
    }

    const statusMatch = matchPath(req.pathname, '/v1/indexes/:indexId/status')
    if (statusMatch && req.method === 'GET') {
      const status = await getStatus(ctx.storage, statusMatch.indexId!)
      return json(200, status)
    }

    const manifestMatch = matchPath(req.pathname, '/v1/indexes/:indexId/manifest')
    if (manifestMatch && req.method === 'GET') {
      const manifest = await getIndexManifest(ctx.storage, manifestMatch.indexId!)
      return json(200, manifest)
    }

    const rebuildMatch = matchPath(req.pathname, '/v1/indexes/:indexId/rebuild')
    if (rebuildMatch && req.method === 'POST') {
      const meta = await rebuildIndex(ctx.storage, rebuildMatch.indexId!, {
        walCoordinator: ctx.walCoordinator
      })
      return json(202, {
        status: 'rebuilt',
        indexId: meta.id,
        liveVersion: meta.liveVersion,
        ...(meta.skippedDocuments ? { skippedDocuments: meta.skippedDocuments } : {})
      })
    }

    const searchMatch = matchPath(req.pathname, '/v1/indexes/:indexId/search')
    if (searchMatch && req.method === 'POST') {
      const body = await req.json<SearchInput>()
      const results = await runSearch(ctx.storage, ctx.cache, searchMatch.indexId!, body, {
        snapshotCache: ctx.snapshotCache,
        executeShardSearch: ctx.shardSearchExecutor
      })
      return json(200, results)
    }

    const docCollectionMatch = matchPath(req.pathname, '/v1/indexes/:indexId/documents')
    if (docCollectionMatch && req.method === 'POST') {
      const body = await req.json<{ id: string; document: Record<string, unknown> }>()
      const result = await bufferUpsert(ctx.storage, docCollectionMatch.indexId!, body.id, body.document, {
        walCoordinator: ctx.walCoordinator
      })
      await afterBufferedWrite(ctx, docCollectionMatch.indexId!)
      return json(202, result)
    }

    const docMatch = matchPath(req.pathname, '/v1/indexes/:indexId/documents/:docId')
    if (docMatch) {
      const indexId = docMatch.indexId!
      const docId = docMatch.docId!

      if (req.method === 'PUT') {
        const body = await req.json<Record<string, unknown>>()
        const result = await bufferUpsert(ctx.storage, indexId, docId, body, {
          walCoordinator: ctx.walCoordinator
        })
        await afterBufferedWrite(ctx, indexId)
        return json(202, result)
      }

      if (req.method === 'DELETE') {
        const result = await bufferDelete(ctx.storage, indexId, docId, {
          walCoordinator: ctx.walCoordinator
        })
        await afterBufferedWrite(ctx, indexId)
        return json(202, result)
      }
    }

    const batchMatch = matchPath(req.pathname, '/v1/indexes/:indexId/documents/batch')
    if (batchMatch && req.method === 'POST') {
      const body = await req.json<{
        operations: Array<{ op: 'upsert'; id: string; doc: Record<string, unknown> } | { op: 'delete'; id: string }>
      }>()
      const indexId = batchMatch.indexId!
      const result = await bufferBatch(ctx.storage, indexId, body.operations, {
        walCoordinator: ctx.walCoordinator
      })
      await afterBufferedWrite(ctx, indexId)
      return json(202, result)
    }

    return json(404, { error: { code: 'NOT_FOUND', message: 'Route not found' } })
  } catch (err) {
    if (err instanceof EdgeApiErrorClass) {
      return json(err.status, err.toBody())
    }
    throw err
  }
}

export function toResponse(http: HttpResponse): Response {
  return new Response(http.body === undefined ? null : JSON.stringify(http.body), {
    status: http.status,
    headers: http.headers
  })
}
