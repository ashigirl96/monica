import { afterEach, expect, mock, test } from 'bun:test'
import { homedir } from 'node:os'
import { join } from 'node:path'

import type { Store } from 'jotai'

import type { Tab } from '../contract.ts'
import { OUTSIDE } from './tile-assignment.ts'

// toast は画面の外にあるので、出した文言だけを記録する。
const toasts: string[] = []
const ui = await import('@monica/ui')
await mock.module('@monica/ui', () => ({
  ...ui,
  pushErrorToast: (message: string) => {
    toasts.push(message)
  },
}))

const { createStore } = await import('jotai')
const { cleanUp, onCleanup, restartPtyd, setup } = await import('../testing.ts')
const { agentDotOfTerminalSessionAtom } = await import('./backend-copy.ts')
const {
  activateRunspaceAtom,
  activateTerminalTabAtom,
  activeRunspaceAtom,
  activeTerminalTabAtom,
  showTerminalSessionAtom,
  shownRunspaceIdsAtom,
} = await import('./navigation.ts')
const {
  closeTerminalTabAtom,
  createRunspaceAtom,
  createTerminalTabAtom,
  deadTabsAtom,
  followWorkbenchChanges,
  lastTabClosedAtom,
  moveActiveRunspaceAtom,
  reloadAgentSessionsAtom,
  reloadAtom,
  sidebarAtom,
  startNewShellForTabAtom,
  toggleTabPinAtom,
  updateTabCwdAtom,
  updateTabTitleAtom,
  workbenchClientAtom,
} = await import('./store.ts')
const { terminalSessionStatusAtom } = await import('./terminal-sessions.ts')
const { jumpModeActiveAtom, keymap, leaveJumpModeOnSwitch } = await import('./keys.ts')
const { tabConnectionsAtom } = await import('./terminal-connections.ts')
const { connectAsPane, fakeTerminalPort, mountFakeTerminal } =
  await import('./fake-terminal-port.ts')

const size = { rows: 24, cols: 80 }

afterEach(() => {
  cleanUp()
  toasts.length = 0
})

function bench() {
  const backend = setup()
  const store = createStore()
  store.set(workbenchClientAtom, () => backend.client)
  onCleanup(leaveJumpModeOnSwitch(store))
  return { ...backend, store }
}

type Backend = ReturnType<typeof bench>

async function connected(store: Store, tab: Tab) {
  const shell = fakeTerminalPort(store)
  mountFakeTerminal(store, tab.id)
  connectAsPane(store, tab.id, tab.terminalSessionId)
  await shell.received(1)
  return shell
}

function isConnected(store: Store, tab: Tab) {
  return store.get(tabConnectionsAtom).tabIds().includes(tab.id)
}

function ownedRunspace({ db, workbenchLedger }: Backend) {
  return db.transaction((tx) => workbenchLedger.createRunspace(tx, { cwd: '/work/bench' }))
}

async function runAgentIn(
  { client, store }: Backend,
  terminalSessionId: string,
  { cwd = '/work', hookEventName = 'UserPromptSubmit' } = {},
) {
  await client.agentSession.recordHook({
    terminalSessionId,
    payload: { session_id: 's-1', cwd, hook_event_name: hookEventName },
  })
  await store.set(reloadAtom)
  await store.set(reloadAgentSessionsAtom)
}

// Repo を指定しない Runspace は Repo の外の Tile に並ぶ。
function pinnedAndListed(store: Store) {
  const sidebar = store.get(sidebarAtom)
  const outside = sidebar.tiles.find((tile) => tile.key === OUTSIDE)
  return {
    pinned: outside?.pinned.map((r) => r.id) ?? [],
    listed: outside?.sections.flatMap((s) => s.rows.map((r) => r.id)) ?? [],
  }
}

function press(store: Store, key: string, { ctrl = false } = {}) {
  const facts = { key, code: '', meta: false, ctrl, alt: false, shift: false }
  return keymap.press(store, { ...facts, editable: true }).done
}

function enterJumpMode(store: Store) {
  return press(store, 't', { ctrl: true })
}

