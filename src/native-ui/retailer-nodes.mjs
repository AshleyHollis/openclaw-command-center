// Match OpenClaw's paired-node Computer Use admission surface. A node's
// advertised commands establish capability. Window verification happens at run time.
export function eligibleRetailerNodes(payload) {
  const nodes = new Map();
  for (const row of Array.isArray(payload?.nodes) ? payload.nodes : []) {
    if (row?.connected !== true || typeof row.nodeId !== 'string' || row.nodeId.length === 0 ||
        row.nodeId.length > 160 || row.nodeId !== row.nodeId.trim() || !Array.isArray(row.commands) ||
        !row.commands.includes('computer.act') || !row.commands.includes('screen.snapshot')) continue;
    const nodeId = row.nodeId;
    const name = typeof row.displayName === 'string' && row.displayName.trim()
      ? row.displayName.trim().slice(0, 100) : 'Computer Use node';
    nodes.set(nodeId, { nodeId, name });
  }
  return [...nodes.values()].sort((left, right) => left.name.localeCompare(right.name) || left.nodeId.localeCompare(right.nodeId));
}
