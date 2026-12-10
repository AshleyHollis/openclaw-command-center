function boundedIdentity(value, limit) {
  return typeof value === 'string' && value.length <= limit && value.trim() === value
    && value.length > 0 && !/[\u0000-\u001f\u007f]/u.test(value);
}

export function exactTopicSourcePage({ topicId, sourceReferenceId, sourcePath, evidenceSourceVersion }) {
  if (!boundedIdentity(topicId, 500) || !boundedIdentity(sourceReferenceId, 500)
    || !boundedIdentity(sourcePath, 1000) || !boundedIdentity(evidenceSourceVersion, 500)
    || sourcePath.includes('\\') || /^[a-z]:/iu.test(sourcePath)
    || sourcePath.split('/').some(part => part === '' || part === '.' || part === '..')) return null;
  return Object.freeze({ id: 'topic', params: Object.freeze({ topicId, sourceReferenceId, sourcePath, evidenceSourceVersion }) });
}