// slot には Backend の runspaceEmptied の合図で渡るので、desktop と同じく合図を追わせる。
async function lastTabClosedCalls({ client, store }: Backend): Promise<string[]> {
  const calls: string[] = []
  store.set(lastTabClosedAtom, () => (runspaceId: string) => void calls.push(runspaceId))
  const following = new AbortController()
  void followWorkbenchChanges(store, client, following.signal).catch(() => {})
  onCleanup(() => following.abort())
  // 購読が張られる前の close の合図は届かない。
  await delivered()
  return calls
}

// 合図は publish から iterator を経て microtask で届くので、1 つ macrotask を回してから読む。
function delivered() {
  return Bun.sleep(0)
}

test('an empty layout gets one Runspace, even when two reloads race', async () => {
  const { client, store } = bench()

  await Promise.all([store.set(reloadAtom), store.set(reloadAtom)])

  expect((await client.layout.get()).runspaces).toHaveLength(1)
})

test("a new Runspace goes right after the active one, in its active Tab's cwd, and becomes active", async () => {
  const { client, store } = bench()
  const a = await client.runspace.create({ cwd: '/a', ...size })
  const b = await client.runspace.create({ cwd: '/b', ...size })
  await store.set(reloadAtom)
  store.set(activateRunspaceAtom, a.runspaceId)

  await store.set(createRunspaceAtom)

  const { runspaces } = await client.layout.get()
  expect(runspaces.map((r) => r.id)).toEqual([a.runspaceId, expect.any(String), b.runspaceId])
  expect(runspaces[1]?.cwd).toBe('/a')
  expect(store.get(activeRunspaceAtom)?.id).toBe(runspaces[1]!.id)
})

test('a new Tab goes right after the active one, in its cwd, and becomes active', async () => {
  const { client, store } = bench()
  const { runspaceId, tab: first } = await client.runspace.create({ cwd: '/a', ...size })
  const last = await client.tab.open({ runspaceId, cwd: '/b', ...size })
  await store.set(reloadAtom)

  await store.set(createTerminalTabAtom)

  const tabs = (await client.layout.get()).runspaces[0]!.tabs
  expect(tabs.map((t) => t.id)).toEqual([first.id, expect.any(String), last.id])
  expect(tabs[1]?.cwd).toBe('/a')
  expect(store.get(activeTerminalTabAtom)?.id).toBe(tabs[1]!.id)
})

test("C in jump mode opens a new Tab where the active Tab's claude is, not in the Tab's cwd", async () => {
  const backend = bench()
  const { client, store } = backend
  const { runspaceId, tab } = await client.runspace.create({ cwd: '/repo', ...size })
  const last = await client.tab.open({ runspaceId, cwd: '/b', ...size })
  await runAgentIn(backend, tab.terminalSessionId, { cwd: '/repo/.claude/worktrees/w' })
  store.set(activateTerminalTabAtom, tab.id)
  await enterJumpMode(store)

  await press(store, 'C')

  const tabs = (await client.layout.get()).runspaces[0]!.tabs
  expect(tabs.map((t) => t.id)).toEqual([tab.id, expect.any(String), last.id])
  expect(tabs[1]?.cwd).toBe('/repo/.claude/worktrees/w')
  expect(store.get(activeTerminalTabAtom)?.id).toBe(tabs[1]!.id)
  expect(store.get(jumpModeActiveAtom)).toBe(false)
})

test("c in jump mode opens a new Tab in the Tab's cwd even while its claude is elsewhere", async () => {
  const backend = bench()
  const { client, store } = backend
  const { tab } = await client.runspace.create({ cwd: '/repo', ...size })
  await runAgentIn(backend, tab.terminalSessionId, { cwd: '/repo/.claude/worktrees/w' })
  await enterJumpMode(store)

  await press(store, 'c')

  expect((await client.layout.get()).runspaces[0]!.tabs[1]?.cwd).toBe('/repo')
})

test("a new Runspace opens in the active Tab's cwd even while its claude is elsewhere", async () => {
  const backend = bench()
  const { client, store } = backend
  const { tab } = await client.runspace.create({ cwd: '/repo', ...size })
  await runAgentIn(backend, tab.terminalSessionId, { cwd: '/repo/.claude/worktrees/w' })

  await store.set(createRunspaceAtom)

  expect((await client.layout.get()).runspaces[1]?.cwd).toBe('/repo')
})

