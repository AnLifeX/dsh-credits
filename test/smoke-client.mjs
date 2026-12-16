/**
 * 客户端 bundle 冒烟测试: 内置零依赖 React Mock 与桩 loader 执行 client/client.js,
 * 验证: 模块注册、注入点、组件渲染、红黄绿状态小控件及 Tooltip 逻辑。
 * 运行: node test/smoke-client.mjs
 */
import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'
import { HOLIDAY_CALENDAR, isPeakBeijing } from '../src/pricing.js'
import { QUOTA_SOURCE_TEMPLATES } from '../src/index.js'

const bundlePath = new URL('../client/client.js', import.meta.url)
for (const language of ['zh', 'en']) {
  const resource = import.meta.resolve(`dsh-credits/locale/${language}.json`)
  const { meta } = JSON.parse(readFileSync(new URL(resource), 'utf8'))
  assert.equal(meta.title, language === 'zh' ? '额度与消耗' : 'Credits & spend')
  assert.ok(meta.description.trim(), 'plugin list description must be translated')
  assert.equal(meta.detail, `locale/detail.${language}.md`)
  const detail = readFileSync(new URL(`../${meta.detail}`, import.meta.url), 'utf8')
  assert.ok(detail.includes('https://github.com/AnLifeX/dsh-credits#readme'), 'plugin details must link to full documentation')
}

let captured = null
globalThis.window = {
  __ModuleLoader__: {
    load(entry) {
      captured = entry
    },
  },
}

// 模拟 DOM 环境 (注入 CSS 及 visibility 处理)
globalThis.document = {
  hidden: false,
  addEventListener() {},
  removeEventListener() {},
  querySelector: () => null,
  createElement: () => ({ dataset: {}, set textContent(v) { this._t = v } }),
  head: { appendChild: () => {} },
}

const localStore = {}
globalThis.localStorage = {
  getItem(key) { return Object.prototype.hasOwnProperty.call(localStore, key) ? localStore[key] : null },
  setItem(key, value) { localStore[key] = String(value) },
  removeItem(key) { delete localStore[key] },
}
const sessionStore = {}
globalThis.sessionStorage = {
  getItem(key) { return Object.prototype.hasOwnProperty.call(sessionStore, key) ? sessionStore[key] : null },
  setItem(key, value) { sessionStore[key] = String(value) },
  removeItem(key) { delete sessionStore[key] },
}

// 零依赖 React Mock
const ReactMock = {
  Fragment: Symbol.for('react.fragment'),
  memo: (comp) => comp,
  useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
  useEffect() {},
  useMemo: (fn) => fn(),
  useRef: (init) => ({ current: init ?? null }),
  useSyncExternalStore: (subscribe, getSnapshot) => {
    subscribe(() => {})
    return getSnapshot()
  },
  createElement: (type, props, ...children) => {
    if (type == null) throw new Error('invalid React element type: ' + type)
    const flattened = children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false && c !== true)
    const finalChildren = flattened.length > 0 ? (flattened.length === 1 ? flattened[0] : flattened) : props?.children
    return {
      type,
      props: { ...(props ?? {}), children: finalChildren },
    }
  },
}

// 零依赖 HTML 渲染器
function renderToStaticMarkup(vnode) {
  if (vnode === null || vnode === undefined || vnode === false || vnode === true) return ''
  if (typeof vnode === 'string' || typeof vnode === 'number') return String(vnode)
  if (Array.isArray(vnode)) return vnode.map(renderToStaticMarkup).join('')
  if (typeof vnode.type === 'function') {
    const rendered = vnode.type(vnode.props)
    return renderToStaticMarkup(rendered)
  }
  if (vnode.type === ReactMock.Fragment) {
    return renderToStaticMarkup(vnode.props?.children)
  }
  if (typeof vnode.type === 'string') {
    const tag = vnode.type
    const { children, className, ...rest } = vnode.props ?? {}
    let attrs = ''
    if (className) attrs += ` class="${className}"`
    for (const [k, v] of Object.entries(rest)) {
      if (typeof v === 'string' || typeof v === 'number') {
        attrs += ` ${k}="${v}"`
      }
    }
    const inner = renderToStaticMarkup(children)
    return `<${tag}${attrs}>${inner}</${tag}>`
  }
  return ''
}

// 桩 primitives: Tooltip 把 label 渲染到 data-label(便于断言), 图标桩渲染 "?"
function stubPrimitives(React) {
  return {
    Tooltip: ({ label, children }) => React.createElement('span', { 'data-label': typeof label === 'string' ? label : '' }, children ?? null),
  }
}

const code = readFileSync(bundlePath, 'utf8')

// 以 CJS 方式执行 bundle
const i18nCode = code.replace('exports.apply = apply;', 'exports.i18nTest = { zh, en, localizeQuotaTemplate, localizeQuotaView, localizeQuotaError, quotaErrorMessage }; exports.apply = apply;')
new Function('window', 'require', i18nCode)(globalThis.window, (id) => {
  if (id === 'react') return ReactMock
  if (id === '@deepseek-ai/dsh-client-ui-primitives') return stubPrimitives(ReactMock)
  throw new Error('unexpected require: ' + id)
})

if (captured === null) throw new Error('loader.load was not called')
if (captured.id !== 'dsh-credits') throw new Error('bad id: ' + captured.id)

const factoryResult = captured.factory((id) => {
  if (id === 'react') return ReactMock
  if (id === '@deepseek-ai/dsh-client-ui-primitives') return stubPrimitives(ReactMock)
  throw new Error('unexpected require: ' + id)
})
const api = factoryResult ?? {}
const translator = (language) => (key, params = {}) => {
  let text = api.i18nTest[language][key] ?? key
  for (const [name, value] of Object.entries(params)) text = text.replaceAll('{' + name + '}', String(value))
  return text
}
for (const language of ['zh', 'en']) {
  const t = translator(language)
  for (const template of QUOTA_SOURCE_TEMPLATES) {
    const original = structuredClone(template)
    const translated = api.i18nTest.localizeQuotaTemplate(template, t)
    assert.deepEqual(template, original, 'translation must not change saved template data')
    assert.ok(translated.name && translated.description && translated.source.name)
    if (language === 'en') {
      assert.doesNotMatch(JSON.stringify([translated.name, translated.description, translated.source.name, translated.source.response.metrics]), /[\u4e00-\u9fff]/)
    } else {
      assert.equal(translated.name, template.name)
      assert.equal(translated.description, template.description)
    }
  }
  assert.equal(api.i18nTest.quotaErrorMessage({ error: 'quota-invalid-json' }, t, ''), t('quota.invalidJson'))
  assert.equal(api.i18nTest.localizeQuotaError('quota-invalid-json', t), t('quota.invalidJson'))
}
assert.equal(api.i18nTest.localizeQuotaError('DeepSeek 官方余额 API HTTP 403', translator('en')), 'DeepSeek balance API HTTP 403')
assert.equal(api.i18nTest.localizeQuotaError('Custom name API HTTP 403', translator('en')), 'Custom name API HTTP 403')
assert.equal(translator('en')('settings.defaultQuotaName', { name: 'My provider' }), 'My provider quota')
assert.equal(translator('en')('settings.metricItem', { index: 2 }), 'Metric 2')
const chineseView = { template: 'stepfun-balance', name: 'StepFun 余额', metrics: [{ key: 'balance', label: '账户余额', value: 10 }, { key: 'custom', label: '我的标签', value: 2 }] }
const englishView = api.i18nTest.localizeQuotaView(chineseView, translator('en'))
assert.equal(englishView.name, 'StepFun balance')
assert.equal(englishView.metrics[0].label, 'Account balance')
assert.equal(englishView.metrics[1].label, '我的标签', 'user labels must remain unchanged')
assert.equal(chineseView.metrics[0].label, '账户余额', 'cached server view must remain unchanged')
console.log('QUOTA I18N TEST PASSED (ZH / EN)')
console.log('exports:', Object.keys(api))
function makeSlotCtx(regs, injectFn) {
  const ctx = {
    effect(fn) { fn() },
    inject: injectFn ?? (() => {}),
    locale: { register() {}, bind: () => (key) => key },
    slots: {
      inject(_name, factory) { factory() },
      register(opts, comp) {
        regs.push({ id: opts.id, order: opts.order, name: opts.name, locale: opts.locale, label: opts.label, comp })
        return () => {}
      },
    },
  }
  return ctx
}

function slotOf(regs, name) {
  return regs.find((r) => r.name === name)
}

