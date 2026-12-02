import type { TeamInteraction } from './teamTypes'

/** Native approvals are handled by the user; member business questions are answered by the Leader. */
export function teamInteractionForUser(interaction: TeamInteraction, leaderId: string): boolean {
  return interaction.kind !== 'native_question' || interaction.memberId === leaderId
}

export function teamRequestId(interaction: TeamInteraction): string {
  return `team:${interaction.id}:${interaction.revision}`
}