test("once the active Tab's claude has ended, C in jump mode opens a new Tab in the Tab's cwd", async () => {
  const backend = bench()
  const { client, store } = backend
  const { tab } = await client.runspace.create({ cwd: '/repo', ...size })
  await runAgentIn(backend, tab.terminalSessionId, { cwd: '/repo/.claude/worktrees/w' })
  await runAgentIn(backend, tab.terminalSessionId, {
    cwd: '/repo/.claude/worktrees/w',
    hookEventName: 'SessionEnd',
  })
  await enterJumpMode(store)

  await press(store, 'C')

  expect((await client.layout.get()).runspaces[0]!.tabs[1]?.cwd).toBe('/repo')
})

test('closing the active Tab ends its Terminal Session and activates the Tab that took its place', async () => {
  const { ptyd, client, store, settled } = bench()
  const { runspaceId, tab: a } = await client.runspace.create(size)
  const b = await client.tab.open({ runspaceId, ...size })
  const c = await client.tab.open({ runspaceId, ...size })
  await settled(b.terminalSessionId)
  await store.set(reloadAtom)
  store.set(activateTerminalTabAtom, b.id)
  const shell = await connected(store, b)

  await store.set(closeTerminalTabAtom)

  expect((await client.layout.get()).runspaces[0]!.tabs.map((t) => t.id)).toEqual([a.id, c.id])
  expect(store.get(activeTerminalTabAtom)?.id).toBe(c.id)
  await ptyd.received((op) => op.op === 'terminate' && op.session_id === b.terminalSessionId)
  expect(isConnected(store, b)).toBe(false)
  expect(shell.listening()).toEqual([])
  expect(shell.calls).toEqual([{ command: 'attach', sessionId: b.terminalSessionId }])
})

test('d in jump mode closes the active Tab and ends its Terminal Session', async () => {
  const { ptyd, client, store } = bench()
  const { runspaceId, tab: a } = await client.runspace.create(size)
  const b = await client.tab.open({ runspaceId, ...size })
  await store.set(reloadAtom)
  store.set(activateTerminalTabAtom, b.id)
  await enterJumpMode(store)

  await press(store, 'd')

  expect((await client.layout.get()).runspaces[0]!.tabs.map((t) => t.id)).toEqual([a.id])
  await ptyd.received((op) => op.op === 'terminate' && op.session_id === b.terminalSessionId)
  expect(store.get(jumpModeActiveAtom)).toBe(false)
})

test('d in jump mode closes a Tab with a live Agent Session at once', async () => {
  const backend = bench()
  const { ptyd, client, store } = backend
  const { runspaceId, tab: a } = await client.runspace.create(size)
  const claude = await client.tab.open({ runspaceId, ...size })
  await runAgentIn(backend, claude.terminalSessionId)
  store.set(activateTerminalTabAtom, claude.id)
  await enterJumpMode(store)

  await press(store, 'd')

  expect((await client.layout.get()).runspaces[0]!.tabs.map((t) => t.id)).toEqual([a.id])
  await ptyd.received((op) => op.op === 'terminate' && op.session_id === claude.terminalSessionId)
  expect(store.get(jumpModeActiveAtom)).toBe(false)
})

test('jump mode is left once the Tab shown changes, and stays while the layout read again leaves it in front', async () => {
  const { client, store } = bench()
  const { runspaceId, tab } = await client.runspace.create(size)
  const other = await client.tab.open({ runspaceId, ...size })
  await store.set(reloadAtom)
  await enterJumpMode(store)

  await store.set(reloadAtom)
  const afterReload = store.get(jumpModeActiveAtom)
  store.set(showTerminalSessionAtom, other.terminalSessionId)

  expect(store.get(activeTerminalTabAtom)?.id).not.toBe(tab.id)
  expect([afterReload, store.get(jumpModeActiveAtom)]).toEqual([true, false])
})

test('Ctrl+T in jump mode leaves jump mode', async () => {
  const { store } = bench()
  await store.set(reloadAtom)
  await enterJumpMode(store)

  await press(store, 't', { ctrl: true })

  expect(store.get(jumpModeActiveAtom)).toBe(false)
})

