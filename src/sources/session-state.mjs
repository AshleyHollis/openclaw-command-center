export const SESSION_STATUSES = Object.freeze(['open', 'closed']);

export function sessionStateFor(metadata, referenceId) {
  return metadata?.getSessionState?.(referenceId) ?? null;
}
export function assertPrimaryMayClose(state) {
  if (state?.isPrimary === true) {
    const error = new Error('Choose another Main conversation before closing this one.');
    error.code = 'primary-session';
    throw error;
  }
}

export function conversationDisplayName(metadata, state) {
  if (!state.isPrimary) return state.displayName || 'Conversation';
  const managed = metadata.getSourceConventionState?.(state.referenceId)?.find(row => row.aspect === 'display_label');
  return !state.displayName?.trim() || (managed?.state === 'managed' && managed.expectedValue === state.displayName)
    ? 'Main' : state.displayName;
}
