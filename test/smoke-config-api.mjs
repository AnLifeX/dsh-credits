/**
 * 后端可视化配置与连接测试 API 冒烟测试:
 * 验证 /query-credits/config 的 GET/POST 路由与动态修改机制。
 * 运行: node test/smoke-config-api.mjs
 */
import assert from 'node:assert/strict'
import { EventEmitter, on } from 'node:events'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  apply,
  Config,
  buildCustomHttpRequest,
  buildProviderQuotaAdapter,
  collectQuotaFields,
  matchQuotaTemplateForProvider,
  normalizeCustomMetrics,
  normalizeTemplateUsage,
  readFetchResponseBody,
  MAX_QUOTA_RESPONSE_BYTES,
  quotaSourceFromProvider,
  resolveProviderQuotaSource,
  resolveQuotaSource,
} from '../src/index.js'

// 模拟 webServer 上下文与注册表
const testHome = await mkdtemp(join(tmpdir(), 'dsh-credits-test-'))
process.env.DSH_HOME = testHome
await mkdir(join(testHome, 'storages'))
await writeFile(join(testHome, 'storages', 'dsh-credits-spend.json'), JSON.stringify({ version: 1, sessions: {
  'old-fork': { currentModel: 'custom', currentProvider: 'work', last: { turn: 0, step: 0, key: '1' }, samples: {
    1: { t: 1, model: 'custom', provider: 'work', buckets: { uncachedInputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 } },
  } },
} }))
const routes = new Map()
const listeners = new Map()
const credentialSecrets = new Map()
const configEntry = { options: { id: 'dsh-credits', config: {} } }
let persistenceFailure = false
const editor = {
  entries: () => [configEntry],
  async edit(entry, change) {
    if (persistenceFailure) throw new Error('mock-config-write-failed')
    entry.options.config = structuredClone(change(entry.options.config))
  },
}
const accountChanges = new EventEmitter()
let accountEnabled = false
let accountBalance = async () => ({
  status: 'ready',
  value: [{ currency: 'CNY', balance: '10.50' }, { currency: 'USD', balance: '2' }],
  bonusWallets: [{ currency: 'CNY', balance: '6' }],
})
const accountClients = []
const accountService = {
  async getBalance(client) { accountClients.push(client); return accountBalance() },
  async *watch(signal) {
    for await (const [state] of on(accountChanges, 'change', { signal })) yield state
  },
}

const mockCtx = {
  get(key) {
    if (key === 'configEditor') return editor
    if (key === 'deepseekAccount') return accountService
    if (key === 'credentials') {
      return {
        async resolve(ref) {
          if (ref === 'DEEPSEEK_API_KEY') return { value: 'sk-mock-key-from-credentials' }
          if (credentialSecrets.has(ref)) return { value: credentialSecrets.get(ref), source: 'local' }
          return undefined
        },
        async describe(ref) {
          return { configured: credentialSecrets.has(ref), source: credentialSecrets.has(ref) ? 'local' : undefined, writable: true }
        },
        async set(ref, value) {
          credentialSecrets.set(ref, value)
        },
        async unset(ref) { credentialSecrets.delete(ref) },
        async readRecord(key) {
          if (key === 'llm-pi-ai/opencode-go') return { kind: 'api-key', key: 'sk-mock-opencode-record' }
          if (key === 'llm-pi-ai/go-work') return { kind: 'api-key', key: 'sk-go-work' }
          if (key === 'llm-pi-ai/go-personal') return { kind: 'api-key', key: 'sk-go-personal' }
          return undefined
        },
      }
    }
    if (key === 'llm') {
      return {
        listProviders: () => [
          ...(accountEnabled ? [{ id: 'deepseek-account', name: 'DeepSeek Account' }] : []),
          { id: 'opencode-go', name: 'OpenCode Go' },
          { id: 'go-work', name: 'Work Go' },
          { id: 'go-personal', name: 'Personal Go' },
          { id: 'siliconflow-cn', name: 'SiliconFlow CN' },
          { id: 'unsupported-route', name: 'Unsupported Route' },
        ],
        listConfigurableProviders: () => [
          { provider: 'opencode-go', displayName: 'OpenCode Go', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'opencode-go'] },
          { provider: 'go-work', displayName: 'Work Go', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'go-work'] },
          { provider: 'go-personal', displayName: 'Personal Go', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'go-personal'] },
          { provider: 'siliconflow-cn', displayName: 'SiliconFlow CN', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'siliconflow-cn'] },
          { provider: 'unsupported-route', displayName: 'Unsupported Route', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'unsupported-route'] },
        ],
      }
    }
    if (key === 'settings') {
      return {
        get(ns) {
          if (ns === 'llm-pi-ai') return { providers: {
            'opencode-go': { baseURL: 'https://opencode.ai/zen/go/v1' },
            'go-work': { baseURL: 'https://opencode.ai/zen/go/v1' },
            'go-personal': { baseURL: 'https://opencode.ai/zen/go/v1' },
            'siliconflow-cn': { baseURL: 'https://api.siliconflow.cn/v1' },
            'unsupported-route': { baseURL: 'https://example.invalid/v1' },
          } }
          return undefined
        },
      }
    }
    return undefined
  },
  logger: {
    warn() {},
    info() {},
    error() {},
  },
  on(event, listener) {
    listeners.set(event, listener)
    return () => {}
  },
  effect(fn) {
    fn()
  },
  inject(keys, fn) {
    if (keys.includes('deepseekAccount')) fn({ deepseekAccount: accountService, effect: (cb) => cb() })
    if (keys.includes('webServer')) {
      const webCtx = {
        effect(cb) { cb() },
        webServer: {
          register(def) {
            routes.set(def.path, def.handler)
          },
        },
      }
      fn(webCtx)
    }
    if (keys.includes('sessionProjections')) {
      const projCtx = {
        sessionProjections: {
          register(proj) {
            assert.ok(proj.stateSchema, `${proj.key} must provide a Session v2 stateSchema`)
            assert.ok(proj.wire?.viewSchema && typeof proj.wire.view === 'function', `${proj.key} must provide a client wire view`)
            proj.stateSchema.parse(proj.init())
            proj.wire.viewSchema.parse(proj.wire.view(proj.init()))
            mockCtx._projection = proj
          },
        },
      }
      fn(projCtx)
    }
  },
}

const customRequests = []
let httpCalls = 0

// 网络 stub: DeepSeek 返回余额, OpenCode Go 返回三个窗口用量。
globalThis.fetch = async (url, options = {}) => {
  httpCalls++
  const target = String(url)
  if (target.includes('opencode')) {
    const authorization = String(options.headers?.Authorization ?? '')
    const rollingPercent = authorization.includes('sk-go-work')
      ? 21
      : (authorization.includes('sk-go-personal') ? 34 : 9)
    return {
      ok: true,
      status: 200,
      json: async () => ({
        usage: {
          rolling: { status: 'ok', percent: rollingPercent, resetsAt: '2026-08-14T07:20:04.810Z' },
          weekly: { status: 'ok', percent: 12, resetsAt: '2026-08-17T00:00:00.810Z' },
          monthly: { status: 'ok', percent: 6, resetsAt: '2026-09-09T00:41:03.810Z' },
        },
      }),
    }
  }
  if (target.includes('custom-error.example.com')) {
    customRequests.push({ url: target, options })
    return {
      ok: false,
      status: 400,
      statusText: 'Bad Request',
      headers: new Headers({
        'content-type': 'application/json',
        'set-cookie': 'upstream-session=must-not-leak',
        'x-request-id': 'request-debug-123',
      }),
      text: async () => JSON.stringify({
        code: 'INVALID_SUBJECT',
        message: 'x-subject-id is required; received diagnostic-secret',
        session_token: 'response-secret-must-not-leak',
      }),
    }
  }
  if (target.includes('custom.example.com')) {
    customRequests.push({ url: target, options })
    return {
      ok: true,
      status: 200,
      json: async () => ({
        is_available: true,
        data: {
          remaining: 25,
          total: 100,
          resetsAt: '2026-08-17T00:00:00.000Z',
          wallets: [{ remaining: '2.5' }, { remaining: 4.0608 }],
        },
      }),
    }
  }
  return {
    ok: true,
    status: 200,
    json: async () => ({
      is_available: true,
      balance_infos: [{ currency: 'CNY', total_balance: '88.50', granted_balance: '0', topped_up_balance: '88.50' }],
    }),
  }
}