test('d in jump mode on a pinned Tab leaves jump mode and the Tab', async () => {
  const { client, store } = bench()
  const { tab } = await client.runspace.create(size)
  await client.tab.pin({ id: tab.id })
  await store.set(reloadAtom)
  await enterJumpMode(store)

  await press(store, 'd')

  expect((await client.layout.get()).runspaces[0]!.tabs.map((t) => t.id)).toEqual([tab.id])
  expect(store.get(jumpModeActiveAtom)).toBe(false)
  expect(toasts).toEqual([])
})

test('D in jump mode removes the active Runspace with its Tabs and ends their Terminal Sessions', async () => {
  const { ptyd, client, store } = bench()
  const kept = await client.runspace.create(size)
  const { runspaceId, tab: a } = await client.runspace.create(size)
  const b = await client.tab.open({ runspaceId, ...size })
  await store.set(reloadAtom)
  store.set(activateRunspaceAtom, runspaceId)
  await enterJumpMode(store)

  await press(store, 'D')

  expect((await client.layout.get()).runspaces.map((r) => r.id)).toEqual([kept.runspaceId])
  await ptyd.received((op) => op.op === 'terminate' && op.session_id === a.terminalSessionId)
  await ptyd.received((op) => op.op === 'terminate' && op.session_id === b.terminalSessionId)
  expect(store.get(jumpModeActiveAtom)).toBe(false)
})

test('D in jump mode removes a Runspace with a live Agent Session in one of its Tabs at once', async () => {
  const backend = bench()
  const { ptyd, client, store } = backend
  const kept = await client.runspace.create(size)
  const { runspaceId } = await client.runspace.create(size)
  const claude = await client.tab.open({ runspaceId, ...size })
  await runAgentIn(backend, claude.terminalSessionId)
  store.set(activateRunspaceAtom, runspaceId)
  await enterJumpMode(store)

  await press(store, 'D')

  expect((await client.layout.get()).runspaces.map((r) => r.id)).toEqual([kept.runspaceId])
  await ptyd.received((op) => op.op === 'terminate' && op.session_id === claude.terminalSessionId)
  expect(store.get(jumpModeActiveAtom)).toBe(false)
})

test('D in jump mode on a Bench closes all its Tabs, ends their Terminal Sessions, and hands the Bench to the slot once', async () => {
  const backend = bench()
  const { ptyd, client, store } = backend
  const runspaceId = ownedRunspace(backend)
  const a = await client.tab.open({ runspaceId, ...size })
  const claude = await client.tab.open({ runspaceId, ...size })
  await runAgentIn(backend, claude.terminalSessionId)
  store.set(activateRunspaceAtom, runspaceId)
  const calls = await lastTabClosedCalls(backend)
  await enterJumpMode(store)

  await press(store, 'D')
  await delivered()

  expect(calls).toEqual([runspaceId])
  expect((await client.layout.get()).runspaces).toMatchObject([
    { id: runspaceId, owned: true, tabs: [] },
  ])
  await ptyd.received((op) => op.op === 'terminate' && op.session_id === a.terminalSessionId)
  await ptyd.received((op) => op.op === 'terminate' && op.session_id === claude.terminalSessionId)
  expect(store.get(jumpModeActiveAtom)).toBe(false)
})

test('D in jump mode on a Bench with no Tabs hands the Bench to the slot', async () => {
  const backend = bench()
  const { store } = backend
  const runspaceId = ownedRunspace(backend)
  await store.set(reloadAtom)
  store.set(activateRunspaceAtom, runspaceId)
  const calls = await lastTabClosedCalls(backend)
  await enterJumpMode(store)

  await press(store, 'D')

  expect(calls).toEqual([runspaceId])
  expect(store.get(jumpModeActiveAtom)).toBe(false)
})

