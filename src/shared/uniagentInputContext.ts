// UniAgent prefixes some native user inputs with host-only context blocks
// (assistant initialization, current message channel). Agents may persist them
// as a separate content block or joined with arbitrary whitespace, so history
// replay and display must strip any leading run of these blocks regardless of
// the separator. Only exact UniAgent tags are removed; other `<...>` content is
// left untouched for the caller's own synthetic-context rules.
const LEADING_INPUT_CONTEXT = /^(?:\s*<uniagent_(initial|channel)_context>[\s\S]*?<\/uniagent_\1_context>)+\s*/

export function stripUniAgentInputContext(text: string): string {
  return text.replace(LEADING_INPUT_CONTEXT, '')
}
