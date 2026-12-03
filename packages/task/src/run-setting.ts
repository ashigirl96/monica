import type { Db } from '@monica/workbench/server'
import { eq } from 'drizzle-orm'

import { isRepo } from './copy.ts'
import { queryLabels, type RepoLabel } from './github.ts'
import { DEFAULT_RUN_SETTINGS, type RunSettings, RunSettingsSchema } from './run-settings.ts'
import { issue, runSetting } from './schema.ts'
import type { SyncDeps } from './sync.ts'

const LABELS_TIMEOUT_MS = 10_000

export function runSettingsOf(reader: Pick<Db, 'select'>, repo: string): RunSettings {
  const row = reader
    .select({ settings: runSetting.settings })
    .from(runSetting)
    .where(eq(runSetting.repo, repo.toLowerCase()))
    .get()
  return row ? RunSettingsSchema.parse(row.settings) : DEFAULT_RUN_SETTINGS
}

export function saveRunSettings(db: Db, repo: string, settings: RunSettings): Date {
  const updatedAt = new Date()
  db.insert(runSetting)
    .values({ repo: repo.toLowerCase(), settings, updatedAt })
    .onConflictDoUpdate({ target: runSetting.repo, set: { settings, updatedAt } })
    .run()
  return updatedAt
}

/** GitHub が読めなければ、写しの Issue の label と上書き済みの label を色なしで返す。 */
export async function labelsOf(
  deps: SyncDeps,
  repo: string,
  settings: RunSettings,
): Promise<RepoLabel[]> {
  try {
    const signal = deps.signal(LABELS_TIMEOUT_MS)
    const token = await deps.github.token(signal)
    return await queryLabels({ url: deps.github.url, token }, repo, signal)
  } catch {
    const copied = deps.db
      .select({ labels: issue.labels })
      .from(issue)
      .where(isRepo(issue.repo, repo))
      .all()
      .flatMap((row) => row.labels)
    const names = new Set([...copied, ...settings.overrides.map((o) => o.label)])
    return [...names].toSorted().map((name) => ({ name, color: null }))
  }
}