const initialConfig = {
  quotaSources: [
    { id: 'old-url-credentials', kind: 'metric', request: { url: 'https://old-user:old-password@example.com/quota', authStyle: 'none' } },
    { id: 'old-invalid-url', kind: 'metric', request: { url: 'https://old-user:old-password@', authStyle: 'none' } },
  ],
  enabled: false, // 旧配置不应阻止已由宿主启用的插件运行。
  provider: 'deepseek',
  apiKey: '',
  apiKeyRef: 'DEEPSEEK_API_KEY',
  baseUrl: 'https://api.deepseek.com',
  opencodeApiKey: '',
  opencodeApiKeyRef: 'OPENCODE_GO_API_KEY',
  opencodeBaseUrl: 'https://opencode.ai/zen/go/v1/usage',
  warningThreshold: 10,
  dangerThreshold: 5,
  refreshIntervalMs: 300000,
  clientPollIntervalMs: 30000,
  currency: 'CNY',
  prices: {
    'deepseek-chat': { cacheHit: 0.1, cacheMiss: 1, output: 2 },
  },
  defaultPrices: { cacheHit: 0.1, cacheMiss: 1, output: 2 },
}

apply(mockCtx, initialConfig)
listeners.get('session/event')({ id: 'old-fork' }, { type: 'session/end-seed', seq: 10, time: 1, data: { inherited: true } })

// Helper: 模拟 HTTP 请求触发 handler
function invokeRoute(path, method, body = null, query = '') {
  return new Promise((resolve, reject) => {
    const handler = routes.get(path)
    if (!handler) return reject(new Error('Route not found: ' + path))

    const req = new EventEmitter()
    req.method = method
    req.url = path + (query ? '?' + query : '')
    req.headers = { 'content-type': 'application/json' }

    let statusCode = 200
    let headers = {}
    let resBody = ''

    const res = {
      writeHead(code, hdrs) {
        statusCode = code
        headers = hdrs
      },
      end(chunk) {
        if (chunk) resBody += chunk
        try {
          const parsed = resBody ? JSON.parse(resBody) : null
          resolve({ status: statusCode, headers, data: parsed, text: resBody })
        } catch {
          resolve({ status: statusCode, headers, text: resBody })
        }
      },
    }

    handler(req, res).catch(reject)

    if (body !== null) {
      req.emit('data', Buffer.from(JSON.stringify(body)))
    }
    req.emit('end')
  })
}

