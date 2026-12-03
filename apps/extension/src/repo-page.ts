import type { RepoLabel } from '@monica/task/contract'
import {
  EffortSchema,
  ModelSchema,
  type RunSettings,
  unsendableReason,
} from '@monica/task/run-settings'

import type {
  RunSettingsReply,
  RunSettingsRequest,
  SaveRunSettingsReply,
} from './run-settings-relay.ts'

const REPO_ROOT = /^\/([^/]+)\/([^/]+)\/?$/
// GitHub は class 名の形を画面ごとに変え、README の section はログインせずに README の無い repo を開くと無いので、testid の付いた file の一覧を目印にする。
const FILE_LIST = '[data-testid="directory-content"]'
const SAVE_DELAY_MS = 500
const GITHUB_ASSETS = 'https://github.githubassets.com'
const MODELS = ModelSchema.options
const EFFORTS = EffortSchema.options

type Override = RunSettings['overrides'][number]
type Field = 'model' | 'effort' | 'prompt'

type Status =
  | { kind: 'idle' }
  | { kind: 'saving' }
  | { kind: 'blocked' }
  | { kind: 'saved'; at: Date }
  | { kind: 'failed'; message: string }

type Panel = { repo: string; root: HTMLElement; unreachable: () => boolean; dispose: () => void }

// Chrome Extension の reload の後は、古い content script から service worker に届かない。
const RELOADED = Symbol('monica reloaded')
let monicaReloaded = false

async function send<T>(request: RunSettingsRequest): Promise<T | typeof RELOADED> {
  try {
    return (await chrome.runtime.sendMessage(request)) as T
  } catch {
    monicaReloaded = true
    return RELOADED
  }
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Partial<Omit<HTMLElementTagNameMap[K], 'style'>> & { class?: string; style?: string } = {},
  ...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const { class: className, style, ...rest } = props
  const node = Object.assign(document.createElement(tag), rest)
  if (className) node.className = className
  if (style) node.style.cssText = style
  node.append(...children)
  return node
}

// GitHub のページの script が値を書き換えて送った event では保存しない。保存した prompt は次の Run で claude に渡るため。
function trusted<E extends Event>(handler: (event: E) => void): (event: E) => void {
  return (event) => {
    if (event.isTrusted) handler(event)
  }
}

function pill(name: string, color: string | null): HTMLElement {
  const label = el('span', { class: 'IssueLabel', textContent: name })
  if (color === null) return label
  const [r, g, b] = [0, 2, 4].map((i) => Number.parseInt(color.slice(i, i + 2), 16))
  const dark = (r ?? 0) * 0.3 + (g ?? 0) * 0.59 + (b ?? 0) * 0.11 < 140
  label.style.cssText = `background:#${color};color:${dark ? '#fff' : '#24292f'};border:1px solid ${color === 'ffffff' ? '#d0d7de' : 'transparent'}`
  return label
}

const inherited = (value: string | null) => `↓ ${value ?? 'ラベルの規則のプロンプト'}`

function select<T extends string>(
  options: readonly T[],
  value: T | null,
  { inheritedText, onChange }: { inheritedText?: string; onChange: (value: T | null) => void },
): HTMLSelectElement {
  const node = el('select', { class: 'form-select select-sm' })
  if (inheritedText !== undefined)
    node.append(el('option', { value: '', textContent: inheritedText }))
  for (const option of options) node.append(el('option', { value: option, textContent: option }))
  node.value = value ?? ''
  node.addEventListener(
    'change',
    trusted(() => onChange(node.value === '' ? null : (node.value as T))),
  )
  return node
}

function problemOf(prompt: string | null): string | null {
  const reason = prompt === null ? null : unsendableReason(prompt)
  return reason && `送れないプロンプト: ${reason}`
}

