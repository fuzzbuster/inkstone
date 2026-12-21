import worker from '../../src/worker/index'
import type { Env } from '../../src/worker/env'

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext) {
    const binding = env.OAUTH_KV
    const stale = request.headers.get('X-Test-Stale-KV')
    const kv = {
      get: binding.get.bind(binding),
      put: binding.put.bind(binding),
      list: (options?: KVNamespaceListOptions) => stale === 'list' && options?.prefix?.startsWith('grant:')
        ? Promise.resolve({ keys: [], list_complete: true, cacheStatus: null })
        : binding.list(options),
      delete: (key: string) => stale === 'delete' ? Promise.resolve() : binding.delete(key),
    }
    return worker.fetch(request, { ...env, OAUTH_KV: kv as KVNamespace }, ctx)
  },
}
