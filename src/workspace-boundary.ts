import { realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, relative, resolve } from 'node:path'
import type { HookCallback } from '@anthropic-ai/claude-agent-sdk'

// Where the file tools name the file or folder they act on.
const PATH_FIELDS = ['file_path', 'notebook_path', 'path'] as const

/** The path with its symlinks followed; a path not there yet is placed by its nearest real parent. */
function real(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    const parent = dirname(path)
    return parent === path ? path : resolve(real(parent), relative(parent, path))
  }
}

function inside(root: string, path: string): boolean {
  const offset = relative(root, real(path))
  return offset === '' || (!offset.startsWith('..') && !isAbsolute(offset))
}

function expanded(cwd: string, path: string): string {
  return resolve(cwd, path === '~' || path.startsWith('~/') ? homedir() + path.slice(1) : path)
}

/** The first place a tool call reaches outside the working directory, or null when it stays in. */
export function pathOutside(cwd: string, toolName: string, toolInput: unknown): string | null {
  if (typeof toolInput !== 'object' || toolInput === null) {
    return null
  }
  const root = real(cwd)
  const input = toolInput as Record<string, unknown>
  for (const field of PATH_FIELDS) {
    const value = input[field]
    if (typeof value === 'string' && !inside(root, expanded(cwd, value))) {
      return value
    }
  }
  // A glob can carry its own folder: an absolute one, or one that climbs out with "..".
  const glob = toolName === 'Glob' ? input.pattern : toolName === 'Grep' ? input.glob : undefined
  if (typeof glob === 'string') {
    const fixed = glob.split(/[*?[{]/, 1)[0]!
    const rooted = isAbsolute(fixed) || fixed.startsWith('~')
    if (glob.split(/[\\/]/).includes('..') || (rooted && !inside(root, expanded(cwd, fixed)))) {
      return glob
    }
  }
  return null
}

/**
 * Keeps every tool that names a file inside the working directory. A hook is asked before the
 * allow rules, so it also holds for subagents and for settings the machine's owner loaded.
 * Bash is not covered: a command line cannot be confined by reading it.
 */
export function workspaceBoundary(cwd: string): HookCallback {
  return async (input) => {
    if (input.hook_event_name !== 'PreToolUse' || input.tool_name === 'Bash') {
      return {}
    }
    const outside = pathOutside(cwd, input.tool_name, input.tool_input)
    if (outside === null) {
      return {}
    }
    console.log(`refused ${input.tool_name} outside the working directory: ${outside}`)
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason:
          'This gateway only lets tools reach files inside its working directory.'
      }
    }
  }
}
