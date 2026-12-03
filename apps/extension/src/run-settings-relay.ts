import { isUnreachable, viaNativeHost } from '@monica/chat/native-host'
import type {
  contract as taskContract,
  RunSettings,
  RunSettingsOutput,
  SaveRunSettingsOutput,
} from '@monica/task/contract'
import { createORPCClient } from '@orpc/client'
import { RPCLink } from '@orpc/client/fetch'
import type { ContractRouterClient } from '@orpc/contract'

/** content script が service worker に送る message。content script は Native Messaging を呼べないため。 */
export type RunSettingsRequest =
  | { type: 'monica.runSettings.get'; repo: string }
  | { type: 'monica.runSettings.set'; repo: string; settings: RunSettings }

/** null なら Backend に届かなかった。failed なら Backend が受け取ったうえで error を返した。 */
export type RunSettingsReply = RunSettingsOutput | { failed: string } | null

export type SaveRunSettingsReply = SaveRunSettingsOutput | { failed: string } | null

type Client = ContractRouterClient<{ task: Pick<typeof taskContract, 'runSettings'> }>

/** 自分宛てでない message には undefined を返し、他の listener に任せる。 */
export function relayRunSettings(
  host: string,
  message: unknown,
): Promise<RunSettingsReply | SaveRunSettingsReply> | undefined {
  if (!isRequest(message)) return undefined
  const client: Client = createORPCClient(new RPCLink(viaNativeHost(host)))
  const { runSettings } = client.task
  switch (message.type) {
    case 'monica.runSettings.get':
      return answered(() => runSettings.get({ repo: message.repo }))
    case 'monica.runSettings.set':
      return answered(() => runSettings.set({ repo: message.repo, settings: message.settings }))
  }
}

async function answered<T>(call: () => Promise<T>): Promise<T | { failed: string } | null> {
  try {
    return await call()
  } catch (error) {
    return isUnreachable(error)
      ? null
      : { failed: error instanceof Error ? error.message : String(error) }
  }
}

function isRequest(message: unknown): message is RunSettingsRequest {
  if (typeof message !== 'object' || message === null || !('type' in message)) return false
  if (!('repo' in message) || typeof message.repo !== 'string') return false
  if (message.type === 'monica.runSettings.get') return true
  return (
    message.type === 'monica.runSettings.set' &&
    'settings' in message &&
    typeof message.settings === 'object' &&
    message.settings !== null
  )
}