function promptInput(
  value: string | null,
  placeholder: string,
  onChange: (value: string | null) => void,
): { cell: HTMLElement; input: HTMLInputElement } {
  const input = el('input', {
    class: 'form-control input-sm width-full',
    value: value ?? '',
    placeholder,
  })
  const problem = el('div', { class: 'f6', style: 'color:var(--fgColor-danger, #d1242f)' })
  const show = (prompt: string | null) => (problem.textContent = problemOf(prompt) ?? '')
  show(value)
  input.addEventListener(
    'input',
    trusted(() => {
      const next = input.value === '' ? null : input.value
      show(next)
      onChange(next)
    }),
  )
  return { cell: el('td', {}, input, problem), input }
}

function createPanel(repo: string): Panel {
  const root = el('div')
  root.dataset.monicaRunSettings = repo
  // GitHub のページの script は event を出さずに入力欄の値を書き換えられ、次の本物の打鍵でその値ごと保存させられるので、ページから辿れない closed な shadow root に入れる。
  const shadow = root.attachShadow({ mode: 'closed' })
  // shadow root には GitHub の CSS が届かない。ページの link を写すと onload などの属性ごと写り、その handler がページに shadow root を渡すので、GitHub の配信元の URL だけを新しい link に写す。
  for (const { href } of document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')) {
    if (URL.parse(href)?.origin === GITHUB_ASSETS)
      shadow.append(el('link', { rel: 'stylesheet', href }))
  }
  const box = el('div', { class: 'Box mb-3' })
  shadow.append(box)
  const toggle = el('button', { type: 'button', class: 'btn-octicon', ariaExpanded: 'true' })
  const summary = el('span', { class: 'color-fg-muted f6', hidden: true })
  const statusText = el('span', { class: 'f6 color-fg-muted' })
  statusText.setAttribute('aria-live', 'polite')
  const header = el(
    'div',
    { class: 'Box-header d-flex flex-items-center', style: 'gap:8px' },
    toggle,
    el('h3', { class: 'Box-title flex-1', textContent: 'Claude Code の Run 設定' }),
    summary,
    statusText,
  )
  const body = el('div', { class: 'Box-body', textContent: '読み込み中…' })
  box.append(header, body)

  let settings: RunSettings | null = null
  let labels: RepoLabel[] = []
  let open = true
  let unreachable = false
  let status: Status = { kind: 'idle' }
  let timer: ReturnType<typeof setTimeout> | undefined
  let dirty = false
  let inFlight = false
  let refreshInherited: (() => void)[] = []

  const labelColor = (name: string) => labels.find((label) => label.name === name)?.color ?? null
  const prompts = () =>
    settings ? [settings.defaults.prompt, ...settings.overrides.map((o) => o.prompt)] : []
  const hasProblem = () => prompts().some((prompt) => problemOf(prompt) !== null)

  function renderHeader() {
    toggle.textContent = open ? '▾' : '▸'
    toggle.setAttribute('aria-expanded', String(open))
    summary.hidden = open || !settings
    if (settings) {
      const { model, effort, prompt } = settings.defaults
      summary.textContent = `${model} · ${effort} · ${prompt ?? 'ラベルの規則のプロンプト'} · 上書き ${settings.overrides.length} 件`
    }
    body.hidden = !open
    statusText.textContent = {
      idle: '変更は自動で保存',
      saving: '保存中…',
      blocked: 'プロンプトを直すと保存します',
      saved: status.kind === 'saved' ? `保存しました ${status.at.toLocaleTimeString('ja-JP')}` : '',
      failed: status.kind === 'failed' ? `保存できませんでした: ${status.message}` : '',
    }[status.kind]
  }

  function setStatus(next: Status) {
    status = next
    renderHeader()
  }

  async function flush() {
    if (inFlight || !dirty || !settings) return
    if (hasProblem()) return setStatus({ kind: 'blocked' })
    inFlight = true
    dirty = false
    const reply = await send<SaveRunSettingsReply>({
      type: 'monica.runSettings.set',
      repo,
      settings: structuredClone(settings),
    })
    inFlight = false
    if (reply !== RELOADED && reply && !('failed' in reply)) {
      if (dirty) return void flush()
      return setStatus({ kind: 'saved', at: new Date(reply.savedAt) })
    }
    dirty = true
    setStatus({
      kind: 'failed',
      message:
        reply === RELOADED
          ? 'Monica が読み込み直されました。このページを読み込み直してください'
          : reply === null
            ? 'Monica の desktop が起動していません'
            : reply.failed,
    })
  }

  function changed() {
    dirty = true
    setStatus({ kind: 'saving' })
    clearTimeout(timer)
    timer = setTimeout(() => void flush(), SAVE_DELAY_MS)
  }

  function setDefault<F extends Field>(field: F, value: RunSettings['defaults'][F] | null) {
    if (!settings) return
    Object.assign(settings.defaults, { [field]: value })
    for (const refresh of refreshInherited) refresh()
    changed()
  }

  function setOverride(label: string, field: Field, value: string | null) {
    const target = settings?.overrides.find((o) => o.label === label)
    if (!target) return
    Object.assign(target, { [field]: value })
    changed()
  }

  function restructure(overrides: Override[]) {
    if (!settings) return
    settings.overrides = overrides
    renderBody()
    changed()
  }

  function move(index: number, by: -1 | 1) {
    if (!settings) return
    const next = [...settings.overrides]
    const [moved] = next.splice(index, 1)
    if (moved) next.splice(index + by, 0, moved)
    restructure(next)
  }

  function overrideRow(o: Override, index: number, defaults: RunSettings['defaults']) {
    const count = settings?.overrides.length ?? 0
    const model = select(MODELS, o.model, {
      inheritedText: inherited(defaults.model),
      onChange: (v) => setOverride(o.label, 'model', v),
    })
    const effort = select(EFFORTS, o.effort, {
      inheritedText: inherited(defaults.effort),
      onChange: (v) => setOverride(o.label, 'effort', v),
    })
    const prompt = promptInput(o.prompt, inherited(defaults.prompt), (v) =>
      setOverride(o.label, 'prompt', v),
    )
    const button = (text: string, title: string, disabled: boolean, onClick: () => void) =>
      el('button', {
        type: 'button',
        class: 'btn-octicon',
        textContent: text,
        title,
        disabled,
        onclick: trusted(onClick),
      })
    refreshInherited.push(() => {
      const current = settings?.defaults
      if (!current) return
      model.options[0]!.textContent = inherited(current.model)
      effort.options[0]!.textContent = inherited(current.effort)
      prompt.input.placeholder = inherited(current.prompt)
    })
    return el(
      'tr',
      {},
      el(
        'td',
        {},
        el('span', { class: 'color-fg-muted f6', textContent: `${index + 1}. ` }),
        pill(o.label, labelColor(o.label)),
      ),
      el('td', {}, model),
      el('td', {}, effort),
      prompt.cell,
      el(
        'td',
        { style: 'text-align:right;white-space:nowrap' },
        button('↑', '優先度を上げる', index === 0, () => move(index, -1)),
        button('↓', '優先度を下げる', index === count - 1, () => move(index, 1)),
        button('✕', '上書きを消す', false, () =>
          restructure(settings?.overrides.filter((x) => x.label !== o.label) ?? []),
        ),
      ),
    )
  }

  function renderBody() {
    if (!settings) return
    const { defaults, overrides } = settings
    refreshInherited = []
    const head = el(
      'tr',
      {},
      ...['対象', 'Model', 'Effort', '初期プロンプト', ''].map((text) =>
        el('th', { textContent: text, style: 'text-align:left;padding:4px' }),
      ),
    )
    const defaultRow = el(
      'tr',
      { style: 'background:var(--bgColor-muted, #f6f8fa)' },
      el(
        'td',
        {},
        el('b', { textContent: 'プロジェクト既定' }),
        el('div', { class: 'f6 color-fg-muted', textContent: 'どのラベルにも当たらない欄' }),
      ),
      el(
        'td',
        {},
        select(MODELS, defaults.model, { onChange: (v) => v && setDefault('model', v) }),
      ),
      el(
        'td',
        {},
        select(EFFORTS, defaults.effort, { onChange: (v) => v && setDefault('effort', v) }),
      ),
      promptInput(
        defaults.prompt,
        'ラベルの規則のプロンプトに任せる（/tackle・/triage #n など）',
        (v) => setDefault('prompt', v),
      ).cell,
      el('td'),
    )
    const table = el(
      'table',
      { style: 'width:100%;border-collapse:separate;border-spacing:0 4px' },
      el('thead', {}, head),
      el('tbody', {}, ...overrides.map((o, i) => overrideRow(o, i, defaults)), defaultRow),
    )
    for (const cell of table.querySelectorAll('td')) cell.style.padding = '2px 4px'
    const overridden = new Set(overrides.map((o) => o.label))
    const add = el(
      'select',
      { class: 'form-select select-sm' },
      el('option', { value: '', textContent: '＋ ラベルの上書きを足す…' }),
    )
    for (const { name } of labels.filter((label) => !overridden.has(label.name))) {
      add.append(el('option', { value: name, textContent: name }))
    }
    add.addEventListener(
      'change',
      trusted(() => {
        if (add.value)
          restructure([...overrides, { label: add.value, model: null, effort: null, prompt: null }])
      }),
    )
    body.replaceChildren(
      table,
      el(
        'div',
        { class: 'd-flex flex-items-center mt-2', style: 'gap:8px' },
        add,
        el('span', {
          class: 'f6 color-fg-muted',
          textContent: '上の行ほど優先。空の欄（↓）は下の行の値を使う。',
        }),
      ),
      el(
        'div',
        { class: 'f6 color-fg-muted mt-1' },
        el('code', { textContent: '{rule}' }),
        'はラベルの規則のプロンプト、',
        el('code', { textContent: '{n}' }),
        'は Issue の番号に置き換わる。',
      ),
    )
    renderHeader()
  }

  toggle.addEventListener('click', () => {
    open = !open
    renderHeader()
  })

  void (async () => {
    const reply = await send<RunSettingsReply>({ type: 'monica.runSettings.get', repo })
    if (reply === RELOADED) {
      body.textContent = 'Monica が読み込み直されました。このページを読み込み直してください'
    } else if (reply === null) {
      unreachable = true
      body.textContent = 'Monica の desktop が起動していないので、Run 設定を読めません'
    } else if ('failed' in reply) {
      body.textContent = `Run 設定を読めませんでした: ${reply.failed}`
    } else {
      ;({ settings, labels } = reply)
      renderBody()
    }
  })()
  renderHeader()

  return {
    repo,
    root,
    unreachable: () => unreachable,
    dispose() {
      clearTimeout(timer)
      if (dirty) void flush()
      root.remove()
    },
  }
}

