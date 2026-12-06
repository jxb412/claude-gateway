// What a Claude Code session stamps on its children; a gateway started from one is not its child.
const PARENT_SESSION_KEYS = new Set([
  'CLAUDECODE',
  'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_BRIDGE_SESSION_ID',
  'CLAUDE_CODE_HOST_SESSION_ID',
  'CLAUDE_CODE_SESSION_ATTENDED',
  'CLAUDE_CODE_MESSAGING_SOCKET',
  'CLAUDE_CODE_MESSAGING_TOKEN',
  'CLAUDE_CODE_EXECPATH',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_EFFORT',
  'CLAUDE_PID',
  'CLAUDE_AGENT_SDK_VERSION'
])

/**
 * The environment the agent runs in: this process's, without the gateway's and router's own
 * settings. The agent answers to whoever calls the gateway, so it must not hold the key they
 * called with. Claude's credentials stay: it needs them to run.
 */
export function agentEnvironment(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const kept: Record<string, string> = {}
  for (const [key, value] of Object.entries(env)) {
    const name = key.toUpperCase()
    if (
      value !== undefined &&
      !name.startsWith('GATEWAY_') &&
      !name.startsWith('ROUTER_') &&
      !PARENT_SESSION_KEYS.has(name)
    ) {
      kept[key] = value
    }
  }
  return kept
}
