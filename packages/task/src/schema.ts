import { agentSession, runspace } from '@monica/workbench/schema'
import {
  type AnySQLiteColumn,
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core'

const timestamp = (name: string) => integer(name, { mode: 'timestamp_ms' })

// 同じ issue かは GitHub の node ID で決め、repo は改名に追従する。node ID で見つからなければ小文字の repo と番号で照らす。
export const issue = sqliteTable(
  'issue',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    nodeId: text('node_id').unique(),
    repo: text('repo').notNull(),
    number: integer('number').notNull(),
    title: text('title').notNull(),
    state: text('state', { enum: ['open', 'closed'] }).notNull(),
    labels: text('labels', { mode: 'json' }).$type<string[]>().notNull().default([]),
    subIssues: text('sub_issues', { mode: 'json' })
      .$type<{ open: number; total: number }>()
      .notNull()
      .default({ open: 0, total: 0 }),
    parentId: integer('parent_id').references((): AnySQLiteColumn => issue.id),
    syncedAt: timestamp('synced_at').notNull(),
  },
  (t) => [uniqueIndex('issue_repo_number').on(t.repo, t.number)],
)

export const issueBlocker = sqliteTable(
  'issue_blocker',
  {
    issueId: integer('issue_id')
      .notNull()
      .references(() => issue.id),
    blockerId: integer('blocker_id')
      .notNull()
      .references(() => issue.id),
  },
  (t) => [primaryKey({ columns: [t.issueId, t.blockerId] })],
)

export const task = sqliteTable('task', {
  issueId: integer('issue_id')
    .primaryKey()
    .references(() => issue.id),
  trackedAt: timestamp('tracked_at').notNull(),
  closedAt: timestamp('closed_at'),
})

// issue と違って node ID で照らさないのは、Task との対応を sync のたびに置き換え、repo の改名で残った旧名の行がどこからも指されないため。
export const pullRequest = sqliteTable(
  'pull_request',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    repo: text('repo').notNull(),
    number: integer('number').notNull(),
    title: text('title').notNull(),
    state: text('state', { enum: ['open', 'closed', 'merged'] }).notNull(),
    isDraft: integer('is_draft', { mode: 'boolean' }).notNull().default(false),
    headRef: text('head_ref').notNull(),
    headOid: text('head_oid').notNull(),
    syncedAt: timestamp('synced_at').notNull(),
  },
  (t) => [uniqueIndex('pull_request_repo_number').on(t.repo, t.number)],
)

export const taskPullRequest = sqliteTable(
  'task_pull_request',
  {
    taskIssueId: integer('task_issue_id')
      .notNull()
      .references(() => task.issueId),
    pullRequestId: integer('pull_request_id')
      .notNull()
      .references(() => pullRequest.id),
    source: text('source', { enum: ['branch', 'closing_reference'] }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.taskIssueId, t.pullRequestId, t.source] })],
)

// 行は履歴として消さない。終わりは Agent Session の終了から導くので持たない。
export const run = sqliteTable(
  'run',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    taskIssueId: integer('task_issue_id')
      .notNull()
      .references(() => task.issueId),
    agentSessionId: text('agent_session_id')
      .notNull()
      .unique()
      .references(() => agentSession.sessionId),
    origin: text('origin', { enum: ['started', 'attached'] }).notNull(),
    startedAt: timestamp('started_at').notNull(),
  },
  (t) => [index('run_task').on(t.taskIssueId)],
)

// close で行を消し、reopen で作り直す。cwd は作った時に決め、その後は変えない。
export const bench = sqliteTable('bench', {
  taskIssueId: integer('task_issue_id')
    .primaryKey()
    .references(() => task.issueId),
  runspaceId: text('runspace_id')
    .notNull()
    .unique()
    .references(() => runspace.id),
  cwd: text('cwd').notNull(),
  mode: text('mode', { enum: ['worktree', 'in_place'] }).notNull(),
  branch: text('branch'),
  setupState: text('setup_state', { enum: ['preparing', 'ready', 'failed'] }).notNull(),
  setupError: text('setup_error'),
  createdAt: timestamp('created_at').notNull(),
  preparedAt: timestamp('prepared_at'),
})

export const runSetting = sqliteTable('run_setting', {
  repo: text('repo').primaryKey(),
  settings: text('settings', { mode: 'json' }).notNull(),
  updatedAt: timestamp('updated_at').notNull(),
})