test('D in jump mode on a Bench stops at a Tab whose close does not reach the Backend and hands nothing to the slot', async () => {
  const backend = bench()
  const { client, store } = backend
  const runspaceId = ownedRunspace(backend)
  await client.tab.open({ runspaceId, ...size })
  const stuck = await client.tab.open({ runspaceId, ...size })
  const c = await client.tab.open({ runspaceId, ...size })
  await store.set(reloadAtom)
  store.set(activateRunspaceAtom, runspaceId)
  const calls = await lastTabClosedCalls(backend)
  const tabStuckOnClose = new Proxy(client.tab, {
    get: (target, key) =>
      key === 'close'
        ? (input: { id: string }) =>
            input.id === stuck.id ? Promise.reject(new Error('fetch failed')) : target.close(input)
        : Reflect.get(target, key),
  })
  store.set(
    workbenchClientAtom,
    () =>
      new Proxy(client, {
        get: (target, key) => (key === 'tab' ? tabStuckOnClose : Reflect.get(target, key)),
      }),
  )
  await enterJumpMode(store)

  await press(store, 'D')
  await delivered()

  expect(calls).toEqual([])
  expect((await client.layout.get()).runspaces[0]!.tabs.map((t) => t.id)).toEqual([stuck.id, c.id])
  expect(toasts).toEqual(['fetch failed'])
})

test.each([
  [
    'a Bench with a pinned Tab',
    async (backend: Backend) => {
      const runspaceId = ownedRunspace(backend)
      const tab = await backend.client.tab.open({ runspaceId, ...size })
      await backend.client.tab.pin({ id: tab.id })
      await backend.client.tab.open({ runspaceId, ...size })
      return runspaceId
    },
  ],
  [
    'a Runspace with a pinned Tab',
    async ({ client }: Backend) => {
      const { runspaceId, tab } = await client.runspace.create(size)
      await client.tab.pin({ id: tab.id })
      await client.tab.open({ runspaceId, ...size })
      return runspaceId
    },
  ],
])('D in jump mode on %s leaves jump mode and the Runspace', async (_, create) => {
  const backend = bench()
  const { client, store } = backend
  const runspaceId = await create(backend)
  await store.set(reloadAtom)
  store.set(activateRunspaceAtom, runspaceId)
  const before = await client.layout.get()
  await enterJumpMode(store)

  await press(store, 'D')

  expect(await client.layout.get()).toEqual(before)
  expect(store.get(jumpModeActiveAtom)).toBe(false)
  expect(toasts).toEqual([])
})

test('closing the last Tab of the last Runspace leaves a fresh Runspace', async () => {
  const { client, store } = bench()
  await store.set(reloadAtom)
  const before = (await client.layout.get()).runspaces[0]!

  await store.set(closeTerminalTabAtom)

  const { runspaces } = await client.layout.get()
  expect(runspaces.map((r) => r.id)).toEqual([expect.not.stringMatching(before.id)])
})

test.each([
  ['closed', ({ store }: Backend, tab: Tab) => store.set(closeTerminalTabAtom, tab.id)],
  [
    'exited',
    async ({ ptyd }: Backend, tab: Tab) => {
      ptyd.exit(tab.terminalSessionId, 0)
      await ptyd.received((op) => op.op === 'reap' && op.session_id === tab.terminalSessionId)
    },
  ],
])(
  'the last Tab of an owned Runspace, %s, hands the Runspace to the slot and leaves it with no Tabs',
  async (_, close) => {
    const backend = bench()
    const { client, store, settled } = backend
    const runspaceId = ownedRunspace(backend)
    const tab = await client.tab.open({ runspaceId, ...size })
    await settled(tab.terminalSessionId)
    await store.set(reloadAtom)
    const calls = await lastTabClosedCalls(backend)

    // fake の ptyd は Terminate を受けても Exit を送らないので、Exit を待てば打ち切るまで返らない。
    const closed = await Promise.race([
      close(backend, tab).then(() => true),
      Bun.sleep(1000).then(() => false),
    ])
    await delivered()

    expect(closed).toBe(true)
    expect(calls).toEqual([runspaceId])
    expect((await client.layout.get()).runspaces).toMatchObject([
      { id: runspaceId, owned: true, tabs: [] },
    ])
  },
)

