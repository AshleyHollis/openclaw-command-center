// Throwaway prototype for #452. Can one owner commit a call claim before the
// provider boundary, preserve ambiguity after an interruption, and prevent a
// second dispatch when the same reservation is retried?
export function nextReservation(current, action, input) {
  if (action === 'reserve' && !current) {
    return { status: 'reserved', next: { state: 'reserved', ...input } };
  }
  if (!current) return { status: 'missing' };
  if (current.operatorId !== input.operatorId) return { status: 'wrong-operator' };
  if (current.parent !== input.parent || current.parentSessionId !== input.parentSessionId ||
      current.parentLifecycleRevision !== input.parentLifecycleRevision) {
    return { status: 'wrong-parent' };
  }
  if (current.intent !== input.intent) return { status: 'conflict' };
  if (action === 'status' || action === 'reserve') return { status: current.state, callId: current.callId };
  if (action === 'dispatch' && current.state === 'reserved') {
    return { status: 'claimed', next: { ...current, state: 'dispatching' } };
  }
  if (action === 'complete' && current.state === 'dispatching') {
    return { status: 'recorded', next: { ...current, state: 'recorded', providerReceipt: input.providerReceipt } };
  }
  return { status: current.state === 'dispatching' ? 'uncertain' : current.state, callId: current.callId };
}