if (typeof api.apply !== 'function') throw new Error('no apply')
if (JSON.stringify(api.inject) !== JSON.stringify(['slots', 'locale'])) throw new Error('bad inject')
if (/\bconfirm\s*\(\s*['"`]/.test(code)) throw new Error('native confirm() dialog should be removed')
if (!code.includes("data-dshqb-nav")) throw new Error('settings nav icon painter missing')
if (code.includes("ellipse cx='8' cy='5.1'")) throw new Error('stacked-coin icon should be replaced with currency coin')
if (!code.includes("[data-dshqb-nav='credits']")) throw new Error('credits nav icon missing')
if (!code.includes('data-dshqb-dock')) throw new Error('dock merge marker missing')
if (!code.includes("data-dshqb-layout")) throw new Error('dock layout marker missing')
if (!code.includes("[data-dshqb-layout='own']")) throw new Error('independent dock layout CSS missing')
if (!code.includes("[data-dshqb-layout='shared']")) throw new Error('shared dock layout CSS missing')
if (!code.includes('dsh-credits.settingsDraft.')) throw new Error('settings draft store missing')
if (!code.includes('settings.unsaved')) throw new Error('unsaved badge i18n missing')
if (!code.includes('settings.overridden')) throw new Error('overridden badge i18n missing')
if (!code.includes('settings.resetField')) throw new Error('per-field reset i18n missing')
if (!code.includes('settings.btnDiscard')) throw new Error('discard action missing')
if (!code.includes('dshqb_pcard')) throw new Error('plugin card shell missing')
if (!code.includes('settings.card.display')) throw new Error('display card i18n missing')
if (/\.dshqb_root\{[^}]*width:100%/.test(code)) throw new Error('shared dock root must not take full width by default')
if (!code.includes('copyTestDiagnostics')) throw new Error('quota test diagnostics copy action missing')
if (!code.includes('data.diagnostics ?? null')) throw new Error('quota test error diagnostics are not retained')
if (!code.includes('dshqb_diagnostic_preview')) throw new Error('quota test response preview missing')
if (code.includes('settings.cookieCredentialHint') || code.includes('settings.directCredentialHint')) throw new Error('credential inputs should rely on concise placeholders')
if (!code.includes('dshqb_toast_error')) throw new Error('error toast styling missing')
if (!code.includes('preserveTestFields')) throw new Error('response field choices should survive mapping edits')
if (!code.includes('settings.metricMappingHint')) throw new Error('metric mapping guidance missing')
if (!code.includes('settings.metricScaleHint')) throw new Error('metric conversion formula hint missing')
if (!code.includes('settings.metricCalculation.direct')) throw new Error('direct metric calculation option missing')
if (!code.includes('settings.metricCalculation.subtract')) throw new Error('subtractive metric calculation option missing')
if (!code.includes('calculation === "direct" ? fieldInput("valuePath"')) throw new Error('direct metric fields are not conditional')
if (!code.includes('calculation === "subtract" ? fieldInput("usedPath"')) throw new Error('subtractive metric fields are not conditional')
if (!code.includes('settings.metricBaselinePath')) throw new Error('generic percentage baseline wording missing')
if (!code.includes('"settings.providerQuota.configured": "供应商已启用"')) throw new Error('provider enabled status wording missing')
if ((code.match(/formatMetricSummary\(metric\)/g) ?? []).length < 2) throw new Error('metric test summaries do not use card percentage semantics')
if (!code.includes('formatPercent(percent) + "（"')) throw new Error('metric test summary percentage details missing')
if (!code.includes('支持科学计数法，例如 1e-12。')) throw new Error('scientific notation guidance missing')
if (!code.includes('仅用于展示，不参与计算。')) throw new Error('reset-time display behavior is unclear')
if (code.includes('硅基流动网页接口通常还需要单独添加 x-subject-id')) throw new Error('provider-specific cookie guidance should not be hard-coded')
if (!code.includes('Multiple-value handling (arrays only)')) throw new Error('array-only transform wording missing')

const capturedRegister = []
api.apply(makeSlotCtx(capturedRegister))
const dockReg = slotOf(capturedRegister, 'conversation.composer.dock')
const settingsReg = slotOf(capturedRegister, 'settings.section')
console.log('slots:', capturedRegister.map((r) => ({ id: r.id, order: r.order, name: r.name, locale: r.locale })))
if (!dockReg || dockReg.id !== 'dsh-credits' || dockReg.order !== 1000) throw new Error('bad dock slot registration')
if (!settingsReg || settingsReg.id !== 'dsh-credits' || settingsReg.order !== 1000) throw new Error('bad settings.section registration')
if (typeof settingsReg.label !== 'function') throw new Error('settings.section should expose a nav label')

// 模拟 API 数据与国际化
let mockBalanceTotal = 100.23
let mockIsAvailable = true
const mockSpend = {
  ok: true,
  range: 'today',
  from: Date.now() - 86400000,
  to: Date.now(),
  currency: 'CNY',
  cost: 12.5,
  costByModel: { 'deepseek-chat': 12.5 },
  tokens: { uncachedInput: 100, cacheRead: 0, cacheWrite: 0, output: 50 },
  calls: 3,
  sessions: 2,
}

function installFetch(balancePayload) {
  globalThis.fetch = async (url) => {
    const href = String(url)
    if (href.includes('/query-credits/spend')) {
      return { ok: true, json: async () => ({ ...mockSpend }) }
    }
    return { ok: true, json: async () => ({ holidayCalendar: HOLIDAY_CALENDAR, ...balancePayload() }) }
  }
}

installFetch(() => ({
  ok: true,
  fetchedAt: Date.now(),
  refreshIntervalMs: 300000,
  clientPollIntervalMs: 30000,
  currency: 'CNY',
  thresholds: { warning: 10, danger: 5 },
  isAvailable: mockIsAvailable,
  balances: [
    { currency: 'USD', total: 0, granted: 0, toppedUp: 0 },
    { currency: 'CNY', total: mockBalanceTotal, granted: 0, toppedUp: mockBalanceTotal },
  ],
  prices: {
    'deepseek-v4-flash': { cacheHit: 0.02, cacheMiss: 0.1, output: 0.2 },
    'deepseek-v4-pro': { cacheHit: 0.025, cacheMiss: 3, output: 6 },
    'deepseek-chat': { cacheHit: 0.2, cacheMiss: 2, output: 8 },
    'deepseek-reasoner': { cacheHit: 0.5, cacheMiss: 4, output: 16 },
  },
  defaultPrices: { cacheHit: 0.2, cacheMiss: 2, output: 8 },
}))

const Comp = dockReg.comp
const props = {
  t: (key, params) => {
    const dict = {
      'balance': '余额 {amount}',
      'status.sufficient': '充足',
      'status.warning': '偏低',
      'status.danger': '告急',
      'sessionCost': '本会话约 {amount}',
      'tps': 'TPS {rate} tok/s',
      'tpsEstimatedTitle': '生成中：按流式字符数估算的实时速度，本步结束后会换成官方精确值',
      'tpsPendingTitle': '当前步骤生成中，显示的是上一步的速度',
      'tpsExactTitle': '本步平均输出速度（官方 usage 口径）',
      'card.balanceTitle': '📊 账户余额',
      'card.sessionTitle': '⚡ 本会话消耗',
      'card.total': '总额: ',
      'card.wallet': '{currency} 钱包',
      'card.topup': '充值 {amount}',
      'card.granted': '赠送 {amount}',
      'card.updated': '更新于 {time} · 每 {interval} 刷新',
      'card.refreshHint': '💡 点击状态灯或卡片上的状态/百分比可立即刷新',
      'card.tokens': 'Token: 输入 {input} · 输出 {output}',
      'card.tokensHit': '命中: {hit} ({hitRate}%)',
      'card.noCost': '本会话暂未产生消耗',
      'card.pricingHint': '💡 计价规则与单价请见右侧 [?]',
      'tariff.peak': '梁文峰时刻',
      'tariff.offPeak': '梁文谷时刻',
      'tariff.peakTitle': '梁文峰时刻：北京时间周一至周五（不含中国法定节假日）09:00–12:00、14:00–18:00\n梁文谷时刻：其余时段（含节假日、周末及调休补班周末）',
      'tariff.offPeakTitle': '梁文峰时刻：北京时间周一至周五（不含中国法定节假日）09:00–12:00、14:00–18:00\n梁文谷时刻：其余时段（含节假日、周末及调休补班周末）',
      'pricing.title': '📋 DeepSeek V4 定价参考',
      'pricing.rateBadge': '每 1M tokens · {currency}',
      'pricing.hit': '命中 {price}',
      'pricing.miss': '未命中 {price}',
      'pricing.output': '输出 {price}',
      'pricing.link': '查看官方完整定价页 ›',
      'pricing.aria': '查看 DeepSeek 定价策略',
      'tip.statusAvailable': '可用',
      'tip.statusUnavailable': '不足',
      'tip.error': '获取失败: {error}',
      'model.unknown': '未知模型',
      'model.other': '其他模型',
      'model.fallbackPrice': '未找到该模型的官方定价，已回退为 {model} 的默认定价估算',
      'model.noPrice': '未找到该模型的定价，金额无法计算',
      'model.cannotCompute': '无法计算',
      'unit.minutes': '{n} 分钟',
      'unit.seconds': '{n} 秒',
      'spend.pill': '{range} {amount}',
      'spend.title': '累计消耗',
      'spend.today': '今天',
      'spend.yesterday': '昨天',
      'spend.week': '本周',
      'spend.month': '本月',
      'spend.custom': '自定义',
      'spend.from': '开始时间',
      'spend.to': '结束时间',
      'spend.meta': '{calls} 次调用 · {sessions} 个会话',
      'spend.empty': '该区间暂无消耗',
      'spend.open': '打开累计消耗',
      'spend.close': '收起',
    }
    let out = dict[key] ?? key
    for (const [k, v] of Object.entries(params ?? {})) out = out.replaceAll('{' + k + '}', String(v))
    return out
  },
  useProjection: (key) => key === 'liveTokenUsage' ? ({ tokensPerSecond: 31.4 }) : ({
    models: ['deepseek-chat'],
    cost: 0.000712,
    costByModel: { 'deepseek-chat': 0.000712 },
    tokens: { uncachedInput: 100, cacheRead: 60, cacheWrite: 10, output: 60 },
    tokensByModel: { 'deepseek-chat': { uncachedInput: 100, cacheRead: 60, cacheWrite: 10, output: 60 } },
    legs: [{ t: Date.now(), model: 'deepseek-chat', uncachedInput: 100, cacheRead: 60, cacheWrite: 10, output: 60 }],
    currency: 'CNY',
  }),
}

// 1. 验证绿色 (充足: 100.23 >= 10)
renderToStaticMarkup(ReactMock.createElement(Comp, props))
await new Promise((r) => setTimeout(r, 400))
const htmlGreen = renderToStaticMarkup(ReactMock.createElement(Comp, props))
console.log('rendered (green):', htmlGreen)
if (!htmlGreen.includes('100.23')) throw new Error('balance not rendered')
if (!htmlGreen.includes('TPS 31.4 tok/s')) throw new Error('TPS should render in the bottom dock')
if (htmlGreen.includes('dshqb_tps_stale')) throw new Error('a settled TPS reading must not use the stale style')
if (!htmlGreen.includes('dshqb_dot_success')) throw new Error('green status dot missing')
if (!htmlGreen.includes('dshqb_dot_btn')) throw new Error('status button class missing')
if (!htmlGreen.includes('<button')) throw new Error('status button element missing')
if (!htmlGreen.includes('dshqb_trigger')) throw new Error('trigger container missing')
if (!htmlGreen.includes('dshqb_popover')) throw new Error('popover container missing')
if (!htmlGreen.includes('dshqb_card_title')) throw new Error('popover titles should use ellipsis title class')
if (!code.includes('container-type:inline-size')) throw new Error('popover should use container queries')
if (!code.includes('clamp(11px')) throw new Error('popover should use fluid type')
if (code.includes('min-width:440px')) throw new Error('popover min-width should not stay hardcoded at 440px')
if (!htmlGreen.includes('dshqb_col')) throw new Error('dual column missing')
if (!htmlGreen.includes('dshqb_vsep')) throw new Error('vertical separator missing')
if (!htmlGreen.includes('📊 账户余额')) throw new Error('balance title missing')
if (!htmlGreen.includes('⚡ 本会话消耗')) throw new Error('session title missing')
if (htmlGreen.includes('dshqb_card_settings_link')) throw new Error('settings link should not appear in hover card')
if (htmlGreen.includes('打开偏好设置')) throw new Error('settings entry should not appear in hover card')
if (htmlGreen.includes('title="插件设置"')) throw new Error('in-session settings gear should be removed')
if (!htmlGreen.includes('<svg') || code.includes('IconQuestionOutline14')) throw new Error('pricing help must render without the removed host icon export')
if (!htmlGreen.includes('dshqb_card_tokens')) throw new Error('tokens container class missing')
if (!htmlGreen.includes('dshqb_card_hit')) throw new Error('hit container class missing')
if (!htmlGreen.includes('命中: 60')) throw new Error('hit token count missing')
if (!htmlGreen.includes('dshqb_pricing_wrap')) throw new Error('pricing wrap missing')
if (!htmlGreen.includes('dshqb_pricing_popover')) throw new Error('pricing popover missing')
if (!htmlGreen.includes('📋 DeepSeek V4 定价参考')) throw new Error('v4 pricing title missing')
if (!htmlGreen.includes('deepseek-flash')) throw new Error('deepseek-flash model missing')
if (!htmlGreen.includes('deepseek-v4-flash')) throw new Error('v4 flash model missing')
if (!htmlGreen.includes('deepseek-v4-pro')) throw new Error('v4 pro model missing')
if (!htmlGreen.includes('deepseek-v4-flash-vision-exp')) throw new Error('vision-exp model missing')
if (!htmlGreen.includes('命中 ¥0.04')) throw new Error('V4.1 Flash peak hit rate missing')
if (!htmlGreen.includes('未命中 ¥2')) throw new Error('V4.1 Flash peak miss rate missing')
if (!htmlGreen.includes('输出 ¥8')) throw new Error('V4.1 Flash peak output rate missing')
if (!htmlGreen.includes('命中 ¥0.02')) throw new Error('V4.1 Flash off-peak hit rate missing')
if (!htmlGreen.includes('未命中 ¥1')) throw new Error('V4.1 Flash off-peak miss rate missing')
if (!htmlGreen.includes('输出 ¥4')) throw new Error('V4.1 Flash off-peak output rate missing')
// 验证非 V4 模型被成功过滤不展示在定价气泡中
if (htmlGreen.includes('• deepseek-chat</span><div class="dshqb_pricing_rates"')) throw new Error('non-v4 model should be filtered out')
if (!htmlGreen.includes('CNY 钱包')) throw new Error('CNY wallet row missing')
if (!htmlGreen.includes('USD 钱包')) throw new Error('USD wallet row missing')
if (!htmlGreen.includes('$0.00')) throw new Error('zero USD wallet should still appear on card')
if (!htmlGreen.includes('dshqb_card_badge_btn')) throw new Error('balance status badge should be a refresh button')
if (!htmlGreen.includes('梁文峰时刻') && !htmlGreen.includes('梁文谷时刻')) throw new Error('tariff badge should show current peak/valley period')
if (htmlGreen.includes('dshqb_tariff_tooltip')) throw new Error('old tariff tooltip should be removed')
if (!htmlGreen.includes('dshqb_hover_tip') || !htmlGreen.includes('梁文峰时刻：北京时间周一至周五（不含中国法定节假日）09:00–12:00、14:00–18:00') || !htmlGreen.includes('梁文谷时刻：其余时段（含节假日、周末及调休补班周末）')) throw new Error('tariff badge should show the exact two-line Beijing-time tooltip')
if (htmlGreen.includes('title="梁文峰时刻') || htmlGreen.includes('title="梁文谷时刻')) throw new Error('tariff tooltip should not duplicate as a native title')
if (!htmlGreen.includes('dshqb_tariff_badge dshqb_card_badge dshqb_card_badge_btn') && !htmlGreen.includes('dshqb_card_badge dshqb_card_badge_btn dshqb_tariff_badge')) throw new Error('tariff badge should use the same button format as status badges')
if (htmlGreen.indexOf('梁文') > htmlGreen.indexOf('● 充足')) throw new Error('tariff badge should be left of balance status badge')
if (!htmlGreen.includes('余额 ¥100.23')) throw new Error('CNY preferred readout should hide empty extra currencies')
if (!htmlGreen.includes('dshqb_cap')) throw new Error('spend capsule missing')
if (!htmlGreen.includes('dshqb_cap_pill')) throw new Error('spend pill missing')
if (!htmlGreen.includes('今天 ¥12.50')) throw new Error('today spend pill amount missing')
if (!htmlGreen.includes('data-dshqb-layout="own"')) throw new Error('default dock layout should be own line')

const settingsT = (key, params) => {
  const dict = {
    'settings.title': '额度与消耗',
    'settings.desc': '底部额度、累计消耗与模型单价。',
    'settings.unsaved': '未保存',
    'settings.overridden': '已覆盖',
    'settings.resetField': '恢复默认',
    'settings.expand': '展开设置',
    'settings.collapse': '收起设置',
    'settings.card.display': '展示',
    'settings.card.displayDesc': '底部条、累计胶囊与悬停卡片。',
    'settings.card.quota': '额度查询',
    'settings.card.quotaDesc': '数据源、货币与凭证。',
    'settings.card.thresholds': '阈值与刷新',
    'settings.card.thresholdsDesc': '状态灯阈值与后台查询频率。',
    'settings.card.pricing': '模型单价',
    'settings.card.pricingDesc': '各模型每 1M Token 的命中 / 未命中 / 输出价。',
    'settings.card.export': 'YAML 导出',
    'settings.card.exportDesc': '复制到 cordis.patch.yml 做持久覆盖。',
    'settings.enabled': '启用额度功能',
    'settings.enabledHint': 'global quota hint',
    'settings.showDock': '底部统计条',
    'settings.showDockHint': 'dock hint',
    'settings.dockLayout': '底部条布局',
    'settings.dockLayout.own': '独立换行',
    'settings.dockLayout.shared': '共用一行',
    'settings.dockLayoutHint': 'layout hint',
    'settings.showCapsule': '累计消耗胶囊',
    'settings.showCapsuleHint': 'capsule hint',
    'settings.showPopover': '悬停详情气泡',
    'settings.showPopoverHint': 'popover hint',
    'settings.showTps': '生成 TPS',
    'settings.showTpsHint': 'tps hint',
    'settings.quotaMode': '额度查询模式',
    'settings.quotaMode.follow': '跟随当前模型供应商',
    'settings.quotaMode.custom': '自定义固定展示',
    'settings.quotaModeHint': 'quota mode hint',
    'settings.provider': '额度数据源',
    'settings.provider.deepseek': 'DeepSeek 官方余额',
    'settings.provider.opencode': 'OpenCode Go 订阅用量',
    'settings.currency': '计价货币',
    'settings.btnDiscard': '放弃修改',
    'settings.btnSave': '保存',
  }
  let out = dict[key] ?? key
  for (const [k, v] of Object.entries(params ?? {})) out = out.replaceAll('{' + k + '}', String(v))
  return out
}
const htmlSettings = renderToStaticMarkup(ReactMock.createElement(settingsReg.comp, { t: settingsT }))
if (!htmlSettings.includes('dshqb_settings_page')) throw new Error('settings page wrapper missing')
if (!htmlSettings.includes('额度与消耗')) throw new Error('settings page title missing')
if (!htmlSettings.includes('底部额度、累计消耗与模型单价。')) throw new Error('settings page description missing')
if (!htmlSettings.includes('dshqb_pcard')) throw new Error('settings cards missing')
if (!htmlSettings.includes('展示')) throw new Error('display card title missing')
if (htmlSettings.includes('dshqb_settings_title_control')) throw new Error('global quota enable switch must be removed from the title bar')
if (htmlSettings.includes('dshqb_settings_global')) throw new Error('global quota enable switch should not render as a separate card')
if (!code.includes('displayCheck("showTps", "settings.showTps", "settings.showTpsHint")')) throw new Error('TPS display toggle wiring missing')
if (!code.includes('dshqb_switch')) throw new Error('settings switches should use slider controls')
if (!code.includes('dshqb_toggle_list')) throw new Error('display switches should be grouped together')
if (!code.includes('dshqb_layout_choices') || !code.includes('dshqb_layout_choice_selected')) throw new Error('dock layout should use two selectable cards')
if (!code.includes('dshqb_code_copy') || !code.includes('dshqb_copy_icon')) throw new Error('YAML copy should be a compact icon inside the code block')
if (code.includes('setGlobalEnabled') || code.includes('settings.enabled')) throw new Error('global quota switch must be removed')
if (htmlSettings.includes('启用额度功能')) throw new Error('global quota switch must not appear in settings')
if (!htmlSettings.includes('额度查询')) throw new Error('quota card title missing')
if (htmlSettings.includes('阈值与刷新')) throw new Error('global thresholds card should be removed')
if (!htmlSettings.includes('模型单价')) throw new Error('pricing card title missing')
if (!code.includes('settings.pricingPeak')) throw new Error('peak pricing i18n missing')
if (!code.includes('settings.pricingOffPeak')) throw new Error('off-peak pricing i18n missing')
if (!code.includes('settings.pricingPeriod')) throw new Error('period column i18n missing')
if (!code.includes('settings.pricingFlat')) throw new Error('flat pricing i18n missing')
if (!code.includes('settings.addFillingPeak')) throw new Error('add-form peak label missing')
if (!code.includes('settings.peakMultiplier')) throw new Error('peak multiplier i18n missing')
if (!code.includes('buildAddedModelPrice')) throw new Error('manual add-model price builder missing')
if (!code.includes('isFlatMultiplier')) throw new Error('multiplier 1 must mean no peak/off-peak split')
if (code.includes('settings.addFillKind')) throw new Error('add form must not use four fill kinds')
if (code.includes('[name]: table')) throw new Error('adding a model must not auto-seed official peak/off-peak')
if (!code.includes('dshqb_btn_del')) throw new Error('model delete button missing')
if (!code.includes('PINNED_V4_MODELS')) throw new Error('pinned v4 models allowlist missing')
if (!code.includes('settings.pricingCheck')) throw new Error('official pricing check button i18n missing')
if (!code.includes('settings.pricingCheckApply')) throw new Error('official pricing apply action i18n missing')
if (!code.includes('settings.pricingCheckUpToDate')) throw new Error('official pricing up-to-date copy missing')
if (!code.includes('showToast(t("settings.pricingCheckUpToDate"))')) throw new Error('an up-to-date result must be a toast, not an inline line')
if (!code.includes('showToast(t("settings.pricingCheckFailed"')) throw new Error('a check failure must be a toast, matching the other failure notices')
if (!code.includes('/query-credits/pricing/check')) throw new Error('official pricing check must call the plugin route')
if (!code.includes('dshqb_pricing_check_box')) throw new Error('candidate list container missing')
if (!code.includes('applyOfficialCandidates')) throw new Error('applying candidates to the draft must be implemented')
if (!code.includes('runOfficialPricingCheck')) throw new Error('official pricing check handler missing')
if (code.includes('!model.toLowerCase().includes("v4")')) throw new Error('delete button must not key off the v4 substring')
const defaultPriceBlock = code.slice(code.indexOf('function officialPricesFor'), code.indexOf('const DEFAULT_SETTINGS'))
if (!code.includes('"deepseek-v4-flash-vision-exp"')) throw new Error('vision-exp must be present in built-in model prices')
if (!defaultPriceBlock.includes('PINNED_V4_MODELS')) throw new Error('default prices must be derived from the pinned model list')
if (defaultPriceBlock.includes('deepseek-chat') || defaultPriceBlock.includes('deepseek-reasoner')) throw new Error('currency defaults must not auto-add legacy chat/reasoner models')
if (code.includes('EUR (欧元 €)')) throw new Error('pricing must not offer a fake EUR option backed by USD numbers')
if (!code.includes('["USD", "EUR"].includes') || !code.includes('? "USD" : "CNY"')) throw new Error('legacy EUR settings must migrate to the truthful USD label')
if (!code.includes('const resetBtn = officialRates && overridden')) throw new Error('restore-default must only apply to built-in model prices')
if (code.includes('}, "🗑️")')) throw new Error('model delete action should use a readable styled label')
if (!code.includes('.dshqb_btn_del:hover{color:var(--dsw-alias-state-error-primary')) throw new Error('model delete hover must expose the danger state')
if (!htmlSettings.includes('YAML 导出')) throw new Error('export card title missing')
if (htmlSettings.includes('未保存')) throw new Error('unsaved badge should stay hidden until dirty')
if (htmlSettings.includes('放弃修改')) throw new Error('discard should stay hidden until a dirty card is open')
if (htmlSettings.includes('🎯 常规与阈值')) throw new Error('tabbed settings should be replaced by cards')
if (htmlSettings.includes('settings.btnCancel')) throw new Error('settings cancel button should be removed')
if (!code.includes('dshqb_field_grid')) throw new Error('settings two-column field grid missing')
if (!code.includes('white-space:pre-line')) throw new Error('settings hints should keep explicit line breaks')
if (code.includes('关掉后只保留 Web UI') || code.includes('keep only the Web UI stats')) throw new Error('showDockHint should not mention Web UI')
if (code.includes('TPS 排在同一行') || code.includes('official stats and TPS')) throw new Error('dockLayoutHint should not mention TPS')
if (code.includes('官方接口见 https://opencode.ai') || code.includes('Official endpoint: https://opencode.ai')) throw new Error('opencode URL hint should be removed')
if (code.includes('"settings.exportDesc"')) throw new Error('duplicate YAML exportDesc should be removed')
if (code.includes('"settings.opencodeBaseUrlHint"')) throw new Error('opencodeBaseUrlHint should be removed')
if (code.includes('"settings.pricingDesc"')) throw new Error('pricing body hint should be removed')
if (!code.includes('dshqb_field_full')) throw new Error('full-width field span missing for long inputs')
if (!code.includes('display_bar')) throw new Error('display fields should use a two-column grid')
if (!code.includes('dshqb_provider_quota_list') || !code.includes('providerQuotas')) throw new Error('provider-centric quota configuration missing')
if (!code.includes('settings.providerQuota.reuse') || !code.includes('settings.providerQuota.custom')) throw new Error('provider quota reuse/custom modes missing')
if (!code.includes('直接填写凭证') || !code.includes('settings.directCredentialConfigured')) throw new Error('write-only direct credential UI missing')
if (!code.includes('authValue: ""') || !code.includes('autoComplete: "new-password"')) throw new Error('direct credential draft must be cleared and use a password input')
if (!code.includes('dshqb_provider_editor_footer') || !code.includes('settings.btnSave')) throw new Error('provider editor must expose local save actions')
if (code.includes('"settings.providerQuota.auto"') || code.includes('settings.providerQuota.autoSummary')) throw new Error('automatic template matching should not be exposed as a quota source')
if (!code.includes('binding.sourceType === "auto"') || !code.includes('? (provider.quotaSupported === true ? "template" : "custom")')) throw new Error('legacy automatic bindings must resolve to template or custom in the UI')
if (code.includes('每个供应商独立查询，多个 OpenCode Go 账号也不会共用额度缓存')) throw new Error('provider-specific implementation notes should not appear in the UI')
if (code.includes('为每个供应商设置要展示的额度信息。')) throw new Error('redundant provider quota intro should be removed')
if (code.includes('保存到 DSH 本地凭证库') || code.includes('原值不可查看，只能覆盖')) throw new Error('credential boundary notes should not appear in the UI')
if (code.includes('settings.requestHeadersHint') || code.includes('settings.bodyHint')) throw new Error('request controls should not show redundant boundary hints')
if (code.includes('key: "close_actions"')) throw new Error('provider editor should not duplicate the collapse action at the bottom')
if (code.includes('key: "quotaMode"') || code.includes('key: "provider",\n\t\t\t\t\t\tlabel: t("settings.provider")')) throw new Error('legacy global quota mode/fallback controls should not render')
console.log('SETTINGS SECTION SMOKE TEST PASSED')

function loadClientFactory() {
  let next = null
  globalThis.window.__ModuleLoader__.load = (entry) => { next = entry }
  new Function('window', 'require', code)(globalThis.window, (id) => {
    if (id === 'react') return ReactMock
    if (id === '@deepseek-ai/dsh-client-ui-primitives') return stubPrimitives(ReactMock)
    throw new Error('unexpected require: ' + id)
  })
  if (next === null) throw new Error('loader.load was not called')
  return next.factory((id) => {
    if (id === 'react') return ReactMock
    if (id === '@deepseek-ai/dsh-client-ui-primitives') return stubPrimitives(ReactMock)
    throw new Error('unexpected require: ' + id)
  })
}

{
  const prevSession = globalThis.sessionStorage
  const draftStore = {}
  globalThis.sessionStorage = {
    getItem(key) { return Object.prototype.hasOwnProperty.call(draftStore, key) ? draftStore[key] : null },
    setItem(key, value) { draftStore[key] = String(value) },
    removeItem(key) { delete draftStore[key] },
  }
  const saved = {
    enabled: true,
    quotaMode: 'follow',
    showDock: true,
    dockLayout: 'own',
    showCapsule: true,
    showPopover: true,
    showTps: false,
    provider: 'opencode-go',
    currency: 'CNY',
    warningThreshold: 10,
    dangerThreshold: 5,
    refreshIntervalMs: 300000,
    clientPollIntervalMs: 30000,
    timeoutMs: 8000,
    baseUrl: 'https://api.deepseek.com',
    apiKey: '',
    opencodeApiKeyRef: 'OPENCODE_GO_API_KEY',
    opencodeApiKey: '',
    opencodeBaseUrl: 'https://opencode.ai/zen/go/v1/usage',
    providerQuotas: [{ providerId: 'go-work', enabled: true, sourceType: 'auto', templateId: 'opencode-go', sourceProviderId: '' }, { providerId: 'removed-provider', enabled: false, sourceType: 'template', templateId: 'opencode-go' }],
    quotaTemplates: [{ id: 'opencode-go', category: 'subscription', name: 'OpenCode Go 订阅用量', description: 'test' }],
    dshProviders: [{ id: 'go-work', name: 'Go 工作套餐', configured: true, quotaSupported: true, templateId: 'opencode-go' }],
    prices: { 'deepseek-v4-flash': { cacheHit: 0.02, cacheMiss: 1, output: 2 } },
    defaultPrices: { cacheHit: 0.1, cacheMiss: 1, output: 2 },
  }
  draftStore['dsh-credits.settingsDraft.state'] = JSON.stringify({
    baseline: saved,
    drafts: { display: { dockLayout: 'shared' }, pricing: { currency: 'EUR' } },
    open: { display: true, quota: true, thresholds: true, pricing: true, export: true },
  })
  const draftApi = loadClientFactory()
  const draftRegs = []
  draftApi.apply(makeSlotCtx(draftRegs))
  const draftSettings = slotOf(draftRegs, 'settings.section')
  const htmlDraft = renderToStaticMarkup(ReactMock.createElement(draftSettings.comp, { t: settingsT }))
  const htmlEnglishDraft = renderToStaticMarkup(ReactMock.createElement(draftSettings.comp, { t: translator('en') }))
  assert.ok(htmlEnglishDraft.includes('CNY (Chinese yuan ¥)'), 'currency options must follow the page language')
  assert.ok(htmlEnglishDraft.includes('USD (US dollar $)'))
  assert.ok(htmlEnglishDraft.includes('removed-provider'))
  assert.ok(htmlEnglishDraft.includes('Provider not configured'))
  assert.ok(htmlEnglishDraft.includes('Edit'), 'missing providers must remain editable')
  assert.doesNotMatch(htmlEnglishDraft, /人民币|美元|告急线|预警线|充足区间/)
  if (!htmlDraft.includes('未保存')) throw new Error('dirty draft should show unsaved badge')
if (!htmlDraft.includes('放弃修改')) throw new Error('dirty draft should show discard')
  if (!htmlDraft.includes('生成 TPS')) throw new Error('TPS display toggle missing from open display settings card')
  if (!htmlDraft.includes('已覆盖')) throw new Error('overridden field should show badge')
  if (!htmlDraft.includes('恢复默认')) throw new Error('overridden field should show restore default')
  if (!htmlDraft.includes('dshqb_layout_choice dshqb_layout_choice_selected')) throw new Error('dirty draft should restore the selected dock layout card')
  if (htmlDraft.includes('value="EUR"') || htmlDraft.includes('EUR (欧元 €)')) throw new Error('restored EUR drafts must not keep the fake currency label')
  if (!htmlDraft.includes('value="USD"')) throw new Error('restored EUR drafts must migrate to USD')
  if (!htmlDraft.includes('dshqb_switch')) throw new Error('display settings should render slider switches')
  if (!htmlDraft.includes('dshqb_field_grid')) throw new Error('threshold fields should use two-column grid')
  if (!htmlDraft.includes('dshqb_provider_quota_item') || !htmlDraft.includes('Go 工作套餐')) throw new Error('quota card should be centered on DSH provider rows')
  if (htmlDraft.includes('settings.exportDesc') || htmlDraft.includes('复制下方片段')) throw new Error('YAML body should not repeat the card description')
  if (!htmlDraft.includes('dshqb_code_copy') || !htmlDraft.includes('dshqb_copy_icon')) throw new Error('YAML code block should contain an icon-only copy button')
  globalThis.sessionStorage = prevSession
  globalThis.window.__ModuleLoader__.load = (entry) => { captured = entry }
  console.log('SETTINGS DRAFT RESTORE SMOKE TEST PASSED')
}

{
  const prevSession = globalThis.sessionStorage
  const providerSaved = {
    enabled: true,
    showDock: true,
    dockLayout: 'own',
    showCapsule: true,
    showPopover: true,
    showTps: true,
    currency: 'CNY',
    warningThreshold: 10,
    dangerThreshold: 5,
    refreshIntervalMs: 300000,
    clientPollIntervalMs: 30000,
    timeoutMs: 8000,
    prices: {},
    defaultPrices: { cacheHit: 0.1, cacheMiss: 1, output: 2 },
    providerQuotas: [{
      providerId: 'go-work',
      enabled: true,
      sourceType: 'auto',
      templateId: 'opencode-go',
      sourceProviderId: '',
      adapterId: 'provider:go-work',
      implicit: true,
      migrated: false,
    }],
    quotaTemplates: [
      { id: 'opencode-go', category: 'subscription', name: 'OpenCode Go 订阅用量', description: 'test' },
      { id: 'deepseek', category: 'balance', name: 'DeepSeek 官方余额', description: 'test' },
    ],
    dshProviders: [{ id: 'go-work', name: 'Go 工作套餐', configured: true, quotaSupported: true, templateId: 'opencode-go' }],
  }
  const renderProviderDraft = (binding) => {
    const draftStore = {
      'dsh-credits.settingsDraft.state': JSON.stringify({
        baseline: providerSaved,
        drafts: { quota: { providerQuotas: [binding] } },
        open: { quota: true },
      }),
    }
    globalThis.sessionStorage = {
      getItem(key) { return Object.prototype.hasOwnProperty.call(draftStore, key) ? draftStore[key] : null },
      setItem(key, value) { draftStore[key] = String(value) },
      removeItem(key) { delete draftStore[key] },
    }
    const providerDraftApi = loadClientFactory()
    const providerDraftRegs = []
    providerDraftApi.apply(makeSlotCtx(providerDraftRegs))
    return renderToStaticMarkup(ReactMock.createElement(slotOf(providerDraftRegs, 'settings.section').comp, { t: settingsT }))
  }
  const equivalentBinding = {
    ...providerSaved.providerQuotas[0],
    sourceType: 'template',
    _edited: true,
  }
  const htmlEquivalent = renderProviderDraft(equivalentBinding)
  if (htmlEquivalent.includes('未保存')) throw new Error('reverting a provider quota source to its saved meaning must clear dirty state')

  const changedBinding = {
    ...providerSaved.providerQuotas[0],
    sourceType: 'template',
    templateId: 'deepseek',
    _edited: true,
  }
  const htmlChanged = renderProviderDraft(changedBinding)
  if (!htmlChanged.includes('dshqb_provider_quota_item_dirty')) throw new Error('changed provider quota row must expose its own dirty state')
  if ((htmlChanged.match(/>未保存</g) ?? []).length < 2) throw new Error('dirty provider must show both card-level and provider-level unsaved badges')
  globalThis.sessionStorage = prevSession
  globalThis.window.__ModuleLoader__.load = (entry) => { captured = entry }
  console.log('PROVIDER QUOTA DIRTY STATE SMOKE TEST PASSED')
}

// ---------- OpenCode Go 场景 ----------
// 重新执行 bundle, 获得一个全新的模块实例与单例 store。
installFetch(() => ({
  ok: true,
  provider: 'opencode-go',
  fetchedAt: Date.now(),
  refreshIntervalMs: 300000,
  clientPollIntervalMs: 30000,
  currency: 'USD',
  thresholds: { warning: 10, danger: 5 },
  usage: {
    rolling: { status: 'ok', percent: 9, resetsAt: '2026-08-14T07:20:04.810Z' },
    weekly: { status: 'ok', percent: 12, resetsAt: '2026-08-17T00:00:00.810Z' },
    monthly: { status: 'ok', percent: 6, resetsAt: '2026-09-09T00:41:03.810Z' },
  },
  prices: {},
  defaultPrices: {},
}))
new Function('window', 'require', code)(globalThis.window, (id) => {
  if (id === 'react') return ReactMock
  if (id === '@deepseek-ai/dsh-client-ui-primitives') return stubPrimitives(ReactMock)
  throw new Error('unexpected require: ' + id)
})
if (captured === null) throw new Error('opencode bundle was not captured')
const opencodeApi = captured.factory((id) => {
  if (id === 'react') return ReactMock
  if (id === '@deepseek-ai/dsh-client-ui-primitives') return stubPrimitives(ReactMock)
  throw new Error('unexpected require: ' + id)
})
const opencodeRegs = []
opencodeApi.apply(makeSlotCtx(opencodeRegs))
const quotaDict = {
  'quota.readout': 'Go 额度 月 {monthly} · 周 {weekly} · 5h {rolling}',
  'quota.cardTitle': '🧾 OpenCode Go 额度',
  'quota.remaining': '剩余 {percent}',
  'quota.rolling': '5 小时滚动',
  'quota.weekly': '每周',
  'quota.monthly': '每月',
  'quota.resets': '{time} 重置',
  'quota.unavailable': 'OpenCode Go 额度不可用',
  'tariff.peak': '梁文峰时刻',
  'tariff.offPeak': '梁文谷时刻',
  'tariff.peakTitle': '梁文峰时刻：北京时间周一至周五（不含中国法定节假日）09:00–12:00、14:00–18:00\n梁文谷时刻：其余时段（含节假日、周末及调休补班周末）',
  'tariff.offPeakTitle': '梁文峰时刻：北京时间周一至周五（不含中国法定节假日）09:00–12:00、14:00–18:00\n梁文谷时刻：其余时段（含节假日、周末及调休补班周末）',
  'btn.refreshQuota': '点击立即刷新 OpenCode Go 额度',
  'btn.refreshingQuota': '正在刷新 OpenCode Go 额度...',
  'status.sufficient': '充足',
  'status.warning': '偏低',
  'status.danger': '告急',
  'card.updated': '更新于 {time} · 每 {interval} 刷新',
  'card.refreshHint': '💡 点击状态灯或卡片上的状态/百分比可立即刷新',
  'sessionCost': '本会话约 {amount}',
  'card.sessionTitle': '⚡ 本会话消耗',
  'card.noCost': '本会话暂未产生消耗',
  'card.sessionHintQuota': '💡 本会话按设置单价估算，实际扣减以 Go 套餐窗口为准。',
  'unit.minutes': '{n} 分钟',
  'unit.seconds': '{n} 秒',
  'model.unknown': '未知模型',
  'spend.pill': '{range} {amount}',
  'spend.today': '今天',
  'spend.open': '打开累计消耗',
}
const quotaT = (key, params) => {
  let out = quotaDict[key] ?? key
  for (const [k, v] of Object.entries(params ?? {})) out = out.replaceAll('{' + k + '}', String(v))
  return out
}
const QuotaComp = slotOf(opencodeRegs, 'conversation.composer.dock').comp
const quotaProps = {
  t: quotaT,
  useProjection: () => ({
    models: [],
    cost: 0,
    costByModel: {},
    tokens: { uncachedInput: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
    tokensByModel: {},
    legs: [],
    currency: 'USD',
  }),
}
renderToStaticMarkup(ReactMock.createElement(QuotaComp, quotaProps))
await new Promise((r) => setTimeout(r, 400))
const htmlQuota = renderToStaticMarkup(ReactMock.createElement(QuotaComp, quotaProps))
console.log('rendered (opencode-go):', htmlQuota)
if (!htmlQuota.includes('data-dshqb-dock')) throw new Error('dock merge marker missing on readout')
if (!htmlQuota.includes('data-dshqb-layout="own"')) throw new Error('default dock layout should be own line')
if (!htmlQuota.includes('Go 额度 月 6% · 周 12% · 5h 9%')) throw new Error('opencode quota readout missing')
if (!htmlQuota.includes('🧾 OpenCode Go 额度')) throw new Error('opencode quota card missing')
if (!htmlQuota.includes('剩余 88%')) throw new Error('opencode remaining badge missing')
if (!htmlQuota.includes('dshqb_quota_rows')) throw new Error('opencode quota rows missing')
if (htmlQuota.includes('dshqb_pricing_wrap')) throw new Error('DeepSeek pricing must be hidden in opencode-go mode')
if (!htmlQuota.includes('dshqb_quota_fill')) throw new Error('opencode quota progress fill missing')
if (!htmlQuota.includes('dshqb_cap')) throw new Error('spend capsule missing in opencode-go mode')
if (!htmlQuota.includes('dshqb_card_badge_btn')) throw new Error('quota remaining badge should be a refresh button')
  if (!htmlQuota.includes('梁文峰时刻') && !htmlQuota.includes('梁文谷时刻')) throw new Error('quota tariff badge should show current peak/valley period')
  if (htmlQuota.indexOf('梁文') > htmlQuota.indexOf('剩余 88%')) throw new Error('quota tariff badge should be left of remaining badge')
if (!htmlQuota.includes('dshqb_quota_pct_btn')) throw new Error('quota percent should be a refresh button')
console.log('OPENCODE CLIENT SMOKE TEST PASSED')

// ---------- 跟随对话模型供应商 ----------
installFetch(() => ({
  ok: true,
  provider: 'deepseek',
  defaultProvider: 'deepseek',
  fetchedAt: Date.now(),
  refreshIntervalMs: 300000,
  clientPollIntervalMs: 30000,
  currency: 'CNY',
  thresholds: { warning: 10, danger: 5 },
  isAvailable: true,
  balances: [
    { currency: 'CNY', total: 100.23, granted: 0, toppedUp: 100.23 },
  ],
  views: {
    deepseek: {
      ok: true,
      provider: 'deepseek',
      isAvailable: true,
      fetchedAt: Date.now(),
      balances: [
        { currency: 'CNY', total: 100.23, granted: 0, toppedUp: 100.23 },
      ],
    },
    'opencode-go': {
      ok: true,
      provider: 'opencode-go',
      fetchedAt: Date.now(),
      usage: {
        rolling: { status: 'ok', percent: 9, resetsAt: '2026-08-14T07:20:04.810Z' },
        weekly: { status: 'ok', percent: 12, resetsAt: '2026-08-17T00:00:00.810Z' },
        monthly: { status: 'ok', percent: 6, resetsAt: '2026-09-09T00:41:03.810Z' },
      },
    },
  },
  prices: {},
  defaultPrices: {},
}))

const dirSnap = {
  current: { provider: 'opencode-go', model: 'deepseek-v4-pro' },
  routable: true,
  groups: [],
  failures: [],
  status: 'ready',
  error: null,
}
const mockDirectory = {
  store: {
    subscribe(fn) { return () => {} },
    getSnapshot() { return dirSnap },
  },
  load: async () => dirSnap,
}
new Function('window', 'require', code)(globalThis.window, (id) => {
  if (id === 'react') return ReactMock
  if (id === '@deepseek-ai/dsh-client-ui-primitives') return stubPrimitives(ReactMock)
  throw new Error('unexpected require: ' + id)
})
const followApi = captured.factory((id) => {
  if (id === 'react') return ReactMock
  if (id === '@deepseek-ai/dsh-client-ui-primitives') return stubPrimitives(ReactMock)
  throw new Error('unexpected require: ' + id)
})
const followRegs = []
followApi.apply(makeSlotCtx(followRegs, (keys, fn) => {
  if (keys.includes('modelDirectories')) {
    fn({
      modelDirectories: {
        directoryFor() { return mockDirectory },
      },
    })
  }
}))
const followT = (key, params) => {
  const dict = { ...quotaDict, 'balance': '余额 {amount}', 'card.balanceTitle': '📊 账户余额' }
  let out = dict[key] ?? key
  for (const [k, v] of Object.entries(params ?? {})) out = out.replaceAll('{' + k + '}', String(v))
  return out
}
const FollowComp = slotOf(followRegs, 'conversation.composer.dock').comp
const followProps = {
  t: followT,
  sessionId: 'sess-follow',
  session: { sessionId: 'sess-follow', nodes: [] },
  useProjection: (key) => key === 'liveTokenUsage'
    ? ({ tokensPerSecond: 31.4 })
    : ({
        models: [],
        cost: 0,
        costByModel: {},
        tokens: { uncachedInput: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
        tokensByModel: {},
        legs: [],
        currency: 'CNY',
      }),
}
renderToStaticMarkup(ReactMock.createElement(FollowComp, followProps))
await new Promise((r) => setTimeout(r, 400))
const htmlFollowGo = renderToStaticMarkup(ReactMock.createElement(FollowComp, followProps))
if (!htmlFollowGo.includes('Go 额度 月 6% · 周 12% · 5h 9%')) throw new Error('switching to opencode-go model should show quota readout')
if (htmlFollowGo.includes('余额 ¥100.23')) throw new Error('opencode-go model should not show DeepSeek balance')

dirSnap.current = { provider: 'anthropic', model: 'claude-sonnet-4' }
const htmlFollowOther = renderToStaticMarkup(ReactMock.createElement(FollowComp, followProps))
if (!htmlFollowOther.includes('余额 ¥100.23')) throw new Error('other providers should fall back to DeepSeek balance')
if (htmlFollowOther.includes('Go 额度')) throw new Error('other providers should not show Go quota')
console.log('MODEL FOLLOW CLIENT SMOKE TEST PASSED')

// ---------- 自定义额度模式：忽略当前模型 ----------
dirSnap.current = { provider: 'anthropic', model: 'claude-sonnet-4' }
installFetch(() => ({
  ok: true,
  quotaMode: 'custom',
  provider: 'opencode-go',
  defaultProvider: 'opencode-go',
  fetchedAt: Date.now(),
  refreshIntervalMs: 300000,
  clientPollIntervalMs: 30000,
  currency: 'CNY',
  thresholds: { warning: 10, danger: 5 },
  isAvailable: true,
  balances: [
    { currency: 'CNY', total: 100.23, granted: 0, toppedUp: 100.23 },
  ],
  views: {
    deepseek: {
      ok: true,
      provider: 'deepseek',
      isAvailable: true,
      fetchedAt: Date.now(),
      balances: [
        { currency: 'CNY', total: 100.23, granted: 0, toppedUp: 100.23 },
      ],
    },
    'opencode-go': {
      ok: true,
      provider: 'opencode-go',
      fetchedAt: Date.now(),
      usage: {
        rolling: { status: 'ok', percent: 9, resetsAt: '2026-08-14T07:20:04.810Z' },
        weekly: { status: 'ok', percent: 12, resetsAt: '2026-08-17T00:00:00.810Z' },
        monthly: { status: 'ok', percent: 6, resetsAt: '2026-09-09T00:41:03.810Z' },
      },
    },
  },
  prices: {},
  defaultPrices: {},
}))
new Function('window', 'require', code)(globalThis.window, (id) => {
  if (id === 'react') return ReactMock
  if (id === '@deepseek-ai/dsh-client-ui-primitives') return stubPrimitives(ReactMock)
  throw new Error('unexpected require: ' + id)
})
const customApi = captured.factory((id) => {
  if (id === 'react') return ReactMock
  if (id === '@deepseek-ai/dsh-client-ui-primitives') return stubPrimitives(ReactMock)
  throw new Error('unexpected require: ' + id)
})
const customRegs = []
customApi.apply(makeSlotCtx(customRegs, (keys, fn) => {
  if (keys.includes('modelDirectories')) {
    fn({
      modelDirectories: {
        directoryFor() { return mockDirectory },
      },
    })
  }
}))
const CustomComp = slotOf(customRegs, 'conversation.composer.dock').comp
renderToStaticMarkup(ReactMock.createElement(CustomComp, followProps))
await new Promise((r) => setTimeout(r, 400))
const htmlCustom = renderToStaticMarkup(ReactMock.createElement(CustomComp, followProps))
if (!htmlCustom.includes('Go 额度 月 6% · 周 12% · 5h 9%')) throw new Error('custom mode should keep Go quota even on anthropic model')
if (htmlCustom.includes('余额 ¥100.23')) throw new Error('custom Go source should not show DeepSeek balance')
console.log('CUSTOM QUOTA MODE CLIENT SMOKE TEST PASSED')

// ---------- 自定义 metric 额度源 ----------
dirSnap.current = { provider: 'my-provider', model: 'my-model' }
installFetch(() => ({
  ok: true,
  quotaMode: 'custom',
  provider: 'custom-metric',
  defaultProvider: 'custom-metric',
  fetchedAt: Date.now(),
  refreshIntervalMs: 300000,
  clientPollIntervalMs: 30000,
  currency: 'USD',
  thresholds: { warning: 10, danger: 5 },
  quotaSources: [
    { id: 'deepseek', kind: 'balance', name: 'DeepSeek 官方余额', providerIds: ['deepseek'], default: true },
    { id: 'custom-metric', kind: 'metric', name: 'Custom Metric', providerIds: ['my-provider'], default: false },
  ],
  providerQuotaMap: { 'my-provider': 'provider:my-provider', deepseek: null },
  views: {
    deepseek: {
      ok: true,
      provider: 'deepseek',
      kind: 'balance',
      isAvailable: true,
      fetchedAt: Date.now(),
      balances: [{ currency: 'CNY', total: 100.23, granted: 0, toppedUp: 100.23 }],
    },
    'provider:my-provider': {
      ok: true,
      provider: 'provider:my-provider',
      providerId: 'my-provider',
      kind: 'metric',
      name: 'Custom Metric',
      fetchedAt: Date.now(),
      metrics: [
        { key: 'remaining', label: '剩余额度', value: 25, total: 100, unit: '%', resetsAt: '2026-08-17T00:00:00.000Z' },
        { key: 'balance', label: '账户余额', value: 0, total: 0, unit: 'CNY', resetsAt: null },
        { key: 'overdrawn', label: '透支额度', value: -20, total: 100, unit: 'CNY', resetsAt: null },
      ],
    },
  },
  prices: {},
  defaultPrices: {},
}))
new Function('window', 'require', code)(globalThis.window, (id) => {
  if (id === 'react') return ReactMock
  if (id === '@deepseek-ai/dsh-client-ui-primitives') return stubPrimitives(ReactMock)
  throw new Error('unexpected require: ' + id)
})
const customMetricApi = captured.factory((id) => {
  if (id === 'react') return ReactMock
  if (id === '@deepseek-ai/dsh-client-ui-primitives') return stubPrimitives(ReactMock)
  throw new Error('unexpected require: ' + id)
})
const customMetricRegs = []
customMetricApi.apply(makeSlotCtx(customMetricRegs, (keys, fn) => {
  if (keys.includes('modelDirectories')) {
    fn({
      modelDirectories: {
        directoryFor() { return mockDirectory },
      },
    })
  }
}))
const CustomMetricComp = slotOf(customMetricRegs, 'conversation.composer.dock').comp
const customMetricT = (key, params) => {
  const dict = {
    'quota.cardTitleCustom': '🎯 额度用量',
    'quota.remaining': '剩余 {percent}',
    'quota.resets': '{time} 重置',
    'quota.valueTotal': '剩余 {value} / {total} {unit}',
    'quota.unavailableCustom': '额度用量不可用',
    'quota.errorCustom': '【额度用量】异常: {error}',
    'btn.refreshCustom': '点击立即刷新额度',
    'btn.refreshingCustom': '正在刷新额度...',
    'card.sessionHintCustom': '💡 本会话按设置单价估算，实际扣减以所选套餐/额度为准。',
  }
  if (dict[key] !== undefined) {
    let out = dict[key]
    for (const [k, v] of Object.entries(params ?? {})) out = out.replaceAll('{' + k + '}', String(v))
    return out
  }
  return followT(key, params)
}
const customMetricProps = { ...followProps, t: customMetricT }
renderToStaticMarkup(ReactMock.createElement(CustomMetricComp, customMetricProps))
await new Promise((r) => setTimeout(r, 400))
const htmlCustomMetric = renderToStaticMarkup(ReactMock.createElement(CustomMetricComp, customMetricProps))
if (!htmlCustomMetric.includes('剩余额度 25%')) throw new Error('custom metric readout missing')
if (!htmlCustomMetric.includes('Custom Metric · 剩余额度 25%')) throw new Error('custom metric source name missing from readout')
if (!htmlCustomMetric.includes('🎯 Custom Metric')) throw new Error('custom metric source name missing from card title')
if (!htmlCustomMetric.includes('账户余额 0 CNY')) throw new Error('zero scalar metric must remain visible')
if (!htmlCustomMetric.includes('透支额度 -20%')) throw new Error('negative metric percentage must not be clamped to zero')
if (htmlCustomMetric.includes('透支额度 0%')) throw new Error('negative metric percentage must not render as zero')
if (htmlCustomMetric.includes('额度用量不可用')) throw new Error('zero scalar metric must not be marked unavailable')
if (!htmlCustomMetric.includes('● 告急')) throw new Error('zero scalar metric should render a critical status badge')
if (!htmlCustomMetric.includes('dshqb_quota_rows')) throw new Error('custom metric quota rows missing')
if (!htmlCustomMetric.includes('2026/8/17 08:00:00 重置') && !htmlCustomMetric.includes('2026/8/17 00:00:00 重置')) throw new Error('custom metric reset time missing')
if (htmlCustomMetric.includes('dshqb_pricing_wrap')) throw new Error('DeepSeek pricing must be hidden for custom metric')
dirSnap.current = { provider: 'unconfigured-provider', model: 'other-model' }
const htmlUnconfiguredProvider = renderToStaticMarkup(ReactMock.createElement(CustomMetricComp, customMetricProps))
if (htmlUnconfiguredProvider.includes('Custom Metric') || htmlUnconfiguredProvider.includes('账户余额 0 CNY')) throw new Error('unconfigured provider must not fall back to another provider quota')
console.log('CUSTOM METRIC CLIENT SMOKE TEST PASSED')

// ---------- 展示开关 ----------
installFetch(() => ({
  ok: true,
  showDock: false,
  showCapsule: true,
  showPopover: false,
  showTps: false,
  fetchedAt: Date.now(),
  refreshIntervalMs: 300000,
  clientPollIntervalMs: 30000,
  currency: 'CNY',
  thresholds: { warning: 10, danger: 5 },
  isAvailable: true,
  balances: [
    { currency: 'CNY', total: 100.23, granted: 0, toppedUp: 100.23 },
  ],
  prices: {},
  defaultPrices: {},
}))
new Function('window', 'require', code)(globalThis.window, (id) => {
  if (id === 'react') return ReactMock
  if (id === '@deepseek-ai/dsh-client-ui-primitives') return stubPrimitives(ReactMock)
  throw new Error('unexpected require: ' + id)
})
const flagsApi = captured.factory((id) => {
  if (id === 'react') return ReactMock
  if (id === '@deepseek-ai/dsh-client-ui-primitives') return stubPrimitives(ReactMock)
  throw new Error('unexpected require: ' + id)
})
const flagsRegs = []
flagsApi.apply(makeSlotCtx(flagsRegs))
const FlagsComp = slotOf(flagsRegs, 'conversation.composer.dock').comp
renderToStaticMarkup(ReactMock.createElement(FlagsComp, followProps))
await new Promise((r) => setTimeout(r, 400))
const htmlFlags = renderToStaticMarkup(ReactMock.createElement(FlagsComp, followProps))
if (htmlFlags.includes('dshqb_root')) throw new Error('showDock=false should hide the bottom bar')
if (htmlFlags.includes('dshqb_popover')) throw new Error('hidden dock should not render hover card')
if (htmlFlags.includes('TPS 31.4 tok/s')) throw new Error('showTps=false should hide TPS')
if (!htmlFlags.includes('dshqb_cap')) throw new Error('showCapsule=true should keep spend capsule')
if (!htmlFlags.includes('dshqb_host')) throw new Error('capsule should use zero-size host when dock is hidden')
const MockDocumentPortal = ({ children }) => ReactMock.createElement('div', { 'data-document-portal': '' }, children)
const htmlPortaledHiddenDock = renderToStaticMarkup(ReactMock.createElement(FlagsComp, {
  ...followProps,
  useDocumentPortal: () => MockDocumentPortal,
}))
if (!htmlPortaledHiddenDock.includes('data-document-portal=""') || !htmlPortaledHiddenDock.includes('dshqb_cap')) {
  throw new Error('DSH 0.3 useDocumentPortal must portal spend capsule when dock is hidden')
}
const htmlPortaledVisibleDock = renderToStaticMarkup(ReactMock.createElement(Comp, {
  ...followProps,
  useDocumentPortal: () => MockDocumentPortal,
}))
if (!htmlPortaledVisibleDock.includes('data-document-portal=""') || !htmlPortaledVisibleDock.includes('dshqb_cap')) {
  throw new Error('DSH 0.3 useDocumentPortal must portal spend capsule out of composer seat')
}
console.log('DISPLAY FLAGS CLIENT SMOKE TEST PASSED')

// ---------- 全局功能开关 ----------
installFetch(() => ({
  ok: true,
  enabled: false,
  showDock: true,
  showCapsule: true,
  showPopover: true,
  showTps: true,
  fetchedAt: Date.now(),
  refreshIntervalMs: 300000,
  clientPollIntervalMs: 30000,
  currency: 'CNY',
  thresholds: { warning: 10, danger: 5 },
  isAvailable: true,
  balances: [{ currency: 'CNY', total: 100.23, granted: 0, toppedUp: 100.23 }],
  prices: {},
  defaultPrices: {},
}))
new Function('window', 'require', code)(globalThis.window, (id) => {
  if (id === 'react') return ReactMock
  if (id === '@deepseek-ai/dsh-client-ui-primitives') return stubPrimitives(ReactMock)
  throw new Error('unexpected require: ' + id)
})
const disabledApi = captured.factory((id) => {
  if (id === 'react') return ReactMock
  if (id === '@deepseek-ai/dsh-client-ui-primitives') return stubPrimitives(ReactMock)
  throw new Error('unexpected require: ' + id)
})
const disabledRegs = []
disabledApi.apply(makeSlotCtx(disabledRegs))
const DisabledComp = slotOf(disabledRegs, 'conversation.composer.dock').comp
renderToStaticMarkup(ReactMock.createElement(DisabledComp, followProps))
await new Promise((r) => setTimeout(r, 400))
const htmlDisabled = renderToStaticMarkup(ReactMock.createElement(DisabledComp, followProps))
if (!htmlDisabled.includes('dshqb_root') || !htmlDisabled.includes('dshqb_cap')) throw new Error('legacy enabled=false must not hide quota UI')
console.log('LEGACY ENABLE FLAG IGNORED CLIENT SMOKE TEST PASSED')

// ---------- 回退定价 / 无定价标注 ----------
installFetch(() => ({
  ok: true,
  fetchedAt: Date.now(),
  refreshIntervalMs: 300000,
  clientPollIntervalMs: 30000,
  currency: 'CNY',
  thresholds: { warning: 10, danger: 5 },
  isAvailable: true,
  balances: [{ currency: 'CNY', total: 100.23, granted: 0, toppedUp: 100.23 }],
  prices: {},
  defaultPrices: { cacheHit: 0.1, cacheMiss: 1, output: 2 },
}))
new Function('window', 'require', code)(globalThis.window, (id) => {
  if (id === 'react') return ReactMock
  if (id === '@deepseek-ai/dsh-client-ui-primitives') return stubPrimitives(ReactMock)
  throw new Error('unexpected require: ' + id)
})
const fallbackApi = captured.factory((id) => {
  if (id === 'react') return ReactMock
  if (id === '@deepseek-ai/dsh-client-ui-primitives') return stubPrimitives(ReactMock)
  throw new Error('unexpected require: ' + id)
})
const fallbackRegs = []
fallbackApi.apply(makeSlotCtx(fallbackRegs))
const FallbackComp = slotOf(fallbackRegs, 'conversation.composer.dock').comp
const fallbackProps = {
  ...props,
  useProjection: (key) => key === 'liveTokenUsage' ? ({ tokensPerSecond: 0 }) : ({
    models: ['deepseek-v5-flash-preview', 'glm-4.6'],
    cost: 0,
    costByModel: { 'deepseek-v5-flash-preview': 0, 'glm-4.6': 0 },
    tokens: { uncachedInput: 2000000, cacheRead: 0, cacheWrite: 0, output: 0 },
    legs: [
      { t: Date.parse('2026-09-11T01:00:00.000Z'), model: 'deepseek-v5-flash-preview', uncachedInput: 1000000, cacheRead: 0, cacheWrite: 0, output: 0 },
      { t: Date.parse('2026-09-11T01:00:00.000Z'), model: 'glm-4.6', uncachedInput: 1000000, cacheRead: 0, cacheWrite: 0, output: 0 },
    ],
    currency: 'CNY',
  }),
}
renderToStaticMarkup(ReactMock.createElement(FallbackComp, fallbackProps))
await new Promise((r) => setTimeout(r, 400))
const htmlFallback = renderToStaticMarkup(ReactMock.createElement(FallbackComp, fallbackProps))
if (!htmlFallback.includes('deepseek-v5-flash-preview')) throw new Error('fallback model row missing')
if (!htmlFallback.includes('glm-4.6')) throw new Error('unpriced model row missing')
if ((htmlFallback.match(/dshqb_warn_badge/g) ?? []).length < 2) throw new Error('both fallback and unpriced rows must show the warning badge')
if (!htmlFallback.includes('已回退为 deepseek-flash 的默认定价估算')) throw new Error('family fallback tooltip missing')
if (!htmlFallback.includes('未找到该模型的定价，金额无法计算')) throw new Error('unpriced tooltip missing')
if (!htmlFallback.includes('无法计算')) throw new Error('unpriced amount should show cannot-compute')
if (!htmlFallback.includes('¥2.00')) throw new Error('family fallback amount should use the default Flash price')
console.log('FALLBACK / UNPRICED PRICING CLIENT SMOKE TEST PASSED')

// ---------- TPS 估算 / 精确两种显示 ----------
installFetch(() => ({
  ok: true,
  fetchedAt: Date.now(),
  refreshIntervalMs: 300000,
  clientPollIntervalMs: 30000,
  currency: 'CNY',
  thresholds: { warning: 10, danger: 5 },
  isAvailable: true,
  balances: [{ currency: 'CNY', total: 100.23, granted: 0, toppedUp: 100.23 }],
  prices: {},
  defaultPrices: {},
}))
new Function('window', 'require', code)(globalThis.window, (id) => {
  if (id === 'react') return ReactMock
  if (id === '@deepseek-ai/dsh-client-ui-primitives') return stubPrimitives(ReactMock)
  throw new Error('unexpected require: ' + id)
})
const tpsApi = captured.factory((id) => {
  if (id === 'react') return ReactMock
  if (id === '@deepseek-ai/dsh-client-ui-primitives') return stubPrimitives(ReactMock)
  throw new Error('unexpected require: ' + id)
})
const tpsRegs = []
tpsApi.apply(makeSlotCtx(tpsRegs))
const TpsComp = slotOf(tpsRegs, 'conversation.composer.dock').comp

// 本步进行中、沿用上一步数值：斜体 + 说明"显示的是上一步"。
const pendingProps = {
  ...props,
  useProjection: (key) => key === 'liveTokenUsage' ? ({ tokensPerSecond: 128.5, pending: true }) : props.useProjection(key),
}
renderToStaticMarkup(ReactMock.createElement(TpsComp, pendingProps))
await new Promise((r) => setTimeout(r, 400))
const htmlPending = renderToStaticMarkup(ReactMock.createElement(TpsComp, pendingProps))
if (!htmlPending.includes('TPS 129 tok/s')) throw new Error('pending TPS should still show the previous number')
if (!htmlPending.includes('dshqb_tps_stale')) throw new Error('a carried-over TPS reading must render in the stale (italic) style')
if (!htmlPending.includes('上一步的速度')) throw new Error('pending TPS should explain that it shows the previous step')

// 流式估算：同样斜体，但说明是估算值。
const estProps = {
  ...props,
  useProjection: (key) => key === 'liveTokenUsage' ? ({ tokensPerSecond: 128.5, estimate: true }) : props.useProjection(key),
}
renderToStaticMarkup(ReactMock.createElement(TpsComp, estProps))
await new Promise((r) => setTimeout(r, 400))
const htmlEst = renderToStaticMarkup(ReactMock.createElement(TpsComp, estProps))
if (!htmlEst.includes('dshqb_tps_stale')) throw new Error('an estimated TPS reading must render in the stale (italic) style')
if (!htmlEst.includes('按流式字符数估算')) throw new Error('estimated TPS should explain that it is an estimate')

// 本步已结算：正体、标题为官方口径。
const exactProps = {
  ...props,
  useProjection: (key) => key === 'liveTokenUsage' ? ({ tokensPerSecond: 128.5 }) : props.useProjection(key),
}
renderToStaticMarkup(ReactMock.createElement(TpsComp, exactProps))
await new Promise((r) => setTimeout(r, 400))
const htmlExact = renderToStaticMarkup(ReactMock.createElement(TpsComp, exactProps))
if (!htmlExact.includes('TPS 129 tok/s')) throw new Error('exact TPS should render the current step value')
if (htmlExact.includes('dshqb_tps_stale')) throw new Error('a settled TPS reading must not be italic')
if (!htmlExact.includes('本步平均输出速度')) throw new Error('exact TPS should explain the official semantics')
console.log('TPS PENDING / ESTIMATE / EXACT CLIENT SMOKE TEST PASSED')

new Function('window', code.replace('exports.apply = apply;',
  'exports.refresh = refresh; exports.isPeakBeijing = isPeakBeijing; exports.officialRateFor = officialRateFor; exports.priceSession = priceSession; exports.resolveClientPriceInfo = resolveClientPriceInfo; exports.snapshotModelPrice = snapshotModelPrice; exports.configToForm = configToForm; exports.generateYaml = generateYaml; exports.mergeQuotaView = mergeQuotaView; exports.quotaErrorMessage = quotaErrorMessage; exports.quotaErrorShort = quotaErrorShort; exports.apply = apply;'))(globalThis.window)
const accountHelpers = captured.factory((id) => {
  if (id === 'react') return ReactMock
  if (id === '@deepseek-ai/dsh-client-ui-primitives') return stubPrimitives(ReactMock)
  throw new Error('unexpected require: ' + id)
})
const signedOut = { kind: 'balance', ok: false, error: 'deepseek-account-signed-out' }
const customRate = { cacheHit: 0, cacheMiss: 2, output: 0, schedules: [{ from: '2026-08-01T00:00:00Z', to: '2026-09-01T00:00:00Z', cacheHit: 0, cacheMiss: 0.5, output: 0 }] }
const customConfig = { currency: 'CNY', prices: { custom: customRate }, providerPrices: { work: { custom: { cacheHit: 0, cacheMiss: 0.2, output: 0 } } } }
const customTime = Date.parse(customRate.schedules[0].from)
assert.equal(accountHelpers.resolveClientPriceInfo(customConfig, 'custom', customTime, 'personal').rate.cacheMiss, 0.5)
assert.equal(accountHelpers.resolveClientPriceInfo(customConfig, 'custom', Date.parse(customRate.schedules[0].to), 'personal').rate.cacheMiss, 2)
assert.equal(accountHelpers.resolveClientPriceInfo(customConfig, 'custom', customTime, 'work').rate.cacheMiss, 0.2)
const tinyLegs = Array.from({ length: 100 }, () => ({ t: customTime, provider: 'work', model: 'custom', uncachedInput: 1, cacheRead: 0, cacheWrite: 0, output: 0 }))
assert.equal(accountHelpers.priceSession({ legs: tinyLegs }, customConfig).costByModel['work/custom'], 0.00002)
assert.deepEqual(accountHelpers.snapshotModelPrice(customRate).schedules, customRate.schedules, 'dirty comparison must retain price periods')
assert.deepEqual(accountHelpers.configToForm(customConfig).prices.custom.schedules, customRate.schedules, 'loading settings must retain price periods')
assert.deepEqual(accountHelpers.configToForm(customConfig).providerPrices, customConfig.providerPrices)
const customYaml = accountHelpers.generateYaml(accountHelpers.configToForm(customConfig))
assert.ok(customYaml.includes('providerPrices: ' + JSON.stringify(customConfig.providerPrices)))
assert.ok(customYaml.includes(JSON.stringify(customRate.schedules)), 'YAML export must retain price periods')
console.log('PROVIDER / SCHEDULE / TINY COST CLIENT TEST PASSED')
await accountHelpers.refresh()
for (let day = Date.parse('2026-01-01T00:00:00Z'); day < Date.parse('2028-01-01T00:00:00Z'); day += 86400000) {
  for (const hour of [0, 1, 3, 4, 6, 9, 10, 16]) {
    const time = day + hour * 3600000
    assert.equal(accountHelpers.isPeakBeijing(time), isPeakBeijing(time), `client/host tariff mismatch at ${new Date(time).toISOString()}`)
  }
}
assert.equal(accountHelpers.officialRateFor('deepseek-v4-pro', 'CNY', Date.parse('2026-10-01T10:00:00+08:00')).cacheMiss, 4.5)
assert.equal(accountHelpers.officialRateFor('deepseek-v4-pro', 'CNY', Date.parse('2026-10-08T10:00:00+08:00')).cacheMiss, 9)
assert.equal(accountHelpers.officialRateFor('deepseek-v4-pro', 'CNY', Date.parse('2027-02-08T10:00:00+08:00')).cacheMiss, 4.5)
assert.equal(accountHelpers.officialRateFor('deepseek-v4-pro', 'CNY', Date.parse('2027-02-15T10:00:00+08:00')).cacheMiss, 9)
console.log('HOLIDAY CLIENT / HOST PRICING PARITY PASSED')
const signedOutView = accountHelpers.mergeQuotaView({
  kind: 'balance', ok: true, isAvailable: true,
  balances: [{ currency: 'CNY', total: 88.5 }],
  views: { 'provider:deepseek-account': signedOut },
}, 'provider:deepseek-account')
if (signedOutView.balances !== undefined || signedOutView.isAvailable !== undefined) throw new Error('signed-out account must not inherit the default API-key wallet')
if (accountHelpers.quotaErrorMessage(signedOut, (key) => key) !== 'quota.accountSignedOut') throw new Error('account error must prompt sign-in')
if (accountHelpers.quotaErrorShort(signedOut, (key) => key) !== 'quota.accountSignedOut') throw new Error('account readout must prompt sign-in')
console.log('ACCOUNT SIGN-OUT CLIENT SMOKE TEST PASSED')

// Range changes must neither relabel an old result nor accept an old host's fallback to today.
new Function('window', code.replace('exports.apply = apply;', 'exports.spendStore = spendStore; exports.SpendCapsule = SpendCapsule; exports.apply = apply;'))(globalThis.window)
const spendApi = captured.factory((id) => {
  if (id === 'react') return ReactMock
  if (id === '@deepseek-ai/dsh-client-ui-primitives') return stubPrimitives(ReactMock)
  throw new Error('unexpected require: ' + id)
})
const pendingSpend = []
globalThis.fetch = (url) => new Promise((resolve, reject) => pendingSpend.push({ url, resolve, reject }))
const store = spendApi.spendStore
const weekRequest = store.setRange('week')
const allRequest = store.setRange('all')
assert.equal(store.getSnapshot().status, 'loading')
assert.equal(store.getSnapshot().payload, null, 'a new range must not display the previous amount')
assert.match(pendingSpend[1].url, /range=all/)
pendingSpend[1].resolve({ ok: true, json: async () => ({ ok: true, range: 'all', cost: 163.102845 }) })
await allRequest
pendingSpend[0].resolve({ ok: true, json: async () => ({ ok: true, range: 'week', cost: 1.214385 }) })
await weekRequest
assert.equal(store.getSnapshot().range, 'all')
assert.equal(store.getSnapshot().payload.cost, 163.102845, 'a late response must not overwrite the selected range')
pendingSpend.length = 0
const staleFailure = store.refresh()
const latestRequest = store.refresh()
pendingSpend[1].resolve({ ok: true, json: async () => ({ ok: true, range: 'all', cost: 164 }) })
await latestRequest
pendingSpend[0].reject(new Error('obsolete request failed'))
await staleFailure
assert.equal(store.getSnapshot().status, 'ok', 'a late error must not discard the latest result')
pendingSpend.length = 0
const oldHostRequest = store.setRange('all')
pendingSpend[0].resolve({ ok: true, json: async () => ({ ok: true, range: 'today', cost: 0.318293 }) })
await oldHostRequest
assert.equal(store.getSnapshot().status, 'error')
assert.equal(store.getSnapshot().payload.error, 'spend-range-mismatch')
const savedSyncExternalStore = ReactMock.useSyncExternalStore
ReactMock.useSyncExternalStore = (_subscribe, getSnapshot) => getSnapshot()
const mismatchMarkup = renderToStaticMarkup(ReactMock.createElement(spendApi.SpendCapsule, { t: translator('zh') }))
ReactMock.useSyncExternalStore = savedSyncExternalStore
assert.ok(mismatchMarkup.includes(translator('zh')('spend.restart')), 'an old host must show the restart instruction')
assert.ok(!mismatchMarkup.includes('¥0.32'), 'today must not be shown as all-time spend')
console.log('SPEND RANGE / REQUEST ORDER / OLD HOST CLIENT TEST PASSED')
console.log('CLIENT SMOKE TEST PASSED (ZERO-DEPENDENCY)')
process.exit(0)