test('a Tab closed while others stay, the last Tab moved out, and the last Tab of a Runspace no one owns hand nothing to the slot', async () => {
  const backend = bench()
  const { client, store } = backend
  const owned = ownedRunspace(backend)
  const a = await client.tab.open({ runspaceId: owned, ...size })
  const b = await client.tab.open({ runspaceId: owned, ...size })
  const other = await client.runspace.create(size)
  const lone = await client.runspace.create(size)
  await store.set(reloadAtom)
  const calls = await lastTabClosedCalls(backend)

  await store.set(closeTerminalTabAtom, a.id)
  await client.tab.move({ id: b.id, runspaceId: other.runspaceId, index: 1 })
  await store.set(reloadAtom)
  await store.set(closeTerminalTabAtom, lone.tab.id)
  await delivered()

  expect(calls).toEqual([])
  expect((await client.layout.get()).runspaces).toMatchObject([
    { id: owned, tabs: [] },
    { id: other.runspaceId, tabs: [{ id: other.tab.id }, { id: b.id }] },
  ])
})

test('the last Tab moved out of an owned Runspace while a Tab closed there reloads hands nothing to the slot', async () => {
  const backend = bench()
  const { db, workbenchLedger, client, store } = backend
  const owned = ownedRunspace(backend)
  const closed = await client.tab.open({ runspaceId: owned, ...size })
  const moved = await client.tab.open({ runspaceId: owned, ...size })
  const other = await client.runspace.create(size)
  await store.set(reloadAtom)
  const calls = await lastTabClosedCalls(backend)
  // tab.close が返ってから読み直すまでの間に、CLI の Attach が残りの Tab を外へ移す。
  const tabMovingAfterClose = new Proxy(client.tab, {
    get: (target, key) =>
      key === 'close'
        ? async (input: { id: string }) => {
            const output = await target.close(input)
            db.transaction((tx) => workbenchLedger.moveTab(tx, moved.id, other.runspaceId))
            return output
          }
        : Reflect.get(target, key),
  })
  store.set(
    workbenchClientAtom,
    () =>
      new Proxy(client, {
        get: (target, key) => (key === 'tab' ? tabMovingAfterClose : Reflect.get(target, key)),
      }),
  )

  await store.set(closeTerminalTabAtom, closed.id)
  await delivered()

  expect(calls).toEqual([])
  expect((await client.layout.get()).runspaces).toMatchObject([{ id: owned, tabs: [] }, {}])
})

test('a new Tab in an owned Runspace with no Tabs starts in its cwd and becomes active', async () => {
  const backend = bench()
  const { client, store } = backend
  const runspaceId = ownedRunspace(backend)
  await store.set(reloadAtom)
  store.set(activateRunspaceAtom, runspaceId)
  expect(store.get(activeTerminalTabAtom)).toBeNull()

  await store.set(createTerminalTabAtom)

  const { tabs } = (await client.layout.get()).runspaces.find((r) => r.id === runspaceId)!
  expect(tabs).toMatchObject([{ cwd: '/work/bench' }])
  expect(store.get(activeTerminalTabAtom)?.id).toBe(tabs[0]!.id)
})

test('the view follows the front Tab when the Backend moves it to another Runspace on its own, as an Attach does', async () => {
  const { db, workbenchLedger, client, store } = bench()
  const from = await client.runspace.create(size)
  // 移った後に先頭に残る Runspace。ついていかなければ画面はここに落ちる。
  await client.runspace.create(size)
  const owned = db.transaction((tx) => workbenchLedger.createRunspace(tx, { cwd: '/work/bench' }))
  await store.set(reloadAtom)
  store.set(activateTerminalTabAtom, from.tab.id)

  db.transaction((tx) => workbenchLedger.moveTab(tx, from.tab.id, owned))
  await store.set(reloadAtom)

  expect(store.get(activeRunspaceAtom)?.id).toBe(owned)
  expect(store.get(activeTerminalTabAtom)?.id).toBe(from.tab.id)
})

