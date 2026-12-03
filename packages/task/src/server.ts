import type { Db } from '@monica/workbench/server'
import { implement } from '@orpc/server'

import { attachTab } from './attach.ts'
import { listBenches } from './bench.ts'
import { closeTask, reopenTask } from './close.ts'
import { contract } from './contract.ts'
import { currentTask } from './current.ts'
import { listTasks } from './list.ts'
import { admitRun, runButtons } from './run-admission.ts'
import { labelsOf, runSettingsOf, saveRunSettings } from './run-setting.ts'
import { showTask } from './show.ts'
import { syncCommand } from './sync.ts'
import { internals, type TaskLedger } from './task.ts'

export { migrations } from '../migrations/index.ts'
export { nameAgentSession } from './current.ts'
export type { GitHub } from './github.ts'
export type { Ghq } from './prepare.ts'
export { createTaskLedger, systemJobs, type TaskLedger } from './task.ts'

const os = implement(contract).$context<{ db: Db; taskLedger: TaskLedger }>()

export const router = os.router({
  sync: os.sync.handler(({ context, input }) =>
    syncCommand(internals(context.taskLedger), input.ref),
  ),
  list: os.list.handler(({ context, input }) => ({
    tasks: listTasks(context.db, { closed: input.closed ?? false }),
    backgroundSyncError: internals(context.taskLedger).backgroundSyncError(),
  })),
  run: os.run.handler(({ context, input, errors }) =>
    admitRun(internals(context.taskLedger), input.ref, { via: 'cli', ...input }, errors),
  ),
  runButtons: os.runButtons.handler(({ context, input }) =>
    runButtons(internals(context.taskLedger), input.refs),
  ),
  press: os.press.handler(({ context, input }) =>
    admitRun(internals(context.taskLedger), input.ref, { via: 'button', run: input.run }),
  ),
  current: os.current.handler(({ context, input }) =>
    currentTask(context.db, input.terminalSessionId),
  ),
  attach: os.attach.handler(({ context, input }) =>
    attachTab(internals(context.taskLedger), input),
  ),
  close: os.close.handler(({ context, input, errors }) =>
    closeTask(internals(context.taskLedger), input, errors),
  ),
  reopen: os.reopen.handler(({ context, input }) =>
    reopenTask(internals(context.taskLedger), input),
  ),
  show: os.show.handler(({ context, input }) => showTask(context.db, input.ref)),
  runSettings: {
    get: os.runSettings.get.handler(async ({ context, input }) => {
      const settings = runSettingsOf(context.db, input.repo)
      return {
        settings,
        labels: await labelsOf(internals(context.taskLedger), input.repo, settings),
      }
    }),
    set: os.runSettings.set.handler(({ context, input }) => ({
      settings: input.settings,
      savedAt: saveRunSettings(context.db, input.repo, input.settings),
    })),
  },
  bench: {
    list: os.bench.list.handler(({ context }) => listBenches(context.db)),
  },
  changes: os.changes.handler(async function* ({ context, signal }) {
    for await (const change of context.taskLedger.events.subscribe('change', { signal })) {
      yield change
    }
  }),
})
