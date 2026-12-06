import { lstatSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import type { HookCallback } from '@anthropic-ai/claude-agent-sdk'

// Where the file tools name the file or folder they act on.
const PATH_FIELDS = ['file_path', 'notebook_path', 'path'] as const

/** Place new files below their nearest existing directory; all existing entries must resolve. */
function real(path: string): string | null {
  try {
    let existing = path
    while (!lstatSync(existing, { throwIfNoEntry: false })) {
      const parent = dirname(existing)
      if (parent === existing) return null
      existing = parent
    }
    const canonical = realpathSync(existing)
    if (existing !== path && !statSync(canonical).isDirectory()) return null
    return resolve(canonical, relative(existing, path))
  } catch {
    return null
  }
}

function inside(root: string, path: string): boolean {
  const target = real(path)
  if (target === null) return false
  const offset = relative(root, target)
  return offset !== '..' && !offset.startsWith('..' + sep) && !isAbsolute(offset)
}

function expanded(cwd: string, path: string): string {
  return resolve(cwd, path === '~' || path.startsWith('~/') ? homedir() + path.slice(1) : path)
}

/** The first place a tool call reaches outside the working directory, or null when it stays in. */
export function pathOutside(cwd: string, toolName: string, toolInput: unknown): string | null {
  if (typeof toolInput !== 'object' || toolInput === null) {
    return null
  }
  let root: string
  try {
    root = realpathSync(cwd)
    if (!statSync(root).isDirectory()) return cwd
  } catch {
    return cwd
  }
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
    // A wildcard may start partway through a name; only its preceding directories are fixed.
    const prefix = fixed === glob || /[\\/]$/.test(fixed) ? fixed : dirname(fixed)
    const searchRoot = typeof input.path === 'string' ? expanded(cwd, input.path) : cwd
    if (glob.split(/[\\/]/).includes('..') || !inside(root, expanded(searchRoot, prefix))) {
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
