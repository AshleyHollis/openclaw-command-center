import assert from 'node:assert/strict';
import test from 'node:test';
import { inspectTopicDiscoverability } from '../src/topics/discoverability.mjs';

const topics = [
  { topicId: 'fictional-project', lifecycle: 'active', paraCategory: 'project' },
  { topicId: 'fictional-area', lifecycle: 'active', paraCategory: 'area' }
];
const metadata = { listTopics: () => structuredClone(topics) };
const primary = topicId => ({ topicId, conversations: [{ referenceId: `${topicId}-primary`, status: 'open', isPrimary: true }] });

test('post-startup discoverability requires every active PARA Topic and one Primary Conversation', async () => {
  const result = await inspectTopicDiscoverability({ metadata,
    topics: { listDestinationVerified: async () => ({ activeGroups: { project: [topics[0]], area: [topics[1]], resource: [] }, recovery: [] }) },
    sources: { sessionsList: ({ topicId }) => primary(topicId) }
  });
  assert.deepEqual(result, { phase: 'healthy', schemaVersion: 1, activeTopics: 2, visibleTopics: 2, recoveryTopics: 0,
    recoveryBySourceKind: {}, primaryConversationsVerified: 2, primaryConversationsMissing: 0, widespreadIdentityFailure: false });
});

test('post-startup discoverability reports widespread Note identity recovery without hiding Topics', async () => {
  const recovering = topics.map(topic => ({ ...topic, recovery: [{ referenceId: `${topic.topicId}-folder`, sourceKind: 'note_folder', state: 'required' }] }));
  await assert.rejects(inspectTopicDiscoverability({ metadata,
    topics: { listDestinationVerified: async () => ({ activeGroups: { project: [], area: [], resource: [] }, recovery: recovering }) },
    sources: { sessionsList: ({ topicId }) => primary(topicId) }
  }), error => {
    assert.equal(error.code, 'topic-discoverability-unhealthy');
    assert.deepEqual(error.summary, { schemaVersion: 1, activeTopics: 2, visibleTopics: 2, recoveryTopics: 2,
      recoveryBySourceKind: { note_folder: 2 }, primaryConversationsVerified: 2, primaryConversationsMissing: 0, widespreadIdentityFailure: true });
    return true;
  });
});

test('post-startup discoverability treats an empty installation as healthy and ignores Archive recovery', async () => {
  const result = await inspectTopicDiscoverability({ metadata: { listTopics: () => [] },
    topics: { listDestinationVerified: async () => ({ activeGroups: { project: [], area: [], resource: [] }, recovery: [{ topicId: 'fictional-archive', lifecycle: 'active', paraCategory: 'archive', recovery: [{ referenceId: 'archive-folder', sourceKind: 'note_folder', state: 'required' }] }] }) },
    sources: { sessionsList: () => assert.fail('An empty installation has no Session source to inspect') }
  });
  assert.deepEqual(result, { phase: 'healthy', schemaVersion: 1, activeTopics: 0, visibleTopics: 0, recoveryTopics: 0,
    recoveryBySourceKind: {}, primaryConversationsVerified: 0, primaryConversationsMissing: 0, widespreadIdentityFailure: false });
});

for (const reason of ['missing', 'identity-changed', 'inaccessible', 'ambiguous', 'replaced-unavailable', 'unverified', 'native-archived', 'new-diagnostic', 'another-topic', 'duplicate', 'closed']) {
  test(`startup does not count an unavailable Primary as verified (${reason})`, async () => {
    const sources = { sessionsList: ({ topicId }) => {
      const value = primary(topicId);
      if (topicId === topics[1].topicId) return value;
      if (reason === 'another-topic') return primary(topics[1].topicId);
      if (reason === 'duplicate') value.conversations.push({ ...value.conversations[0], availability: 'missing' });
      else if (reason === 'closed') value.conversations[0].status = 'closed';
      else value.conversations[0].availability = reason;
      return value;
    } };
    await assert.rejects(inspectTopicDiscoverability({ metadata,
      topics: { listDestinationVerified: async () => ({ activeGroups: { project: [topics[0]], area: [topics[1]], resource: [] }, recovery: [] }) },
      sources
    }), error => {
      assert.equal(error.code, 'topic-discoverability-unhealthy');
      assert.equal(error.summary.visibleTopics, 2);
      assert.equal(error.summary.primaryConversationsVerified, 1);
      assert.equal(error.summary.primaryConversationsMissing, 1);
      return true;
    });
  });
}

test('equal counts cannot conceal a substituted active Topic identity', async () => {
  const substituted = { ...topics[1], topicId: 'fictional-substitute' };
  await assert.rejects(inspectTopicDiscoverability({ metadata,
    topics: { listDestinationVerified: async () => ({ activeGroups: { project: [topics[0]], area: [substituted], resource: [] }, recovery: [] }) },
    sources: { sessionsList: ({ topicId }) => primary(topicId) }
  }), { code: 'topic-discoverability-unhealthy' });
});

test('startup checks the final page of a single active group and rejects a repeated cursor', async () => {
  const project = Array.from({ length: 101 }, (_, index) => ({ ...topics[0], topicId: 'project-' + index }));
  const calls = [];
  let repeat = false;
  const input = { metadata: { listTopics: () => project },
    topics: { async listDestinationPageVerified({ cursor, limit }) {
      calls.push([cursor, limit]);
      return { activeGroups: { project: project.slice(cursor, cursor + limit) }, recovery: [],
        nextCursor: cursor === 0 || repeat ? '100' : null };
    } },
    sources: { sessionsList: ({ topicId }) => primary(topicId) }
  };
  assert.equal((await inspectTopicDiscoverability(input)).visibleTopics, 101);
  assert.deepEqual(calls, [[0, 100], [100, 100]]);
  repeat = true;
  await assert.rejects(inspectTopicDiscoverability(input), { code: 'topic-discoverability-unhealthy' });
});
