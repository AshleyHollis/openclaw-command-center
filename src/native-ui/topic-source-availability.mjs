import { readTopicPages } from './topic-source-navigation.mjs';

export const topicSourceAvailable = (topic, sourceKind) =>
  !topic?.recovery?.some(item => item?.state === 'required' && item?.sourceKind === sourceKind);

// Native routes can mount before the service publishes its read owners. Keep
// the first calls concurrent. A refusal other than startup always wins.
export async function readTopicDirectory(host, { initial, readInitialTopics, includeStatus, current, status }) {
  const starting = Symbol();
  const deadline = performance.now() + 30_000;
  const { canWrite, assistantAgentId } = host.connection;
  const assertFresh = (exhausted = false) => {
    const connection = host.connection;
    if (connection.canWrite !== canWrite || connection.assistantAgentId !== assistantAgentId) {
      throw new Error('Topic access changed. Refresh Topics to continue.');
    }
    if (exhausted || performance.now() >= deadline) throw new Error('Topics are still unavailable. Use Refresh Topics to try again.');
  };
  const read = async request => {
    try { return await request(); }
    catch (error) {
      if (initial && error?.code === 'source-not-ready') return starting;
      throw error;
    }
  };
  for (let attempt = 0; current(); attempt++) {
    if (attempt) assertFresh();
    const calls = [read(() => initial && !attempt && readInitialTopics
      ? readInitialTopics(deadline) : readTopicPages(host, current, deadline))];
    if (includeStatus) calls.push(read(() => host.request('command-center.v1.sources.status', { schemaVersion: 1 })));
    const responses = await Promise.all(calls);
    if (!current()) break;
    if (!responses.includes(starting)) {
      if (attempt) assertFresh();
      return responses;
    }
    assertFresh(attempt >= 17);
    status.textContent = 'Command Center is starting. Topics will appear when ready.';
    await new Promise(resolve => setTimeout(resolve, Math.min(250 * 2 ** attempt, 2_000, deadline - performance.now())));
  }
  return [];
}
