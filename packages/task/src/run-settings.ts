import { z } from 'zod'

export const DEFAULT_PROMPT = '/tackle'

// 空の prompt は素の claude を起こす抜け道になり、shell に打鍵した制御文字は Enter や Ctrl-C として働く。
export function unsendableReason(prompt: string): string | null {
  if (prompt.trim() === '') return `is empty; leave it out to send ${DEFAULT_PROMPT}`
  if (/\p{Cc}/u.test(prompt)) {
    return 'has a control character such as a newline, which the shell would take as a key'
  }
  if (prompt.startsWith('-')) return 'starts with -, which claude would read as an option'
  return null
}

export const ModelSchema = z.enum(['opus', 'sonnet', 'haiku', 'fable', 'opusplan'])

export const EffortSchema = z.enum(['low', 'medium', 'high', 'xhigh', 'max'])

export const PromptTemplateSchema = z
  .string()
  .describe('the first prompt; {rule} is the prompt the labels pick and {n} the Issue number')
  .superRefine((prompt, ctx) => {
    const reason = unsendableReason(prompt)
    if (reason) ctx.addIssue({ code: 'custom', message: `the prompt ${reason}` })
  })

export const LabelOverrideSchema = z.object({
  label: z.string().min(1),
  model: ModelSchema.nullable(),
  effort: EffortSchema.nullable(),
  prompt: PromptTemplateSchema.nullable(),
})

export const RunSettingsSchema = z.object({
  defaults: z.object({
    model: ModelSchema,
    effort: EffortSchema,
    prompt: PromptTemplateSchema.nullable(),
  }),
  overrides: z
    .array(LabelOverrideSchema)
    .refine((overrides) => new Set(overrides.map((o) => o.label)).size === overrides.length, {
      message: 'a label can be overridden once',
    })
    .describe('in priority order; the first one whose label is on the Issue wins per field'),
})

export type Model = z.infer<typeof ModelSchema>
export type Effort = z.infer<typeof EffortSchema>
export type RunSettings = z.infer<typeof RunSettingsSchema>

export const DEFAULT_RUN_SETTINGS: RunSettings = {
  defaults: { model: 'opus', effort: 'medium', prompt: null },
  overrides: [],
}

export type ResolvedRunSettings = { model: Model; effort: Effort; prompt: string | null }

export function resolveRunSettings(settings: RunSettings, labels: string[]): ResolvedRunSettings {
  const matching = settings.overrides.filter((o) => labels.includes(o.label))
  return {
    model: matching.find((o) => o.model !== null)?.model ?? settings.defaults.model,
    effort: matching.find((o) => o.effort !== null)?.effort ?? settings.defaults.effort,
    prompt: matching.find((o) => o.prompt !== null)?.prompt ?? settings.defaults.prompt,
  }
}

export function expandPrompt(
  template: string,
  { rule, number }: { rule: string; number: number },
): string {
  return template.replaceAll(/\{(rule|n)\}/g, (_, name: string) =>
    name === 'rule' ? rule : String(number),
  )
}