let current: Panel | null = null

function repoRootOf(pathname: string): string | null {
  const match = REPO_ROOT.exec(pathname)
  return match ? `${match[1]}/${match[2]}` : null
}

function scan() {
  const repo = repoRootOf(location.pathname)
  // file の一覧は直上の要素に最新の commit の行と一緒に包まれ、README の section はその要素の次に来る。
  const fileBlock = repo ? document.querySelector(FILE_LIST)?.parentElement : null
  if (!repo || !fileBlock) {
    current?.dispose()
    current = null
    return
  }
  if (current?.repo === repo && current.root.isConnected) return
  current?.dispose()
  if (monicaReloaded) return
  current = createPanel(repo)
  fileBlock.after(current.root)
}

let pending: ReturnType<typeof setTimeout> | undefined
function scheduleScan() {
  clearTimeout(pending)
  pending = setTimeout(scan, 150)
}

// Backend に届かなかったら、desktop を起こして画面に戻る（focus）まで問い直さない。DOM の変化のたびに host を起こさないため。
function retryBackend() {
  if (document.visibilityState !== 'visible' || !current?.unreachable()) return
  current.dispose()
  current = null
  scheduleScan()
}

new MutationObserver(scheduleScan).observe(document.documentElement, {
  childList: true,
  subtree: true,
})
window.addEventListener('focus', retryBackend)
document.addEventListener('visibilitychange', retryBackend)
scheduleScan()