test('pinning the front Tab of a Runspace with siblings splits it into its own Runspace atop the sidebar, and pinning it again unpins it', async () => {
  const { client, store } = bench()
  const shells = await client.runspace.create(size)
  const pinned = await client.tab.open({ runspaceId: shells.runspaceId, ...size })
  await store.set(reloadAtom)
  store.set(activateTerminalTabAtom, pinned.id)

  await store.set(toggleTabPinAtom)

  const split = (await client.layout.get()).runspaces.find((r) =>
    r.tabs.some((t) => t.id === pinned.id),
  )!
  expect(split.id).not.toBe(shells.runspaceId)
  expect(pinnedAndListed(store)).toEqual({ pinned: [split.id], listed: [shells.runspaceId] })

  await store.set(toggleTabPinAtom, pinned.id)

  expect(pinnedAndListed(store)).toEqual({ pinned: [], listed: [shells.runspaceId, split.id] })
})

test('a Runspace moves by key only within its sidebar group', async () => {
  const { client, store } = bench()
  const [a, p, b] = [
    await client.runspace.create(size),
    await client.runspace.create(size),
    await client.runspace.create(size),
  ].map((r) => r.runspaceId)
  await client.tab.pin({ id: (await client.layout.get()).runspaces[1]!.tabs[0]!.id })
  await store.set(reloadAtom)
  const sidebar = () => store.get(shownRunspaceIdsAtom)

  store.set(activateRunspaceAtom, b!)
  await store.set(moveActiveRunspaceAtom, 'up')
  expect(sidebar()).toEqual([p!, b!, a!])

  await store.set(moveActiveRunspaceAtom, 'up')
  expect(sidebar()).toEqual([p!, b!, a!])
})

test('an Exit releases the connection of its Tab without an overlay, and reads as ended before the Backend records it', async () => {
  const { client, store, settled } = bench()
  const { tab } = await client.runspace.create(size)
  await settled(tab.terminalSessionId)
  await store.set(reloadAtom)
  const shell = await connected(store, tab)

  shell.exit(tab.terminalSessionId, 0)

  expect(isConnected(store, tab)).toBe(false)
  expect(shell.listening()).toEqual([])
  expect(store.get(deadTabsAtom)).toEqual({})
  await store.set(reloadAtom)
  expect(store.get(terminalSessionStatusAtom)[tab.terminalSessionId]?.status).toBe('exited')
})

test('an Exit that arrives after the Tab was bound to a new shell leaves the new shell alone', async () => {
  const { ptyd, client, store, settled } = bench()
  const { tab } = await client.runspace.create(size)
  await client.tab.pin({ id: tab.id })
  await settled(tab.terminalSessionId)
  await store.set(reloadAtom)
  const shell = await connected(store, tab)
  ptyd.exit(tab.terminalSessionId, 0)
  await ptyd.received((op) => op.op === 'reap' && op.session_id === tab.terminalSessionId)
  const respawned = await client.tab.respawn({ id: tab.id, ...size })
  await settled(respawned.terminalSessionId)
  await store.set(reloadAtom)

  shell.exit(tab.terminalSessionId, 0)

  expect(store.get(deadTabsAtom)).toEqual({})
  expect(store.get(terminalSessionStatusAtom)[respawned.terminalSessionId]?.status).toBe('running')
})

test('a Close Tab that does not reach the Backend leaves the Tab connected to its shell', async () => {
  const { client, store, settled } = bench()
  const { tab } = await client.runspace.create(size)
  await settled(tab.terminalSessionId)
  await store.set(reloadAtom)
  const shell = await connected(store, tab)
  store.set(workbenchClientAtom, null)

  await store.set(closeTerminalTabAtom, tab.id)

  expect(isConnected(store, tab)).toBe(true)
  expect(shell.listening()).toContain(`exit:${tab.terminalSessionId}`)
  expect(toasts).toEqual(['Backend is unavailable'])
})

