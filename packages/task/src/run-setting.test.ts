import { afterEach, expect, mock, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { DEFAULT_RUN_SETTINGS, type RunSettings } from './run-settings.ts'
import { cleanUp, failure, setup } from './testing.ts'

afterEach(() => {
  mock.restore()
  cleanUp()
})

const ref = 'acme/app#12'

type Fixture = ReturnType<typeof setup>

const bare = { model: null, effort: null, prompt: null }

const configured = (
  defaults: Partial<RunSettings['defaults']>,
  overrides: RunSettings['overrides'] = [],
): RunSettings => ({ defaults: { ...DEFAULT_RUN_SETTINGS.defaults, ...defaults }, overrides })

function withOrigin() {
  const fixture = setup()
  fixture.ghq.origin('acme/app', {})
  return fixture
}

async function typedClaude(fixture: Fixture, count = 1) {
  await fixture.ptyd.receivedAtLeast(
    count,
    (op) => op.op === 'write' && Buffer.from(op.data, 'base64').toString().startsWith('claude '),
  )
  return fixture.ptyd
    .sessionRequests()
    .flatMap((op) => (op.op === 'write' && op.data.startsWith('claude ') ? [op.data] : []))
}

test('a repo with no settings reads the defaults, and what is saved reads back whatever the case of the repo', async () => {
  const { client } = setup()
  expect((await client.runSettings.get({ repo: 'acme/app' })).settings).toEqual(
    DEFAULT_RUN_SETTINGS,
  )

  const saved = configured({ model: 'sonnet', prompt: '{rule} please' }, [
    { label: 'bug', ...bare, effort: 'high' },
  ])
  const output = await client.runSettings.set({ repo: 'Acme/App', settings: saved })

  expect(output).toEqual({ settings: saved, savedAt: expect.any(Date) })
  expect((await client.runSettings.get({ repo: 'acme/app' })).settings).toEqual(saved)
  expect((await client.runSettings.get({ repo: 'acme/lib' })).settings).toEqual(
    DEFAULT_RUN_SETTINGS,
  )
  const replaced = configured({ effort: 'max' })
  await client.runSettings.set({ repo: 'acme/app', settings: replaced })
  expect((await client.runSettings.get({ repo: 'Acme/App' })).settings).toEqual(replaced)
})

test('settings the schema rejects are not saved', async () => {
  const { client } = setup()

  const error = await failure(
    client.runSettings.set({ repo: 'acme/app', settings: configured({ prompt: '--bare' }) }),
  )

  expect(error.code).toBe('BAD_REQUEST')
  expect((await client.runSettings.get({ repo: 'acme/app' })).settings).toEqual(
    DEFAULT_RUN_SETTINGS,
  )
})

test('get lists the labels of the repo on GitHub with their colors', async () => {
  const { client, github } = setup()
  github.repoLabel('acme/app', 'bug', 'd73a4a')
  github.repoLabel('acme/app', 'ready-for-agent', '0e8a16')

  expect((await client.runSettings.get({ repo: 'acme/app' })).labels).toEqual([
    { name: 'bug', color: 'd73a4a' },
    { name: 'ready-for-agent', color: '0e8a16' },
  ])
})

test('when GitHub cannot be read, get lists the labels of the Issue copies and of the overrides with no color', async () => {
  const { client, github, track } = setup()
  github.issue(ref, { title: 'Ship it', labels: ['ready-for-agent', 'bug'] })
  github.issue('acme/lib#1', { title: 'Elsewhere', labels: ['other-repo'] })
  await track(ref)
  await client.runSettings.set({
    repo: 'acme/app',
    settings: configured({}, [{ label: 'gone', ...bare, model: 'haiku' }]),
  })
  github.fail('acme/app')

  expect((await client.runSettings.get({ repo: 'acme/app' })).labels).toEqual([
    { name: 'bug', color: null },
    { name: 'gone', color: null },
    { name: 'ready-for-agent', color: null },
  ])
})

test('pressing a Run types the model, effort and prompt of the override that the Issue labels pick', async () => {
  const fixture = withOrigin()
  await fixture.client.runSettings.set({
    repo: 'acme/app',
    settings: configured({ model: 'sonnet', effort: 'low' }, [
      { label: 'needs-triage', model: 'haiku', effort: null, prompt: '{rule} and read #{n} twice' },
    ]),
  })
  fixture.github.issue(ref, { title: 'Ship it', labels: ['needs-triage'] })

  await fixture.client.press({ ref, run: 'new' })

  expect(await typedClaude(fixture)).toEqual([
    "claude --effort low --model haiku '/triage #12 and read #12 twice'\r",
  ])
})

test('pressing the Run of an Issue whose labels pick no prompt expands {rule} to nothing', async () => {
  const fixture = withOrigin()
  await fixture.client.runSettings.set({
    repo: 'acme/app',
    settings: configured({ effort: 'xhigh', prompt: 'ship it{rule}' }),
  })
  fixture.github.issue(ref, { title: 'Ship it', labels: ['ready-for-agent'] })

  await fixture.client.press({ ref, run: 'new' })

  expect(await typedClaude(fixture)).toEqual(["claude --effort xhigh --model opus 'ship it'\r"])
})

function inPlaceBench(fixture: Fixture) {
  mkdirSync(fixture.ghq.checkout('acme/app'), { recursive: true })
}

test('run from the CLI with a prompt sends that prompt, whatever the template, and the configured model and effort', async () => {
  const fixture = setup()
  inPlaceBench(fixture)
  await fixture.client.runSettings.set({
    repo: 'acme/app',
    settings: configured({ model: 'fable', effort: 'max', prompt: 'ignored {rule}' }),
  })
  fixture.github.issue(ref, { title: 'Ship it' })

  await fixture.client.run({ ref, prompt: 'fix the bug', inPlace: true })

  expect(await typedClaude(fixture)).toEqual(["claude --effort max --model fable 'fix the bug'\r"])
})

test('run from the CLI with no prompt sends the template with {rule} as nothing, and no prompt when nothing is left or there is no template', async () => {
  const withTemplate = setup()
  inPlaceBench(withTemplate)
  await withTemplate.client.runSettings.set({
    repo: 'acme/app',
    settings: configured({ prompt: 'work on #{n}{rule}' }),
  })
  withTemplate.github.issue(ref, { title: 'Ship it' })
  await withTemplate.client.run({ ref, inPlace: true })
  expect(await typedClaude(withTemplate)).toEqual([
    "claude --effort medium --model opus 'work on #12'\r",
  ])

  const ruleOnly = setup()
  inPlaceBench(ruleOnly)
  await ruleOnly.client.runSettings.set({
    repo: 'acme/app',
    settings: configured({ prompt: '{rule}' }),
  })
  ruleOnly.github.issue(ref, { title: 'Ship it' })
  await ruleOnly.client.run({ ref, inPlace: true })
  expect(await typedClaude(ruleOnly)).toEqual(['claude --effort medium --model opus\r'])

  const without = setup()
  inPlaceBench(without)
  await without.client.runSettings.set({
    repo: 'acme/app',
    settings: configured({ model: 'haiku' }),
  })
  without.github.issue(ref, { title: 'Ship it' })
  await without.client.run({ ref, inPlace: true })
  expect(await typedClaude(without)).toEqual(['claude --effort medium --model haiku\r'])
})

async function endedRun(fixture: Fixture) {
  inPlaceBench(fixture)
  fixture.github.issue(ref, { title: 'Ship it', labels: ['ready-for-agent'] })
  fixture.taskLedger.start()
  const started = await fixture.client.run({ ref, inPlace: true })
  const transcript = join(fixture.home, 'transcripts', 's-1.jsonl')
  mkdirSync(dirname(transcript), { recursive: true })
  writeFileSync(transcript, '{}\n')
  const fields = { cwd: fixture.ghq.checkout('acme/app'), transcript_path: transcript }
  await fixture.hook(started.terminalSessionId, 's-1', 'SessionStart', {
    source: 'startup',
    ...fields,
  })
  await fixture.hook(started.terminalSessionId, 's-1', 'SessionEnd', {
    reason: 'prompt_input_exit',
    ...fields,
  })
  await fixture.client.runSettings.set({
    repo: 'acme/app',
    settings: configured({ model: 'sonnet', effort: 'high', prompt: 'never on a resume' }),
  })
}

const RESUMED = "claude --effort high --model sonnet --resume 's-1'\r"

test('a resume from the CLI uses the configured model and effort and sends no template prompt', async () => {
  const fixture = setup()
  await endedRun(fixture)

  await fixture.client.run({ ref })

  expect((await typedClaude(fixture, 2)).at(-1)).toBe(RESUMED)
})

test('a resume from the Run Button uses the configured model and effort and sends no prompt', async () => {
  const fixture = setup()
  await endedRun(fixture)

  await fixture.client.press({ ref, run: 'resume' })

  expect((await typedClaude(fixture, 2)).at(-1)).toBe(RESUMED)
})
