import { retailerCollectionTargets } from '../native-ui/savings-comparison.mjs';
import { createTopicKnowledgeReader } from '../native-ui/topic-knowledge.mjs';
import { SourceServiceError } from '../sources/errors.mjs';
import { eligibleRetailerNodes } from '../native-ui/retailer-nodes.mjs';
import { readWatchedSavingsComparison } from './savings-collection-evidence.mjs';

export async function verifyRetailerCollection({ action, source, collection }, { request, listNodes, assertCurrent, signal = new AbortController().signal }) {
  if (typeof request !== 'function') throw new SourceServiceError('capability-unavailable', 'The authenticated Knowledge reader is unavailable.');
  const reader = createTopicKnowledgeReader({ connection: { connected: true, canRead: true }, request }, signal);
  const changed = () => new SourceServiceError('not-applied', 'Open the exact watched Knowledge attachment to review the retailer listing again.');
  let data;
  try {
    assertCurrent();
    data = await readWatchedSavingsComparison({ source, reader, signal });
  } catch (error) {
    assertCurrent();
    if (error instanceof SourceServiceError) throw error;
    throw changed();
  }
  assertCurrent();
  const matchingListing = retailerCollectionTargets(data).find(({ target }) => Object.keys(target).every(key => target[key] === collection[key]));
  if (!matchingListing) {
    throw new SourceServiceError('not-applied', action === 'replace'
      ? 'This version changes the retailer listing or shopping scope. Remove collection settings before replacing the watch.'
      : 'The listing, pack or shopping scope does not match the watched attachment.');
  }
  if (action === 'collect-daily' && collection.nodeId !== undefined) {
    if (typeof listNodes !== 'function') throw new SourceServiceError('capability-unavailable', 'The authenticated Computer Use node list is unavailable.');
    const nodes = eligibleRetailerNodes(await listNodes());
    assertCurrent();
    const node = nodes.find(item => item.nodeId === collection.nodeId);
    if (!node) {
      throw new SourceServiceError('not-applied', 'Choose a connected node with approved Computer Use commands.');
    }
    return { productName: matchingListing.name, nodeName: node.name };
  }
}