async function runTests() {
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.equal((await invokeRoute('/query-credits/spend', 'GET', null, 'range=all')).data.calls, 0, 'hydrating an old cache must not restore inherited spend')
  listeners.get('session/event')({ id: 'old-fork' }, { type: 'assistant/message', seq: 11, time: 1, data: { turn: 0, step: 0, usage: { inputTokens: 1, outputTokens: 0 } } })
  assert.equal((await invokeRoute('/query-credits/spend', 'GET', null, 'range=all')).data.calls, 1)
  assert.equal(await readFetchResponseBody(new Response('余额')), '余额')
  assert.equal((await readFetchResponseBody(new Response('a'.repeat(MAX_QUOTA_RESPONSE_BYTES)))).length, MAX_QUOTA_RESPONSE_BYTES)
  let oversizedCancelled = false
  const oversized = new Response(new ReadableStream({
    pull(controller) { controller.enqueue(new Uint8Array(65536)) },
    cancel() { oversizedCancelled = true },
  }))
  await assert.rejects(readFetchResponseBody(oversized), /quota-response-too-large/)
  assert.equal(oversizedCancelled, true)
  await assert.rejects(readFetchResponseBody(new Response('x', { headers: { 'content-length': String(MAX_QUOTA_RESPONSE_BYTES + 1) } })), /quota-response-too-large/)
  for (const baseURL of ['https://api.deepseek.com', 'https://api.deepseek.com/v1/', 'https://api.deepseek.com/user/balance']) {
    const adapter = buildProviderQuotaAdapter({ id: 'deepseek', templateId: 'deepseek', baseURL }, { providerId: 'deepseek', sourceType: 'auto' })
    assert.equal(adapter.request.url, 'https://api.deepseek.com/user/balance')
  }
  assert.equal(buildProviderQuotaAdapter({ id: 'proxy', templateId: 'deepseek', baseURL: 'https://proxy.example/deepseek/v1?route=one' }, { providerId: 'proxy', sourceType: 'auto' }).request.url, 'https://proxy.example/deepseek/user/balance?route=one')
  assert.equal(matchQuotaTemplateForProvider('minimax', 'https://api.minimax.io/v1').id, 'minimax-en-coding')
  assert.equal(matchQuotaTemplateForProvider('zhipu', 'https://api.z.ai/api').id, 'zhipu-en-coding')
  assert.equal(matchQuotaTemplateForProvider('minimax-en', 'https://api.minimaxi.com/v1').id, 'minimax-cn-coding')
  assert.equal(matchQuotaTemplateForProvider('minimax', 'https://proxy.example/v1').id, 'minimax-cn-coding')
  assert.equal(matchQuotaTemplateForProvider('unknown', 'https://api.minimax.io.evil.example/v1'), null)
  assert.equal(matchQuotaTemplateForProvider('unknown', 'https://evil.example/api.minimax.io'), null)
  console.log('Testing /query-credits routes...')

  // 1. GET /query-credits/config
  const resGetConfig = await invokeRoute('/query-credits/config', 'GET')
  assert.equal(resGetConfig.status, 200)
  assert.equal(resGetConfig.data.ok, true)
  assert.doesNotMatch(JSON.stringify(resGetConfig.data), /old-user|old-password/)
  assert.equal(resGetConfig.data.config.quotaSources.find((source) => source.id === 'old-url-credentials').request.url, 'https://***:***@example.com/quota')
  assert.equal(resGetConfig.data.config.quotaSources.find((source) => source.id === 'old-invalid-url').request.url, '')
  assert.equal(resGetConfig.data.config.warningThreshold, 10)
  assert.equal(resGetConfig.data.config.dangerThreshold, 5)
  assert.equal(resGetConfig.data.config.currency, 'CNY')
  assert.equal(resGetConfig.data.config.provider, 'deepseek')
  assert.equal(resGetConfig.data.config.enabled, undefined)
  assert.equal(resGetConfig.data.config.quotaMode, 'follow')
  assert.equal(resGetConfig.data.config.showDock, true)
  assert.equal(resGetConfig.data.config.dockLayout, 'own')
assert.equal(resGetConfig.data.config.showCapsule, true)
assert.equal(resGetConfig.data.config.showPopover, true)
  assert.equal(resGetConfig.data.config.showTps, true)
  assert.equal(resGetConfig.data.config.opencodeBaseUrl, 'https://opencode.ai/zen/go/v1/usage')
  assert.ok(resGetConfig.data.config.quotaTemplates.some((template) => template.id === 'kimi-coding'))
  assert.ok(resGetConfig.data.config.quotaTemplates.some((template) => template.id === 'opencode-go'))
  assert.equal(resGetConfig.data.config.quotaTemplates.some((template) => template.id.startsWith('siliconflow-')), false)
  assert.deepEqual(new Set(resGetConfig.data.config.dshProviders.map((provider) => provider.id)), new Set([
    'opencode-go', 'go-work', 'go-personal', 'siliconflow-cn', 'unsupported-route',
  ]))
  assert.equal(resGetConfig.data.config.dshProviders.find((provider) => provider.id === 'opencode-go').credentialMode, 'record')
  assert.equal(resGetConfig.data.config.providerQuotas.find((binding) => binding.providerId === 'go-work').templateId, 'opencode-go')
  assert.equal(resGetConfig.data.config.providerQuotas.find((binding) => binding.providerId === 'unsupported-route').enabled, false)
  assert.equal(resGetConfig.data.config.providerQuotas.find((binding) => binding.providerId === 'siliconflow-cn').enabled, false)
  assert.equal(resGetConfig.data.config.providerQuotas.find((binding) => binding.providerId === 'siliconflow-cn').sourceType, 'custom')
  console.log('GET /query-credits/config passed')

  // 2. POST /query-credits/config 修改阈值与单价
  const resPostConfig = await invokeRoute('/query-credits/config', 'POST', {
    warningThreshold: 30,
    dangerThreshold: 15,
    currency: 'USD',
    clientPollIntervalMs: 15000,
    prices: {
      'deepseek-v4-flash': { cacheHit: 0.02, cacheMiss: 1, output: 2 }
    }
  })
  assert.equal(resPostConfig.status, 200)
  assert.equal(resPostConfig.data.ok, true)
  assert.equal(resPostConfig.data.config.warningThreshold, 30)
  assert.equal(resPostConfig.data.config.dangerThreshold, 15)
  assert.equal(resPostConfig.data.config.currency, 'USD')
  assert.equal(resPostConfig.data.config.clientPollIntervalMs, 15000)
  assert.deepEqual(Object.keys(resPostConfig.data.config.prices), ['deepseek-v4-flash'], 'prices should be completely replaced without deleted models')
  console.log('POST /query-credits/config passed (including model deletion test)')

  const resLegacyEur = await invokeRoute('/query-credits/config', 'POST', { currency: 'EUR' })
  assert.equal(resLegacyEur.status, 200)
  assert.equal(resLegacyEur.data.config.currency, 'USD', 'legacy EUR used USD prices and must migrate to the USD label')

  // 2.5 OpenCode Go: 切换 provider 并验证 usage 缓存与连通性测试
  const resOpenCode = await invokeRoute('/query-credits/config', 'POST', {
    provider: 'opencode-go',
    opencodeApiKey: 'sk-opencode-mock',
  })
  assert.equal(resOpenCode.status, 200)
  assert.equal(resOpenCode.data.ok, true)
  assert.equal(resOpenCode.data.config.provider, 'opencode-go')
  assert.equal(resOpenCode.data.config.hasOpencodeCustomKey, true)
  console.log('POST /query-credits/config (opencode-go) passed')

  const resOpenCodeQuota = await invokeRoute('/query-credits', 'GET')
  assert.ok(resOpenCodeQuota.data.provider.startsWith('provider:'))
  assert.ok(resOpenCodeQuota.data.defaultProvider.startsWith('provider:'))
  assert.equal(resOpenCodeQuota.data.providerQuotaMap['opencode-go'], 'provider:opencode-go')
  assert.equal(resOpenCodeQuota.data.providerQuotaMap['go-work'], 'provider:go-work')
  assert.equal(resOpenCodeQuota.data.providerQuotaMap['go-personal'], 'provider:go-personal')
  assert.equal(resOpenCodeQuota.data.providerQuotaMap['unsupported-route'], null)
  assert.equal(resOpenCodeQuota.data.usage.rolling.percent, 9)
  assert.equal(resOpenCodeQuota.data.usage.weekly.percent, 12)
  assert.equal(resOpenCodeQuota.data.usage.monthly.percent, 6)
  assert.equal(resOpenCodeQuota.data.views['provider:opencode-go'].usage.rolling.percent, 9)
  assert.equal(resOpenCodeQuota.data.views['provider:go-work'].usage.rolling.percent, 21)
  assert.equal(resOpenCodeQuota.data.views['provider:go-personal'].usage.rolling.percent, 34)
  console.log('GET /query-credits (opencode-go) passed')

  const resDeepseekView = await invokeRoute('/query-credits', 'GET', null, 'source=deepseek&force=1')
  assert.deepEqual(resDeepseekView.data.holidayCalendar.years, [2026, 2027])
  assert.ok(resDeepseekView.data.holidayCalendar.offDays.includes('2026-10-01'))
  assert.equal(resDeepseekView.data.holidayCalendar.offDays.includes('2026-10-10'), false)
  assert.ok(resDeepseekView.data.holidayCalendar.offDays.includes('2027-01-01'))
  assert.ok(resDeepseekView.data.holidayCalendar.offDays.includes('2027-02-05'))
  assert.equal(resDeepseekView.data.holidayCalendar.offDays.includes('2027-01-31'), false)
  assert.equal(resDeepseekView.data.provider, 'deepseek')
  assert.ok(resDeepseekView.data.defaultProvider.startsWith('provider:'))
  assert.ok(Array.isArray(resDeepseekView.data.balances))
  assert.equal(resDeepseekView.data.views['provider:opencode-go'].usage.rolling.percent, 9)
  console.log('GET /query-credits?source=deepseek passed')

  // 2.6 自定义 HTTP / JSONPath 额度源
  const resCustomPost = await invokeRoute('/query-credits/config', 'POST', {
    providerQuotas: [{
      providerId: 'unsupported-route',
      enabled: true,
      sourceType: 'custom',
      source: {
        id: 'custom-metric',
        name: 'Custom Metric',
        kind: 'metric',
        providerIds: [],
        default: false,
        enabled: true,
        request: {
          url: 'https://custom.example.com/quota',
          dshProvider: '',
          credentialMode: 'direct',
          authRef: '',
          authValue: '__SF_auth.session-token=session-secret',
          authStyle: 'cookie',
          headers: { 'x-subject-id': 'subject-123', 'x-api-key': 'header-secret' },
        },
        response: {
          metrics: [{
            key: 'remaining',
            label: '剩余额度',
            calculation: 'direct',
            valuePath: '$.data.remaining',
            totalPath: '$.data.total',
            unit: 'USD',
            resetsAtPath: '$.data.resetsAt',
          }, {
            key: 'vouchers',
            label: '可用代金券',
            valuePath: '$.data.wallets[*].remaining',
            aggregate: 'sum',
            scale: 1,
            offset: 0,
            unit: 'CNY',
          }],
        },
      },
    }],
  })
  assert.equal(resCustomPost.data.ok, true)
  const savedCustomBinding = resCustomPost.data.config.providerQuotas.find((binding) => binding.providerId === 'unsupported-route')
  assert.equal(savedCustomBinding.source.request.authValue, '', 'direct custom credentials must never be returned')
  assert.equal(savedCustomBinding.source.request.credentialConfigured, true, 'settings response should only report configured state')
  assert.match(savedCustomBinding.source.request.authRef, /^DSH_CREDITS_PROVIDER_UNSUPPORTED_ROUTE_[0-9A-F]{8}$/)
  assert.equal(credentialSecrets.get(savedCustomBinding.source.request.authRef), '__SF_auth.session-token=session-secret')
  assert.equal(savedCustomBinding.source.request.headers['x-subject-id'], 'subject-123')
  const headerRef = savedCustomBinding.source.request.headers['x-api-key']
  assert.match(headerRef, /^@credential:DSH_CREDITS_[0-9A-Z_]+$/)
  assert.equal(credentialSecrets.get(headerRef.slice('@credential:'.length)), 'header-secret')
  assert.equal(savedCustomBinding.source.response.metrics[0].calculation, 'direct')
  assert.equal(customRequests.at(-1).options.headers.Cookie, '__SF_auth.session-token=session-secret')
  assert.equal(customRequests.at(-1).options.headers['x-subject-id'], 'subject-123')
  assert.equal(customRequests.at(-1).options.headers['x-api-key'], 'header-secret', 'sensitive headers must resolve from credentials at request time')
  console.log('POST /query-credits/config (custom-metric) passed')

  const resCustom = await invokeRoute('/query-credits', 'GET', null, 'source=provider%3Aunsupported-route')
  assert.equal(resCustom.data.provider, 'provider:unsupported-route')
  assert.equal(resCustom.data.kind, 'metric')
  assert.equal(resCustom.data.metrics[0].value, 25)
  assert.equal(resCustom.data.metrics[0].total, 100)
  assert.equal(resCustom.data.metrics[0].unit, 'USD')
  assert.equal(resCustom.data.metrics[1].value, 6.5608)
  assert.equal(resCustom.data.views['provider:unsupported-route'].ok, true)
  assert.equal(resCustom.data.providerQuotaMap['unsupported-route'], 'provider:unsupported-route')
  console.log('GET /query-credits?source=provider:unsupported-route passed')

  const customBinding = resCustomPost.data.config.providerQuotas.find((binding) => binding.providerId === 'unsupported-route')
  const resCustomConn = await invokeRoute('/query-credits/test-connection', 'POST', { binding: customBinding })
  assert.equal(resCustomConn.status, 200)
  assert.equal(resCustomConn.data.ok, true)
  assert.equal(resCustomConn.data.metrics[0].value, 25)
  assert.equal(resCustomConn.data.metrics[1].value, 6.5608)
  assert.equal(customRequests.at(-1).options.headers.Cookie, '__SF_auth.session-token=session-secret', 'masked test drafts must reuse the saved credential')
  assert.ok(resCustomConn.data.availableFields.some((field) => field.path === '$.data.remaining'))
  assert.ok(resCustomConn.data.availableFields.some((field) => field.path === '$.data.wallets[*].remaining'))
  console.log('POST /query-credits/test-connection (custom-metric) passed')

  const resDisabledDraftError = await invokeRoute('/query-credits/test-connection', 'POST', {
    binding: {
      providerId: 'siliconflow-cn',
      enabled: false,
      sourceType: 'custom',
      source: {
        id: 'siliconflow-debug',
        name: '硅基流动-国内',
        kind: 'metric',
        enabled: true,
        providerIds: [],
        request: {
          method: 'POST',
          url: 'https://custom-error.example.com/quota',
          credentialMode: 'direct',
          authValue: '__SF_auth.session-token=diagnostic-secret',
          authStyle: 'cookie',
          headers: { 'x-subject-id': 'subject-123' },
          bodyType: 'json',
          body: '{"pageSize":1,"authorization":"body-secret"}',
        },
        response: {
          metrics: [{ key: 'remaining', label: '余额', valuePath: '$.balance', unit: 'CNY' }],
        },
      },
    },
  })
  assert.equal(resDisabledDraftError.status, 200)
  assert.equal(resDisabledDraftError.data.ok, false)
  assert.match(resDisabledDraftError.data.error, /SiliconFlow CN API HTTP 400 Bad Request/)
  assert.match(resDisabledDraftError.data.error, /x-subject-id is required/)
  assert.doesNotMatch(resDisabledDraftError.data.error, /diagnostic-secret/)
  assert.equal(resDisabledDraftError.data.diagnostics.redacted, true)
  assert.equal(resDisabledDraftError.data.diagnostics.request.url, 'https://custom-error.example.com/quota')
  assert.equal(resDisabledDraftError.data.diagnostics.request.method, 'POST')
  assert.equal(resDisabledDraftError.data.diagnostics.request.headers.Cookie, '***')
  assert.equal(resDisabledDraftError.data.diagnostics.request.headers['x-subject-id'], 'subject-123')
  assert.deepEqual(JSON.parse(resDisabledDraftError.data.diagnostics.request.body), { pageSize: 1, authorization: '***' })
  assert.equal(resDisabledDraftError.data.diagnostics.response.status, 400)
  assert.equal(resDisabledDraftError.data.diagnostics.response.statusText, 'Bad Request')
  assert.equal(resDisabledDraftError.data.diagnostics.response.headers['set-cookie'], '***')
  assert.equal(resDisabledDraftError.data.diagnostics.response.headers['x-request-id'], 'request-debug-123')
  assert.deepEqual(JSON.parse(resDisabledDraftError.data.diagnostics.response.body), {
    code: 'INVALID_SUBJECT',
    message: 'x-subject-id is required; received ***',
    session_token: '***',
  })
  const serializedDiagnostics = JSON.stringify(resDisabledDraftError.data.diagnostics)
  assert.doesNotMatch(serializedDiagnostics, /diagnostic-secret|body-secret|response-secret|upstream-session/)
  assert.equal(customRequests.at(-1).url, 'https://custom-error.example.com/quota', 'disabled draft must be tested directly instead of falling back to DeepSeek')
  console.log('disabled provider draft / redacted HTTP diagnostics passed')

  const beforeInvalidJsonFetch = globalThis.fetch
  try {
    for (const secret of ['z', 'zz', 'zzz']) {
      globalThis.fetch = async () => ({ ok: false, status: 400, headers: new Headers({ 'content-type': 'text/plain' }), text: async () => `invalid credential: ${secret}; try again` })
      const rejected = await invokeRoute('/query-credits/test-connection', 'POST', { binding: {
        ...customBinding, source: { ...customBinding.source, request: { url: 'https://example.com/quota', authStyle: 'bearer', credentialMode: 'direct', authValue: secret } },
      } })
      assert.doesNotMatch(rejected.data.error, new RegExp(secret))
      assert.equal(rejected.data.diagnostics.response.body, 'invalid credential: ***; try again')
    }
  } finally {
    globalThis.fetch = beforeInvalidJsonFetch
  }
  globalThis.fetch = async () => ({ ok: true, status: 200, headers: new Headers(), text: async () => 'not-json' })
  try {
    const invalidJson = await invokeRoute('/query-credits/test-connection', 'POST', { binding: customBinding })
    assert.equal(invalidJson.data.ok, false)
    assert.equal(invalidJson.data.error, 'quota-invalid-json', 'errors must be language-neutral for client i18n')
    assert.ok(invalidJson.data.diagnostics, 'invalid JSON must retain response diagnostics')
  } finally {
    globalThis.fetch = beforeInvalidJsonFetch
  }

  const overwriteBinding = structuredClone(customBinding)
  overwriteBinding.source.request.authValue = '__SF_auth.session-token=replaced-secret'
  const resOverwrite = await invokeRoute('/query-credits/config', 'POST', { providerQuotas: [overwriteBinding] })
  const overwrittenBinding = resOverwrite.data.config.providerQuotas.find((binding) => binding.providerId === 'unsupported-route')
  assert.equal(overwrittenBinding.source.request.authValue, '', 'overwritten credentials must remain write-only')
  assert.equal(overwrittenBinding.source.request.credentialConfigured, true)
  assert.equal(credentialSecrets.get(overwrittenBinding.source.request.authRef), '__SF_auth.session-token=replaced-secret')

  const resKeep = await invokeRoute('/query-credits/config', 'POST', { providerQuotas: [overwrittenBinding] })
  const keptBinding = resKeep.data.config.providerQuotas.find((binding) => binding.providerId === 'unsupported-route')
  assert.equal(credentialSecrets.get(keptBinding.source.request.authRef), '__SF_auth.session-token=replaced-secret', 'blank input must preserve the saved credential')
  const resOverwriteConn = await invokeRoute('/query-credits/test-connection', 'POST', { binding: keptBinding })
  assert.equal(resOverwriteConn.status, 200)
  assert.equal(customRequests.at(-1).options.headers.Cookie, '__SF_auth.session-token=replaced-secret')
  console.log('direct custom credential overwrite / blank-preserve passed')

  // 清空显式绑定，恢复按 DSH 供应商自动识别。
  const resResetConfig = await invokeRoute('/query-credits/config', 'POST', {
    quotaSources: [],
    providerQuotas: [],
  })
  assert.equal(resResetConfig.data.ok, true)

  assert.equal(quotaSourceFromProvider('opencode-go'), 'opencode-go')
  assert.equal(quotaSourceFromProvider('OPENCODE-GO'), 'opencode-go')
  assert.equal(quotaSourceFromProvider('deepseek'), 'deepseek')
  assert.equal(quotaSourceFromProvider('anthropic'), 'deepseek')
  assert.equal(quotaSourceFromProvider('openai'), 'deepseek')
  assert.equal(quotaSourceFromProvider('opencode'), 'deepseek')
  assert.equal(resolveQuotaSource('opencode-go', { quotaMode: 'follow', provider: 'deepseek' }), 'opencode-go')
  assert.equal(resolveQuotaSource('anthropic', { quotaMode: 'follow', provider: 'opencode-go' }), 'opencode-go')
  assert.equal(resolveQuotaSource('anthropic', { quotaMode: 'custom', provider: 'opencode-go' }), 'opencode-go')
  assert.equal(resolveQuotaSource('opencode-go', { quotaMode: 'custom', provider: 'deepseek' }), 'deepseek')
  console.log('quotaSourceFromProvider / resolveQuotaSource mapping passed')

  const providerBindings = [
    { providerId: 'go-work', enabled: true, sourceType: 'auto', adapterId: 'provider:go-work' },
    { providerId: 'go-personal', enabled: true, sourceType: 'provider', sourceProviderId: 'go-work' },
    { providerId: 'disabled-go', enabled: false, sourceType: 'auto', adapterId: 'provider:disabled-go' },
  ]
  assert.equal(resolveProviderQuotaSource('go-work', providerBindings), 'provider:go-work')
  assert.equal(resolveProviderQuotaSource('go-personal', providerBindings), 'provider:go-work')
  assert.equal(resolveProviderQuotaSource('disabled-go', providerBindings), null)
  assert.equal(resolveProviderQuotaSource('unknown', providerBindings), null)
  const workAdapter = buildProviderQuotaAdapter({
    id: 'go-work', name: 'Work Go', baseURL: 'https://opencode.ai/zen/go/v1', templateId: 'opencode-go',
  }, {
    providerId: 'go-work',
    enabled: true,
    sourceType: 'auto',
    thresholdsEnabled: true,
    thresholdMode: 'percent',
    warningThreshold: 20,
    dangerThreshold: 8,
    refreshIntervalMs: 60000,
  })
  assert.equal(workAdapter.id, 'provider:go-work')
  assert.equal(workAdapter.request.url, 'https://opencode.ai/zen/go/v1/usage')
  assert.equal(workAdapter.request.dshProvider, 'go-work')
  assert.equal(workAdapter.template, 'opencode-go')
  assert.equal(workAdapter.thresholdsEnabled, true)
  assert.equal(workAdapter.thresholdMode, 'percent')
  assert.equal(workAdapter.warningThreshold, 20)
  assert.equal(workAdapter.dangerThreshold, 8)
  assert.equal(workAdapter.refreshIntervalMs, 60000)
  console.log('provider-centric quota binding / reuse passed')

  // 供应商独立阈值与查询频率
  const resProviderThresholds = await invokeRoute('/query-credits/config', 'POST', {
    providerQuotas: [{
      providerId: 'unsupported-route',
      enabled: true,
      sourceType: 'custom',
      thresholdsEnabled: true,
      thresholdMode: 'value',
      warningThreshold: 30,
      dangerThreshold: 10,
      refreshIntervalMs: 60000,
      source: {
        id: 'custom-threshold-metric',
        name: 'Threshold Metric',
        kind: 'metric',
        providerIds: [],
        request: { url: 'https://custom.example.com/quota', authStyle: 'none' },
        response: {
          metrics: [{ key: 'remaining', label: '剩余额度', calculation: 'direct', valuePath: '$.data.remaining', unit: 'USD' }],
        },
      },
    }],
  })
  assert.equal(resProviderThresholds.data.ok, true)
  const thresholdBinding = resProviderThresholds.data.config.providerQuotas.find((binding) => binding.providerId === 'unsupported-route')
  assert.equal(thresholdBinding.thresholdsEnabled, true)
  assert.equal(thresholdBinding.thresholdMode, 'value')
  assert.equal(thresholdBinding.warningThreshold, 30)
  assert.equal(thresholdBinding.dangerThreshold, 10)
  assert.equal(thresholdBinding.refreshIntervalMs, 60000)
  const resThresholdView = await invokeRoute('/query-credits', 'GET', null, 'source=provider%3Aunsupported-route')
  assert.equal(resThresholdView.data.views['provider:unsupported-route'].thresholds.warning, 30)
  assert.equal(resThresholdView.data.views['provider:unsupported-route'].thresholds.danger, 10)
  assert.equal(resThresholdView.data.views['provider:unsupported-route'].thresholds.mode, 'value')
  assert.equal(resThresholdView.data.views['provider:unsupported-route'].refreshIntervalMs, 60000)
  console.log('provider-specific thresholds / refresh interval passed')

  assert.deepEqual(matchQuotaTemplateForProvider('my-kimi-route', 'https://api.kimi.com/coding/v1'), { builtin: false, id: 'kimi-coding' })
  assert.deepEqual(matchQuotaTemplateForProvider('deepseek-official'), { builtin: true, id: 'deepseek' })
  assert.deepEqual(matchQuotaTemplateForProvider('deepseek-account', 'https://api.deepseek.com'), { builtin: false, id: 'deepseek-account' })
  assert.deepEqual(matchQuotaTemplateForProvider('openrouter'), { builtin: false, id: 'openrouter-balance' })
  assert.equal(matchQuotaTemplateForProvider('siliconflow-cn', 'https://api.siliconflow.cn/v1'), null)
  assert.deepEqual(matchQuotaTemplateForProvider('custom-minimax', 'https://api.minimaxi.com/v1'), { builtin: false, id: 'minimax-cn-coding' })
  const kimi = normalizeTemplateUsage('kimi-coding', {
    limits: [{ detail: { limit: 100, remaining: 75, resetTime: 1787600000000 } }],
    usage: { limit: 1000, remaining: 900, resetTime: 1787800000000 },
  })
  assert.equal(kimi.rolling.percent, 25)
  assert.equal(kimi.weekly.percent, 10)
  const metrics = normalizeCustomMetrics({ used: 35, total: 100 }, {
    metrics: [{ key: 'quota', usedPath: '$.used', totalPath: '$.total', scale: 1 }],
  })
  assert.equal(metrics[0].value, 65)
  assert.equal(metrics[0].used, 35)
  const directMetric = normalizeCustomMetrics({ balance: 4.609838, used: 20.390162, total: 25 }, {
    metrics: [{ key: 'balance', calculation: 'direct', valuePath: '$.balance', usedPath: '$.used', totalPath: '$.total' }],
  })
  assert.equal(directMetric[0].value, 4.609838)
  assert.equal(directMetric[0].used, 0, 'direct mode must ignore a stale used field')
  assert.equal(directMetric[0].total, 25, 'direct mode may use total as its percentage baseline')
  const subtractMetric = normalizeCustomMetrics({ balance: 999, used: 35, total: 100 }, {
    metrics: [{ key: 'quota', calculation: 'subtract', valuePath: '$.balance', usedPath: '$.used', totalPath: '$.total' }],
  })
  assert.equal(subtractMetric[0].value, 65, 'explicit subtract mode must win over stale direct fields')
  assert.deepEqual(normalizeCustomMetrics({ balance: 123 }, {
    metrics: [{ key: 'unconfigured', valuePath: '', scale: 1 }],
  }), [], 'an unselected metric field must not be reported as zero')
  assert.deepEqual(normalizeCustomMetrics({ balance: 123 }, {
    metrics: [{ key: 'missing', valuePath: '$.missing', scale: 1 }],
  }), [], 'a missing metric field must not be reported as zero')
  const zeroMetric = normalizeCustomMetrics({ balance: 0 }, {
    metrics: [{ key: 'zero', valuePath: '$.balance', scale: 1 }],
  })
  assert.equal(zeroMetric[0].value, 0, 'a real numeric zero must remain visible')
  const overdrawnMetrics = normalizeCustomMetrics({ used: 120, total: 100 }, {
    metrics: [{ key: 'quota', calculation: 'subtract', usedPath: '$.used', totalPath: '$.total', scale: 1 }],
  })
  assert.equal(overdrawnMetrics[0].value, -20)
  const transformedMetrics = normalizeCustomMetrics({ items: [{ amount: '2.5' }, { amount: 4.0608 }] }, {
    metrics: [{ key: 'sum', valuePath: '$.items[*].amount', aggregate: 'sum', scale: 2, offset: 1 }],
  })
  assert.equal(transformedMetrics[0].value, 14.1216)
  const bearerRequest = buildCustomHttpRequest({ url: 'https://example.com/quota', authStyle: 'token' }, 'abc')
  for (const url of ['https://user:password@example.com/quota', 'https://user@example.com/quota']) {
    assert.throws(() => buildCustomHttpRequest({ url }), /quota-url-credentials-forbidden/)
    const rejected = await invokeRoute('/query-credits/test-connection', 'POST', { binding: {
      ...customBinding, source: { ...customBinding.source, request: { url, authStyle: 'none' } },
    } })
    assert.equal(rejected.data.error, 'quota-url-credentials-forbidden')
    assert.doesNotMatch(JSON.stringify(rejected.data), /password@example/)
  }
  assert.equal(bearerRequest.init.headers.Authorization, 'Token abc')
  const basicRequest = buildCustomHttpRequest({ url: 'https://example.com/quota', authStyle: 'basic' }, 'user:pass')
  assert.equal(basicRequest.init.headers.Authorization, `Basic ${Buffer.from('user:pass').toString('base64')}`)
  const jsonRequest = buildCustomHttpRequest({
    method: 'POST', url: 'https://example.com/quota', authStyle: 'json', authParam: 'access_token', bodyType: 'json', body: '{"page":1}',
  }, 'json-secret')
  assert.deepEqual(JSON.parse(jsonRequest.init.body), { page: 1, access_token: 'json-secret' })
  assert.deepEqual(collectQuotaFields({ data: { remaining: 20 }, access_token: 'must-not-leak' }), [
    { path: '$.data.remaining', value: 20, type: 'number' },
    { path: '$.access_token', value: 'must-not-leak', type: 'string' },
  ])
  const resetMetric = normalizeCustomMetrics({ remaining: 20, total: 100, resetAt: 1753000000 }, {
    metrics: [{ key: 'r', label: '剩余', calculation: 'direct', valuePath: '$.remaining', totalPath: '$.total', resetsAtPath: '$.resetAt', unit: '次' }],
  })
  assert.equal(resetMetric[0].resetsAt, new Date(1753000000 * 1000).toISOString(), 'numeric reset timestamps must normalize to ISO seconds')
  console.log('quota template parsing / field preview passed')

  const resQuotaMode = await invokeRoute('/query-credits/config', 'POST', {
    enabled: false,
    quotaMode: 'custom',
    showDock: false,
    dockLayout: 'shared',
    showCapsule: true,
    showPopover: false,
    showTps: false,
    prices: {
      'deepseek-v4-flash': { cacheHit: 0.02, cacheMiss: 1, output: 2 },
      'disabled-price-test': { cacheHit: 0.03, cacheMiss: 0.4, output: 0.8 },
    },
    defaultPrices: { cacheHit: 0.04, cacheMiss: 0.5, output: 0.9 },
  })
  assert.equal(resQuotaMode.data.config.quotaMode, 'custom', 'legacy enabled=false must not block config updates')
  assert.equal(resQuotaMode.data.config.enabled, undefined)
  assert.equal(resQuotaMode.data.config.showDock, false)
  assert.equal(resQuotaMode.data.config.dockLayout, 'shared')
  assert.equal(resQuotaMode.data.config.showCapsule, true)
  assert.equal(resQuotaMode.data.config.showPopover, false)
  assert.equal(resQuotaMode.data.config.showTps, false)
  assert.deepEqual(resQuotaMode.data.config.prices['disabled-price-test'], { cacheHit: 0.03, cacheMiss: 0.4, output: 0.8 }, 'legacy enabled=false should still allow model price updates')
  assert.deepEqual(resQuotaMode.data.config.defaultPrices, { cacheHit: 0.04, cacheMiss: 0.5, output: 0.9 }, 'legacy enabled=false should still allow default price updates')
  const resQuotaPayload = await invokeRoute('/query-credits', 'GET')
  assert.equal(resQuotaPayload.data.quotaMode, 'custom')
  assert.equal(resQuotaPayload.data.enabled, undefined)
  assert.equal(resQuotaPayload.data.showDock, false)
  assert.equal(resQuotaPayload.data.dockLayout, 'shared')
  assert.equal(resQuotaPayload.data.showPopover, false)
  assert.equal(resQuotaPayload.data.showTps, false)
  console.log('quotaMode / display flags config passed')

  const resOpenCodeConn = await invokeRoute('/query-credits/test-connection', 'POST', {
    provider: 'opencode-go',
    opencodeApiKey: 'sk-opencode-conn-test',
    timeoutMs: 1000,
  })
  assert.equal(resOpenCodeConn.status, 200)
  assert.equal(resOpenCodeConn.data.ok, true)
  assert.equal(resOpenCodeConn.data.provider, 'opencode-go')
  assert.equal(resOpenCodeConn.data.usage.rolling.percent, 9)
  console.log('POST /query-credits/test-connection (opencode-go) passed')

  // 3. 验证动态配置生效到会话花费投影
  if (mockCtx._projection) {
    let state = mockCtx._projection.init()
    state = mockCtx._projection.apply(state, {
      type: 'request/header',
      data: { header: { config: { model: 'deepseek-chat' } } },
    })
    state = mockCtx._projection.apply(state, {
      type: 'assistant/message',
      seq: 1,
      time: Date.now(),
      data: {
        turn: 0,
        step: 0,
        message: {},
        stream: [],
        usage: { inputTokens: 1000, outputTokens: 500, cacheReadTokens: 0, cacheWriteTokens: 0 },
      },
    })
    const view = mockCtx._projection.wire.view(state)
    mockCtx._projection.wire.viewSchema.parse(view)
    assert.equal(view.currency, 'USD', 'Projection should reflect updated currency')
    console.log('Dynamic projection config update passed')
  }

  // 4. 验证 /query-credits/test-connection 路由注册
  assert.ok(routes.has('/query-credits/test-connection'), 'test-connection route should be registered')

  const resSpend = await invokeRoute('/query-credits/spend', 'GET', null, 'range=today')
  assert.equal(resSpend.status, 200)
  assert.equal(resSpend.data.ok, true)
  assert.equal(resSpend.data.range, 'today')
  assert.equal(typeof resSpend.data.cost, 'number')
  console.log('GET /query-credits/spend passed')

  // 官方定价检查路由：用桩 fetch 提供官方页夹具，测试不联网。
  const pricingFixture = `
    <table>
      <tr><td colspan="2">模型</td><td>deepseek-flash</td></tr>
      <tr><td rowspan="6">价格</td><td rowspan="2">百万tokens输入（缓存命中）</td><td>空闲时段</td><td>0.02元</td></tr>
      <tr><td>高峰时段</td><td>0.04元</td></tr>
      <tr><td rowspan="2">百万tokens输入（缓存未命中）</td><td>空闲时段</td><td>1元</td></tr>
      <tr><td>高峰时段</td><td>2元</td></tr>
      <tr><td rowspan="2">百万tokens输出</td><td>空闲时段</td><td>4元</td></tr>
      <tr><td>高峰时段</td><td>8元</td></tr>
    </table>`
  const realFetch = globalThis.fetch
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => pricingFixture })
  let resPricingCheck
  try {
    resPricingCheck = await invokeRoute('/query-credits/pricing/check', 'POST', {})
  } finally {
    globalThis.fetch = realFetch
  }
  assert.equal(resPricingCheck.status, 200)
  assert.equal(resPricingCheck.data.ok, true)
  assert.ok(Array.isArray(resPricingCheck.data.candidates), 'candidates must be an array')
  const flashCandidate = resPricingCheck.data.candidates.find((item) => item.model === 'deepseek-flash')
  assert.ok(flashCandidate, 'the parsed model must appear as a candidate')
  assert.equal(flashCandidate.currency, 'CNY')
  assert.equal(flashCandidate.changed, false, 'a candidate matching the built-in table must not be flagged as changed')
  assert.deepEqual(flashCandidate.peak, { cacheHit: 0.04, cacheMiss: 2, output: 8 })
  assert.deepEqual(flashCandidate.offPeak, { cacheHit: 0.02, cacheMiss: 1, output: 4 })
  // 页面结构不可识别时必须优雅降级，不能 500、也不能抛错。
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => '<html>redesigned</html>' })
  let resPricingFail
  try {
    resPricingFail = await invokeRoute('/query-credits/pricing/check', 'POST', {})
  } finally {
    globalThis.fetch = realFetch
  }
  assert.equal(resPricingFail.status, 200, 'a parse failure must not surface as an HTTP error')
  assert.equal(resPricingFail.data.ok, false, 'a parse failure must be reported as ok:false')
  assert.equal(typeof resPricingFail.data.error, 'string')
  console.log('POST /query-credits/pricing/check passed')

  accountEnabled = true
  await invokeRoute('/query-credits/config', 'POST', { enabled: true })
  const accountConfig = await invokeRoute('/query-credits/config', 'GET')
  const accountBinding = accountConfig.data.config.providerQuotas.find((binding) => binding.providerId === 'deepseek-account')
  assert.equal(accountBinding.enabled, true)
  assert.equal(accountBinding.templateId, 'deepseek-account')
  const beforeAccountHttp = httpCalls
  const accountTest = await invokeRoute('/query-credits/test-connection', 'POST', { binding: accountBinding })
  assert.equal(accountTest.data.ok, true)
  assert.deepEqual(accountTest.data.balances, [
    { currency: 'CNY', total: 16.5, toppedUp: 10.5, granted: 6 },
    { currency: 'USD', total: 2, toppedUp: 2, granted: 0 },
  ])
  assert.equal(httpCalls, beforeAccountHttp, 'account queries must use the host service, never API-key HTTP')
  assert.equal(typeof accountClients[0].version, 'string')
  assert.equal(typeof accountClients[0].locale, 'string')
  assert.equal(accountClients[0].timezoneOffsetSeconds, -new Date().getTimezoneOffset() * 60)
  accountBalance = async () => ({ status: 'ready', value: [], bonusWallets: [{ currency: 'CNY', balance: '6' }] })
  const bonusOnly = await invokeRoute('/query-credits/test-connection', 'POST', { binding: accountBinding })
  assert.deepEqual(bonusOnly.data.balances, [{ currency: 'CNY', total: 6, toppedUp: 0, granted: 6 }])
  accountBalance = async () => ({ status: 'ready', value: [], bonusWallets: [] })
  const emptyWallets = await invokeRoute('/query-credits/test-connection', 'POST', { binding: accountBinding })
  assert.equal(emptyWallets.data.ok, true)
  assert.deepEqual(emptyWallets.data.balances, [])

  const originalNow = Date.now
  let accountNow = originalNow()
  Date.now = () => accountNow
  const accountQuery = () => {
    accountNow += 3000 // 越过强刷防抖，不等待真实时间。
    return invokeRoute('/query-credits', 'GET', null, 'source=provider%3Adeepseek-account&force=1')
  }
  assert.equal((await accountQuery()).data.ok, true)
  accountBalance = async () => ({ status: 'failed' })
  const accountFailure = (await accountQuery()).data
  assert.equal(accountFailure.ok, false)
  assert.equal(accountFailure.error, 'deepseek-account-balance-failed')
  assert.equal(accountFailure.balances, undefined, 'failed account queries must not reuse another login\'s cached balance')
  accountBalance = async () => null
  assert.equal((await accountQuery()).data.error, 'deepseek-account-signed-out')

  let finishOldBalance
  accountBalance = () => new Promise((resolve) => { finishOldBalance = resolve })
  const oldQuery = accountQuery()
  for (let i = 0; i < 100 && !finishOldBalance; i++) await new Promise((resolve) => setImmediate(resolve))
  assert.ok(finishOldBalance, 'the old account request must be in flight')
  accountBalance = async () => ({ status: 'ready', value: [{ currency: 'CNY', balance: '3' }], bonusWallets: [] })
  accountChanges.emit('change', { status: 'credential-stored' })
  await new Promise((resolve) => setImmediate(resolve))
  const pendingView = (await invokeRoute('/query-credits', 'GET', null, 'source=provider%3Adeepseek-account')).data
  assert.equal(pendingView.balances, undefined, 'account changes must clear cached balances immediately')
  finishOldBalance({ status: 'ready', value: [{ currency: 'CNY', balance: '999' }], bonusWallets: [] })
  await oldQuery
  const newAccount = (await accountQuery()).data
  assert.equal(newAccount.balances[0].total, 3, 'an old in-flight request must not overwrite the new account balance')
  accountBalance = async () => null
  accountChanges.emit('change', { status: 'signed-out' })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal((await accountQuery()).data.balances, undefined)
  Date.now = originalNow
  console.log('DeepSeek account balances / sign-out / account change passed')

  const price = { cacheHit: 0, cacheMiss: 0.2, output: 0 }
  const period = { ...price, from: '2026-08-01T00:00:00Z', to: '2026-09-01T00:00:00Z' }
  const savedPrices = { work: { custom: { ...price, schedules: [period] } } }
  mockCtx.fiber = { entry: configEntry } // DSH 0.3：从 fiber 取得 Loader 条目。
  const saved = await invokeRoute('/query-credits/config', 'POST', { providerPrices: savedPrices, showTps: false })
  assert.equal(saved.data.ok, true)
  assert.deepEqual(configEntry.options.config.providerPrices, savedPrices)
  mockCtx.fiber = {}
  configEntry.fiber = mockCtx.fiber // 旧版 Cordis：继续匹配条目上的 fiber。
  const beforeRejectedSave = (await invokeRoute('/query-credits/config', 'GET')).data.config
  const durableBeforeFailure = structuredClone(configEntry.options.config)
  for (const invalid of [
    { ...period, from: 'not-a-date' },
    { ...period, from: '2026-09-01T00:00:00Z' },
    { ...period, cacheMiss: -1 },
    { ...period, from: '2026-08-01T00:00:00' },
  ]) {
    const rejected = await invokeRoute('/query-credits/config', 'POST', { showTps: true, providerPrices: { work: { custom: { ...price, schedules: [invalid] } } } })
    assert.equal(rejected.data.ok, false)
    assert.equal((await invokeRoute('/query-credits/config', 'GET')).data.config.showTps, false)
  }
  const overlapping = await invokeRoute('/query-credits/config', 'POST', { prices: { custom: { ...price, schedules: [period, period] } } })
  assert.equal(overlapping.data.ok, false)
  persistenceFailure = true
  const secretsBeforeFailure = new Map(credentialSecrets)
  const failed = await invokeRoute('/query-credits/config', 'POST', { showTps: true, opencodeApiKey: 'failed-save-secret' })
  persistenceFailure = false
  assert.equal(failed.data.ok, false)
  assert.deepEqual(configEntry.options.config, durableBeforeFailure, 'failed writes must retain durable settings')
  assert.deepEqual(credentialSecrets, secretsBeforeFailure, 'failed writes must restore existing credentials')
  assert.deepEqual((await invokeRoute('/query-credits/config', 'GET')).data.config, beforeRejectedSave, 'failed writes must retain live settings')
  assert.equal((await invokeRoute('/query-credits/spend', 'GET', null, 'range=all')).data.range, 'all')
  assert.doesNotMatch(JSON.stringify(configEntry.options.config), /sk-opencode-mock|replaced-secret|__SF_auth/)
  await Promise.all([
    invokeRoute('/query-credits/config', 'POST', { showDock: false }),
    invokeRoute('/query-credits/config', 'POST', { showCapsule: false }),
  ])
  assert.equal(configEntry.options.config.showDock, false)
  assert.equal(configEntry.options.config.showCapsule, false, 'concurrent saves must not lose other cards')
  configEntry.options.config.quotaSources = [{ id: 'legacy-secret', kind: 'metric', enabled: false, request: {
    url: 'https://example.invalid/quota', credentialMode: 'direct', authValue: 'nested-legacy-secret', authStyle: 'cookie', headers: { Cookie: 'header-legacy-secret' },
  } }]
  configEntry.options.config.apiKey = 'top-legacy-secret'
  const migrated = await invokeRoute('/query-credits/config', 'POST', { showTps: false })
  assert.equal(migrated.data.ok, true)
  assert.doesNotMatch(JSON.stringify(configEntry.options.config), /nested-legacy-secret|header-legacy-secret|top-legacy-secret/)
  assert.ok([...credentialSecrets.values()].includes('nested-legacy-secret'))
  assert.ok([...credentialSecrets.values()].includes('top-legacy-secret'))
  const clearedKey = await invokeRoute('/query-credits/config', 'POST', { apiKey: '' })
  assert.equal(clearedKey.data.config.hasCustomKey, false, 'clearing a migrated legacy key must restore provider credential lookup')
  assert.equal(configEntry.options.config.apiKeyRef, 'DEEPSEEK_API_KEY')
  apply(mockCtx, structuredClone(configEntry.options.config))
  const restarted = (await invokeRoute('/query-credits/config', 'GET')).data.config
  assert.equal(restarted.showTps, false)
  assert.equal(restarted.showDock, false)
  assert.deepEqual(restarted.providerPrices, savedPrices)
  console.log('durable save / restart / failed write / price validation passed')

  // DSH 0.3.0 兼容: settings 只有 describe()（无 get()），sessionProjections.register() 返回 Promise<ProjectionHandle>
  const v03Routes = new Map()
  const v03EffectCleanups = []
  const v03DisposedProjections = []
  const v03RegisteredKeys = []
  const v03Ctx = {
    get(key) {
      if (key === 'credentials') {
        return {
          async resolve(ref) {
            if (ref === 'DEEPSEEK_ALT_KEY') return { value: 'sk-ds-alt', source: 'file' }
            return undefined
          },
        }
      }
      if (key === 'llm') {
        return {
          listProviders: () => [
            { id: 'deepseek-official', name: 'DeepSeek Official' },
            { id: 'go-v03', name: 'Go v0.3' },
            { id: 'zai', name: 'Z.AI' },
          ],
          listConfigurableProviders: () => [
            { provider: 'deepseek-official', displayName: 'DeepSeek API', settingsNs: 'llm-deepseek', settingsPath: [] },
            { provider: 'go-v03', displayName: 'Go v0.3', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'go-v03'] },
            { provider: 'zai', displayName: 'Z.AI', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'zai'], defaultBaseURL: 'https://api.z.ai/api/coding/paas/v4' },
          ],
        }
      }
      if (key === 'settings') {
        return {
          describe: () => [
            { ns: 'llm-deepseek', value: { baseURL: 'https://api.deepseek.com/anthropic', apiKeyEnv: 'DEEPSEEK_ALT_KEY' } },
            { ns: 'llm-pi-ai', value: { providers: { 'go-v03': { baseURL: 'https://opencode.ai/zen/go/v1', apiKeyEnv: 'GO_V03_KEY' } } } },
          ],
        }
      }
      return undefined
    },
    logger: { warn() {}, info() {}, error() {} },
    on: () => () => {},
    effect: (fn) => {
      const cleanup = fn()
      if (typeof cleanup === 'function') v03EffectCleanups.push(cleanup)
    },
    inject(keys, fn) {
      if (keys.includes('webServer')) {
        fn({
          effect: (cb) => { cb() },
          webServer: { register: (def) => v03Routes.set(def.path, def.handler) },
        })
      }
      if (keys.includes('sessionProjections')) {
        fn({
          effect: (cb) => {
            const cleanup = cb()
            if (typeof cleanup === 'function') v03EffectCleanups.push(cleanup)
          },
          sessionProjections: {
            register(proj) {
              v03RegisteredKeys.push(proj.key)
              return Promise.resolve({
                async dispose() {
                  v03DisposedProjections.push(proj.key)
                },
              })
            },
          },
        })
      }
    },
  }
  apply(v03Ctx, Config({}))
  await new Promise((resolve) => setImmediate(resolve))
  const v03ConfigHandler = v03Routes.get('/query-credits/config')
  const v03Res = await new Promise((resolve, reject) => {
    const req = new EventEmitter()
    req.method = 'GET'
    req.url = '/query-credits/config'
    let body = ''
    const res = {
      writeHead() {},
      end(chunk) {
        if (chunk) body += chunk
        resolve(JSON.parse(body))
      },
    }
    Promise.resolve(v03ConfigHandler(req, res)).catch(reject)
  })
  const v03Ds = v03Res.config.dshProviders.find((p) => p.id === 'deepseek-official')
  const v03Go = v03Res.config.dshProviders.find((p) => p.id === 'go-v03')
  const v03Zai = v03Res.config.dshProviders.find((p) => p.id === 'zai')
  assert.equal(v03Ds?.baseURL, 'https://api.deepseek.com/anthropic', 'DSH 0.3 settings.describe() must populate llm-deepseek baseURL')
  assert.equal(v03Ds?.authRef, 'DEEPSEEK_ALT_KEY', 'DSH 0.3 settings.describe() must populate llm-deepseek apiKeyEnv')
  assert.equal(v03Go?.baseURL, 'https://opencode.ai/zen/go/v1', 'DSH 0.3 settings.describe() must populate llm-pi-ai baseURL')
  assert.equal(v03Go?.authRef, 'GO_V03_KEY', 'DSH 0.3 settings.describe() must populate llm-pi-ai apiKeyEnv')
  assert.equal(v03Go?.templateId, 'opencode-go')
  assert.equal(v03Zai?.baseURL, 'https://api.z.ai/api/coding/paas/v4', 'DSH 0.3 defaultBaseURL fallback must work when profile baseURL is omitted')
  assert.equal(v03Zai?.templateId, 'zhipu-en-coding')
  const v03Adapter = buildProviderQuotaAdapter(v03Ds, { providerId: 'deepseek-official', enabled: true, sourceType: 'auto' })
  assert.equal(v03Adapter?.request?.url, 'https://api.deepseek.com/user/balance', 'DeepSeek /anthropic baseURL must map to /user/balance')
  assert.deepEqual(v03RegisteredKeys.sort(), ['liveTokenUsage', 'queryCreditsCost'])
  for (const cleanup of v03EffectCleanups) cleanup()
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(v03DisposedProjections.sort(), ['liveTokenUsage', 'queryCreditsCost'], 'async ProjectionHandle disposers must run on cleanup')
  console.log('DSH 0.3 settings.describe() & async sessionProjections.register() passed')
  console.log('ALL CONFIG API TESTS PASSED')
  assert.ok(testHome.startsWith(join(tmpdir(), 'dsh-credits-test-')))
  await rm(testHome, { recursive: true, force: true })
  process.exit(0)
}

runTests().catch((err) => {
  console.error('Test failed:', err)
  process.exit(1)
})