test('New shell binds a Tab whose shell ptyd lost to a new running Terminal Session', async () => {
  const { home, ptyd, workbenchLedger, client, store, settled } = bench()
  const { tab } = await client.runspace.create(size)
  await settled(tab.terminalSessionId)
  const { promise: reconciled, resolve } = Promise.withResolvers<void>()
  onCleanup(
    workbenchLedger.events.subscribe('change', (change) => {
      if (change.type === 'reconciled') resolve()
    }),
  )
  await restartPtyd(home, ptyd)
  await reconciled
  await store.set(reloadAtom)

  expect(store.get(deadTabsAtom)[tab.id]).toEqual({ status: 'lost', exitCode: null })

  await store.set(startNewShellForTabAtom, tab.id)

  const now = (await client.layout.get()).runspaces[0]!.tabs[0]!
  expect(now.id).toBe(tab.id)
  expect(now.terminalSessionId).not.toBe(tab.terminalSessionId)
  expect(store.get(deadTabsAtom)).toEqual({})
  await settled(now.terminalSessionId)
  await store.set(reloadAtom)
  expect(store.get(terminalSessionStatusAtom)[now.terminalSessionId]?.status).toBe('running')
})

test("the shell's cwd reaches the Backend only when it differs from the last one", async () => {
  const { workbenchLedger, client, store } = bench()
  const { tab } = await client.runspace.create({ cwd: '/a', ...size })
  await store.set(reloadAtom)
  let layoutChanges = 0
  const controller = new AbortController()
  void (async () => {
    for await (const change of workbenchLedger.events.subscribe('change', controller)) {
      if (change.type === 'layout') layoutChanges++
    }
  })().catch(() => {})

  for (const cwd of ['/a', '/b', '/b', '/c', '/c']) await store.set(updateTabCwdAtom, tab.id, cwd)

  expect((await client.layout.get()).runspaces[0]!.tabs[0]!.cwd).toBe('/c')
  expect(layoutChanges).toBe(2)
  controller.abort()
})

test('a path in the title moves the cwd until the shell reports its cwd itself', async () => {
  const { client, store } = bench()
  const { tab } = await client.runspace.create({ cwd: '/a', ...size })
  await store.set(reloadAtom)
  const cwd = async () => (await client.layout.get()).runspaces[0]!.tabs[0]!.cwd

  await store.set(updateTabTitleAtom, tab.id, '~/repo')
  expect(await cwd()).toBe(join(homedir(), 'repo'))

  await store.set(updateTabCwdAtom, tab.id, '/b')
  await store.set(updateTabTitleAtom, tab.id, '~/c')
  expect(await cwd()).toBe('/b')
})

test('a title that is not a path stays in the webview and signals no layout change', async () => {
  const { workbenchLedger, client, store } = bench()
  const { tab } = await client.runspace.create({ cwd: '/a', ...size })
  await store.set(reloadAtom)
  const before = (await client.layout.get()).runspaces[0]!.tabs[0]
  let layoutChanges = 0
  onCleanup(
    workbenchLedger.events.subscribe('change', (change) => {
      if (change.type === 'layout') layoutChanges++
    }),
  )

  for (const title of ['vim README.md', 'git status', 'zsh']) {
    await store.set(updateTabTitleAtom, tab.id, title)
  }

  expect(layoutChanges).toBe(0)
  expect((await client.layout.get()).runspaces[0]!.tabs[0]).toEqual(before)
})

test("a Tab's dot follows its Agent Session each time the Agent Sessions are read again", async () => {
  const { client, store } = bench()
  const { tab } = await client.runspace.create(size)
  const dots: unknown[] = []
  onCleanup(
    store.sub(agentDotOfTerminalSessionAtom, () =>
      dots.push(store.get(agentDotOfTerminalSessionAtom)(tab.terminalSessionId)),
    ),
  )
  const record = async (hookEventName: string) => {
    await client.agentSession.recordHook({
      terminalSessionId: tab.terminalSessionId,
      payload: { session_id: 's-1', cwd: '/work', hook_event_name: hookEventName },
    })
    await store.set(reloadAgentSessionsAtom)
  }

  await record('UserPromptSubmit')
  await record('Stop')

  expect(dots).toEqual(['running', 'idle'])
})

test('a title in a ~ form the Backend cannot make absolute does not move the cwd', async () => {
  const { client, store } = bench()
  const { tab } = await client.runspace.create({ cwd: '/a', ...size })
  await store.set(reloadAtom)

  await store.set(updateTabTitleAtom, tab.id, '~work/repo')
  await store.set(updateTabTitleAtom, tab.id, '~other')

  expect((await client.layout.get()).runspaces[0]!.tabs[0]!.cwd).toBe('/a')
})
