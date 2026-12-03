import { expect, test } from 'bun:test'

import {
  DEFAULT_RUN_SETTINGS,
  expandPrompt,
  type RunSettings,
  RunSettingsSchema,
  resolveRunSettings,
} from './run-settings.ts'

const settings = (overrides: RunSettings['overrides'], defaults = DEFAULT_RUN_SETTINGS.defaults) =>
  ({ defaults, overrides }) satisfies RunSettings

const bare = { model: null, effort: null, prompt: null }

test('an Issue none of whose labels is overridden gets the defaults', () => {
  const resolved = resolveRunSettings(
    settings([{ label: 'bug', ...bare, model: 'haiku' }], {
      model: 'sonnet',
      effort: 'high',
      prompt: 'go',
    }),
    ['enhancement'],
  )

  expect(resolved).toEqual({ model: 'sonnet', effort: 'high', prompt: 'go' })
})

test('each field takes the first override in array order whose label is on the Issue and which sets that field', () => {
  const resolved = resolveRunSettings(
    settings([
      { label: 'a', model: null, effort: 'low', prompt: null },
      { label: 'missing', model: 'fable', effort: 'max', prompt: 'never' },
      { label: 'b', model: 'haiku', effort: 'high', prompt: null },
      { label: 'c', model: 'sonnet', effort: 'xhigh', prompt: 'from c' },
    ]),
    ['c', 'b', 'a'],
  )

  expect(resolved).toEqual({ model: 'haiku', effort: 'low', prompt: 'from c' })
})

test('an empty field of a matching override falls through to a later override and then to the default', () => {
  const resolved = resolveRunSettings(
    settings([
      { label: 'a', ...bare },
      { label: 'b', ...bare, model: 'opusplan' },
    ]),
    ['a', 'b'],
  )

  expect(resolved).toEqual({ model: 'opusplan', effort: 'medium', prompt: null })
})

test('the prompt template replaces every {rule} and {n}, and leaves other braces alone', () => {
  expect(
    expandPrompt('{rule} for #{n}, then {rule} {x} {n}', { rule: '/triage #12', number: 12 }),
  ).toBe('/triage #12 for #12, then /triage #12 {x} 12')
})

test('a rule that contains {n} is not expanded again', () => {
  expect(expandPrompt('{rule}', { rule: 'keep {n}', number: 12 })).toBe('keep {n}')
})

test('the settings schema takes a valid setting', () => {
  expect(
    RunSettingsSchema.safeParse(
      settings([{ label: 'bug', model: 'haiku', effort: null, prompt: 'look at {rule}' }]),
    ).success,
  ).toBe(true)
})

test.each([
  ['a blank prompt', '   '],
  ['a prompt with a newline', 'one\ntwo'],
  ['a prompt that starts with -', '--dangerously-skip-permissions'],
])('the settings schema rejects %s as a default and as an override', (_, prompt) => {
  expect(
    RunSettingsSchema.safeParse({
      defaults: { ...DEFAULT_RUN_SETTINGS.defaults, prompt },
      overrides: [],
    }).success,
  ).toBe(false)
  expect(RunSettingsSchema.safeParse(settings([{ label: 'bug', ...bare, prompt }])).success).toBe(
    false,
  )
})

test('the settings schema rejects the same label overridden twice and an unknown model or effort', () => {
  const twice = RunSettingsSchema.safeParse(
    settings([
      { label: 'bug', ...bare },
      { label: 'bug', ...bare, model: 'haiku' },
    ]),
  )
  expect(twice.success).toBe(false)
  expect(
    RunSettingsSchema.safeParse({
      ...settings([]),
      overrides: [{ label: 'bug', ...bare, model: 'gpt' }],
    }).success,
  ).toBe(false)
  expect(
    RunSettingsSchema.safeParse({
      ...settings([]),
      overrides: [{ label: 'bug', ...bare, effort: 'ultra' }],
    }).success,
  ).toBe(false)
})
