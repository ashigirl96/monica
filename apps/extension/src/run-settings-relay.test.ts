import { afterEach, expect, test } from 'bun:test'

import { contract, DEFAULT_RUN_SETTINGS, type RunSettings } from '@monica/task/contract'
import { implement, ORPCError } from '@orpc/server'
import { RPCHandler } from '@orpc/server/fetch'

import { relayRunSettings } from './run-settings-relay.ts'

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).toReversed()) cleanup()
})

const HOST = 'com.ashigirl96.monica_dev'
const TOKEN = 'extension-token'
const SAVED_AT = new Date('2026-01-02T03:04:05.000Z')

const SETTINGS: RunSettings = {
  defaults: { model: 'sonnet', effort: 'high', prompt: '{rule} #{n}' },
  overrides: [{ label: 'bug', model: 'haiku', effort: null, prompt: null }],
}

function fakeBackend() {
  const calls: { path: string; input: unknown }[] = []
  const os = implement({ runSettings: contract.runSettings })
  const handler = new RPCHandler({
    task: os.router({
      runSettings: {
        get: os.runSettings.get.handler(({ input }) => {
          calls.push({ path: 'get', input })
          if (input.repo === 'acme/broken') throw new Error('the Task store is locked')
          return { settings: DEFAULT_RUN_SETTINGS, labels: [{ name: 'bug', color: 'd73a4a' }] }
        }),
        set: os.runSettings.set.handler(({ input }) => {
          calls.push({ path: 'set', input })
          if (input.repo === 'acme/rejected')
            throw new ORPCError('PRECONDITION_FAILED', { message: 'not saved' })
          return { settings: input.settings, savedAt: SAVED_AT }
        }),
      },
    }),
  })
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      if (request.headers.get('authorization') !== `Bearer ${TOKEN}`)
        return new Response('Unauthorized', { status: 401 })
      const { response } = await handler.handle(request, { prefix: '/rpc', context: {} })
      return response ?? new Response('Not Found', { status: 404 })
    },
  })
  cleanups.push(() => void server.stop(true))
  return { port: server.port!, calls }
}

function nativeHost(reply: unknown) {
  Object.assign(globalThis, {
    chrome: {
      runtime: {
        async sendNativeMessage() {
          if (reply === undefined) throw new Error('Specified native messaging host not found.')
          return reply
        },
      },
    },
  })
  cleanups.push(() => Reflect.deleteProperty(globalThis, 'chrome'))
}

test('the relay tells the settings and the labels the Backend gives for the repo', async () => {
  const backend = fakeBackend()
  nativeHost({ port: backend.port, token: TOKEN })

  const reply = await relayRunSettings(HOST, { type: 'monica.runSettings.get', repo: 'acme/app' })

  expect(reply).toEqual({
    settings: DEFAULT_RUN_SETTINGS,
    labels: [{ name: 'bug', color: 'd73a4a' }],
  })
  expect(backend.calls).toEqual([{ path: 'get', input: { repo: 'acme/app' } }])
})

test('the relay sends the whole settings with set and gives back what the Backend saved', async () => {
  const backend = fakeBackend()
  nativeHost({ port: backend.port, token: TOKEN })

  const reply = await relayRunSettings(HOST, {
    type: 'monica.runSettings.set',
    repo: 'acme/app',
    settings: SETTINGS,
  })

  expect(reply).toEqual({ settings: SETTINGS, savedAt: SAVED_AT })
  expect(backend.calls).toEqual([{ path: 'set', input: { repo: 'acme/app', settings: SETTINGS } }])
})

test('the relay tells the Backend failed, not that it is out of reach, when the Backend returns an error', async () => {
  const backend = fakeBackend()
  nativeHost({ port: backend.port, token: TOKEN })

  expect(
    await relayRunSettings(HOST, { type: 'monica.runSettings.get', repo: 'acme/broken' }),
  ).toEqual({ failed: expect.any(String) })
  expect(
    await relayRunSettings(HOST, {
      type: 'monica.runSettings.set',
      repo: 'acme/rejected',
      settings: SETTINGS,
    }),
  ).toEqual({ failed: 'not saved' })
})

test.each([
  ['there is no native host', () => undefined],
  ['the Backend is not running', () => ({ error: 'not-running' })],
  ['the Backend no longer takes the token', (port: number) => ({ port, token: 'stale' })],
  ['nothing listens on the port', () => ({ port: 1, token: TOKEN })],
])('the relay tells the Backend is out of reach when %s', async (_, reply) => {
  const backend = fakeBackend()
  nativeHost(reply(backend.port))

  expect(
    await relayRunSettings(HOST, { type: 'monica.runSettings.get', repo: 'acme/app' }),
  ).toBeNull()
  expect(
    await relayRunSettings(HOST, {
      type: 'monica.runSettings.set',
      repo: 'acme/app',
      settings: SETTINGS,
    }),
  ).toBeNull()
  expect(backend.calls).toEqual([])
})

test('the relay leaves a message that is not for it to other listeners', async () => {
  expect(relayRunSettings(HOST, { type: 'monica.runButtons', refs: [] })).toBeUndefined()
  expect(relayRunSettings(HOST, { type: 'monica.runSettings.get' })).toBeUndefined()
  expect(
    relayRunSettings(HOST, { type: 'monica.runSettings.set', repo: 'acme/app' }),
  ).toBeUndefined()
  expect(relayRunSettings(HOST, 'acme/app')).toBeUndefined()
})
