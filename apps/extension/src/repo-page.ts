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
// GitHub の CSS は shadow root に届かず、ログインの有無で読む stylesheet も変わるので、パネルの CSS は自分で持ち、色だけ GitHub の CSS 変数から受け継ぐ。
const PANEL_CSS = `
:host { display: block; margin-top: 16px; }
.panel { border: 1px solid var(--borderColor-default, #d1d9e0); border-radius: 6px; color: var(--fgColor-default, #1f2328); background: var(--bgColor-default, #fff); font: 14px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", "Noto Sans", Helvetica, Arial, sans-serif; }
.header { display: flex; align-items: center; gap: 8px; padding: 8px 16px; background: var(--bgColor-muted, #f6f8fa); border-bottom: 1px solid var(--borderColor-default, #d1d9e0); border-radius: 6px 6px 0 0; }
.panel.closed .header { border-bottom: 0; border-radius: 6px; }
.title { flex: 1; margin: 0; font-size: 14px; font-weight: 600; }
.muted { color: var(--fgColor-muted, #59636e); font-size: 12px; }
.body { padding: 4px 16px 16px; }
table { width: 100%; border-collapse: collapse; table-layout: fixed; }
th { padding: 8px; text-align: left; font-size: 12px; font-weight: 600; color: var(--fgColor-muted, #59636e); }
td { padding: 6px 8px; border-top: 1px solid var(--borderColor-muted, #d1d9e0b3); vertical-align: middle; }
tr.default td { background: var(--bgColor-muted, #f6f8fa); }
.control { box-sizing: border-box; height: 28px; max-width: 100%; padding: 0 8px; font: inherit; font-size: 12px; color: var(--fgColor-default, #1f2328); background: var(--bgColor-default, #fff); border: 1px solid var(--borderColor-default, #d1d9e0); border-radius: 6px; }
.control:focus-visible { outline: 2px solid var(--focus-outlineColor, #0969da); outline-offset: -1px; }
.control::placeholder, select.inherit { color: var(--fgColor-muted, #59636e); }
.control { width: 100%; }
.footer .control { width: auto; }
.label { display: inline-block; max-width: calc(100% - 20px); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; vertical-align: middle; padding: 0 7px; font-size: 12px; font-weight: 500; line-height: 18px; border: 1px solid var(--borderColor-default, #d1d9e0); border-radius: 2em; }
.rank { margin-right: 4px; color: var(--fgColor-muted, #59636e); font-size: 12px; }
.actions { text-align: right; white-space: nowrap; }
.icon { padding: 2px 6px; border: 0; border-radius: 6px; background: transparent; color: var(--fgColor-muted, #59636e); font: inherit; cursor: pointer; }
.icon:hover:not(:disabled) { color: var(--fgColor-default, #1f2328); background: var(--bgColor-neutral-muted, #818b981f); }
.icon:disabled { opacity: 0.35; cursor: default; }
.problem { margin-top: 2px; color: var(--fgColor-danger, #d1242f); font-size: 12px; }
.problem:empty { display: none; }
.footer { display: flex; align-items: center; gap: 8px; margin-top: 12px; }
.help { margin-top: 6px; }
code { padding: 1px 4px; border-radius: 4px; background: var(--bgColor-neutral-muted, #818b981f); font: 12px ui-monospace, SFMono-Regular, Menlo, monospace; }
`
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
  const label = el('span', { class: 'label', textContent: name, title: name })
  if (color === null) return label
  // 明るいテーマでも暗いテーマでも読めるよう、ラベルの色を文字色と混ぜる。
  label.style.cssText = `background:color-mix(in srgb, #${color} 18%, transparent);border-color:color-mix(in srgb, #${color} 45%, transparent);color:color-mix(in srgb, #${color} 55%, var(--fgColor-default, #1f2328))`
  return label
}

const inherited = (value: string | null) => `↓ ${value ?? 'ラベルの規則のプロンプト'}`

function select<T extends string>(
  options: readonly T[],
  value: T | null,
  { inheritedText, onChange }: { inheritedText?: string; onChange: (value: T | null) => void },
): HTMLSelectElement {
  const node = el('select', { class: 'control' })
  if (inheritedText !== undefined)
    node.append(el('option', { value: '', textContent: inheritedText }))
  for (const option of options) node.append(el('option', { value: option, textContent: option }))
  node.value = value ?? ''
  node.classList.toggle('inherit', node.value === '')
  node.addEventListener(
    'change',
    trusted(() => {
      node.classList.toggle('inherit', node.value === '')
      onChange(node.value === '' ? null : (node.value as T))
    }),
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
    class: 'control',
    value: value ?? '',
    placeholder,
  })
  const problem = el('div', { class: 'problem' })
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
  const sheet = new CSSStyleSheet()
  sheet.replaceSync(PANEL_CSS)
  shadow.adoptedStyleSheets = [sheet]
  const box = el('div', { class: 'panel' })
  shadow.append(box)
  const toggle = el('button', { type: 'button', class: 'icon', ariaExpanded: 'true' })
  const summary = el('span', { class: 'muted', hidden: true })
  const statusText = el('span', { class: 'muted' })
  statusText.setAttribute('aria-live', 'polite')
  const header = el(
    'div',
    { class: 'header' },
    toggle,
    el('h3', { class: 'title', textContent: 'Claude Code の Run 設定' }),
    summary,
    statusText,
  )
  const body = el('div', { class: 'body', textContent: '読み込み中…' })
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
    box.classList.toggle('closed', !open)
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
        class: 'icon',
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
        el('span', { class: 'rank', textContent: `${index + 1}.` }),
        pill(o.label, labelColor(o.label)),
      ),
      el('td', {}, model),
      el('td', {}, effort),
      prompt.cell,
      el(
        'td',
        { class: 'actions' },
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
        el('th', { textContent: text }),
      ),
    )
    const defaultRow = el(
      'tr',
      { class: 'default' },
      el(
        'td',
        {},
        el('b', { textContent: 'プロジェクト既定' }),
        el('div', { class: 'muted', textContent: 'どのラベルにも当たらない欄' }),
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
      {},
      el(
        'colgroup',
        {},
        ...['24%', '120px', '120px', '', '88px'].map((width) =>
          el('col', { style: width && `width:${width}` }),
        ),
      ),
      el('thead', {}, head),
      el('tbody', {}, ...overrides.map((o, i) => overrideRow(o, i, defaults)), defaultRow),
    )
    const overridden = new Set(overrides.map((o) => o.label))
    const add = el(
      'select',
      { class: 'control' },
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
        { class: 'footer' },
        add,
        el('span', {
          class: 'muted',
          textContent: '上の行ほど優先。空の欄（↓）は下の行の値を使う。',
        }),
      ),
      el(
        'div',
        { class: 'muted help' },
        el('code', { textContent: '{rule}' }),
        ' はラベルの規則のプロンプト、',
        el('code', { textContent: '{n}' }),
        ' は Issue の番号に置き換わる。',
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
