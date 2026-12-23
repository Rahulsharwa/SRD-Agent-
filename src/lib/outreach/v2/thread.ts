/**
 * Whether a V2 lead's earlier emails (steps 1..`sentSteps`) were all sent and
 * each kept its message id, so the next follow-up can genuinely reply on that
 * thread ("Re:" + In-Reply-To + References). When not, the scheduler holds the
 * lead for a person rather than send a fake reply (acceptance case F05). Pure.
 */
export function v2ThreadComplete(sent: readonly { stepNumber: number; messageId: string | null }[], sentSteps: number): boolean {
  for (let step = 1; step <= sentSteps; step += 1) {
    if (!sent.some((email) => email.stepNumber === step && Boolean(email.messageId))) return false;
  }
  return true;
}
