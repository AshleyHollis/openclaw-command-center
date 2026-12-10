import { isDeepStrictEqual } from 'node:util';
import { digest } from '../attention/contracts.mjs';
import { assertEntityReviewPlan, entityReviewPlanDigest, entityReviewTopologyMatches, normalizeEntityReviewSelection } from './entity-review-contract.mjs';
import { planEntitySeparation } from './entity-separation-plan.mjs';
import { entityReviewSlotKey, entityReviewSlots as slots } from './entity-review-slots.mjs';
import { sourceError } from './errors.mjs';

const limit = 101;
const conflict = () => sourceError('conflict', 'The Entity review inventory changed.');
const unavailable = () => sourceError('capability-unavailable', 'The complete Entity review inventory is unavailable.');
const key = ({ target }) => entityReviewSlotKey(target);
const order = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const memberSummary = (link, record) => ({ entityId: link.entityId, kind: link.kind,
  label: ([record.title, record.name].find(value => typeof value === 'string' && value.trim()) ?? link.kind).trim().slice(0, 200) });

function effectSummary(kind, item, target) {
  const type = kind === 'email' ? item.quoteId ? 'Outlook quote' : item.companyEmail ? 'Email company' : 'Email'
    : kind === 'sms' ? 'SMS' : kind === 'messenger' ? 'Messenger'
      : kind === 'document' ? 'Filed ' + item.kind : kind === 'contact' ? 'Confirmed contact'
        : kind === 'catalog' ? (item.claim ? item.claim.field + ' ' + item.claim.kind : 'Retained Knowledge evidence') : 'Affiliation';
  const name = kind === 'document' ? item.path.split('/').at(-1) : kind === 'catalog' || kind === 'email' && item.quoteId ? item.label : undefined;
  return { target, type, ...(typeof name === 'string' ? { name: name.slice(0, 200) } : {}),
    ...(item.date ? { date: item.date } : {}) };
}

export function createEntityReviewPlanOwner({ metadata, verifyKnowledgeLink, prepareCatalogReview, sources }) {
  const inventoryReaders = {
    email: entityId => metadata.listEntityEmailHistory(entityId, { limit, includeCompany: true })
      .map(({ companyEmail, noteRevision, ...item }) => companyEmail ? { ...item, companyEmail: true, noteRevision } : item),
    messenger: entityId => metadata.listEntityMessengerHistory(entityId, { limit }),
    sms: entityId => metadata.listEntitySmsAssociations(entityId, limit),
    document: entityId => metadata.listEntityFiledDocuments(entityId, { limit }),
    contact: entityId => metadata.listEntityContactEvidence(entityId, limit),
    affiliation: entityId => metadata.listEntityAffiliations(entityId, limit)
  };
  const supportedSlots = {
    'source-role': { sender: ['email', 'messenger', 'sms'], recipient: ['sms'], 'document-issuer': ['email', 'document'], 'business-company': ['email'] },
    'contact-assignment': { sender: ['contact'], recipient: ['contact'] },
    affiliation: { person: ['affiliation'], company: ['affiliation'] }
  };
  function observationProtections(links) {
    const ids = new Set(links.flatMap(link => metadata.listEntityReviewCorrectionIds(link, limit)));
    if (ids.size >= limit) throw unavailable();
    const protections = [];
    for (const id of ids) {
      const correction = metadata.getOpenLoopObservation(id);
      const { targetObservationId, targetEntity } = correction?.facts ?? {};
      const original = typeof targetObservationId === 'string' && metadata.getOpenLoopObservation(targetObservationId);
      if (!original || !original.entityRefs.some(ref => ref.kind === targetEntity?.kind && ref.id === targetEntity.id)) {
        throw unavailable();
      }
      // A decision correction belongs to its original observation. Include its
      // proof in the review digest without making it an allocatable assertion.
      protections.push({ original, witnessId: digest([original.digest, correction.digest]) });
    }
    return protections.sort((a, b) => order(a.witnessId, b.witnessId));
  }

  function inventory(selection) {
    const result = [];
    for (const member of [selection.survivor, selection.absorbed]) {
      const { entityId, entityRevision } = member;
      const link = metadata.getEntityKnowledgeLink(entityId);
      if (!link || link.entityRevision !== entityRevision) throw conflict();
      const topology = metadata.getEntityTopology(entityId);
      if (!entityReviewTopologyMatches(selection, member, topology)) throw conflict();
      result.push({ link, rows: Object.fromEntries(Object.entries(inventoryReaders).map(([kind, read]) => [kind, read(entityId)])) });
    }
    if (result[0].link.kind !== result[1].link.kind) throw sourceError('invalid-request', 'Choose two Entities of the same kind.');
    if (result.flatMap(member => Object.values(member.rows).flat()).length >= limit) throw unavailable();
    return result;
  }

  function allocationLinks(record) {
    const links = [];
    for (const member of [record.selection.survivor, record.selection.absorbed]) {
      const { entityId } = member;
      const link = metadata.getEntityKnowledgeLink(entityId);
      const topology = metadata.getEntityTopology(entityId);
      if (link?.entityRevision !== member.entityRevision || topology?.active || topology?.mergeId !== record.mergeId
        || topology.mergeRevision !== record.mergeRevision || topology.topologyRevision !== member.topologyRevision + 1) throw conflict();
      links.push(link);
    }
    return links;
  }

  function allocationSource(target, kinds, links) {
    const candidates = [];
    for (const { entityId } of links) {
      for (const kind of kinds) {
        const rows = inventoryReaders[kind](entityId);
        if (rows.length >= limit) throw unavailable();
        for (const item of rows) {
          const slot = kind === 'affiliation' ? slots.affiliation(item, entityId)
            : kind === 'sms' ? slots.sms(item, target.role === 'recipient' ? 'sent' : 'received') : slots[kind](item);
          if (isDeepStrictEqual(slot, target)) candidates.push({ kind, item, entityId });
        }
      }
    }
    if (candidates.length !== 1) throw conflict();
    return { ...candidates[0], links };
  }

  async function prepareAllocation(record, runtime, destination) {
    runtime.assertCurrent();
    const links = allocationLinks(record);
    const protections = observationProtections(links);
    if (protections.some(({ witnessId }) => !record.protectedDecisionIds.includes(witnessId))) throw conflict();
    const proof = await prepareObservationProtections(protections, runtime);
    let allocation;
    try {
      allocation = await prepareAllocationTarget(record, links, runtime, destination);
      const assertCurrent = () => {
        allocation.assertCurrent();
        if (!isDeepStrictEqual(observationProtections(links), protections)) throw conflict();
        proof.assertCurrent();
      };
      assertCurrent();
      return { ...allocation, assertCurrent, close: () => { allocation.close(); proof.close(); } };
    } catch (error) { allocation?.close(); proof.close(); throw error; }
  }

  async function prepareAllocationTarget(record, links, runtime, destination) {
    const { target } = record.effect;
    const catalogTarget = target.kind === 'claim' || target.kind === 'source-role' && target.role === 'referenced-subject';
    if (catalogTarget) return prepareCatalogAllocation(record, links, runtime, destination);
    const kinds = supportedSlots[target.kind]?.[target.role];
    if (!kinds) throw unavailable();
    const source = allocationSource(target, kinds, links);
    const { kind, item, entityId } = source;
    const members = [];
    for (const link of links) {
      const knowledge = await verifyKnowledgeLink(link, runtime);
      if (!knowledge) throw unavailable();
      members.push(memberSummary(link, knowledge));
    }
    let proof;
    let affiliate;
    let witness = item;
    try {
      if (kind === 'email') {
        proof = await sources.email(item, entityId, runtime);
        witness = proof.witness;
      } else if (kind === 'messenger') {
        proof = await sources.messenger(item.historyId, [item], runtime);
      } else if (kind === 'sms') {
        proof = await sources.sms([item], runtime);
        if (!isDeepStrictEqual(slots.sms(item, proof.messages.get(item.messageId).direction), record.effect.target)
          || destination && proof.protections.forMessage(item.messageId).some(item => item.entityId === destination)) throw conflict();
      } else if (kind === 'affiliation') {
        affiliate = metadata.getEntityKnowledgeLink(item.personId === entityId ? item.companyId : item.personId);
        if (!await verifyKnowledgeLink(affiliate, runtime)) throw unavailable();
      } else {
        proof = await sources[kind](item, runtime);
      }
      if (!record.effect.witnessIds.includes(digest(witness))) throw conflict();
      await runtime.assertKnowledgeCurrent();
      const assertCurrent = () => {
        runtime.assertCurrent();
        if (!isDeepStrictEqual(allocationSource(target, kinds, allocationLinks(record)), source)
          || affiliate && !isDeepStrictEqual(metadata.getEntityKnowledgeLink(affiliate.entityId), affiliate)) throw conflict();
        proof?.assertCurrent();
      };
      assertCurrent();
      const commitments = proof?.readCommitments?.() ?? [];
      return { assertCurrent, source, context: { members, effects: [effectSummary(kind, item, record.effect.target)],
        ...(commitments.length ? { commitments } : {}) },
        close: () => proof?.close?.() };
    } catch (error) { proof?.close?.(); throw error; }
  }

  async function prepareCatalogAllocation(record, links, runtime, destination) {
    const proofs = [];
    const matches = [];
    const members = [];
    const close = () => { for (const proof of proofs) proof.close(); };
    try {
      for (const link of links) {
        const knowledge = await verifyKnowledgeLink(link, runtime);
        if (!knowledge) throw unavailable();
        members.push(memberSummary(link, knowledge));
        const proof = await prepareCatalogReview(link, runtime, record.effect.target);
        proofs.push(proof);
        if (proof.bindings.length) matches.push(...proof.bindings.map(row => ({ ...row, proof })));
      }
      if (matches.length !== 1 || !record.effect.witnessIds.includes(digest(matches[0].binding))) throw conflict();
      const { binding, target, proof, assertedId } = matches[0];
      const referenced = destination ? proof.destinationEvidence(binding, destination) : null;
      if (referenced) {
        const destinationProof = await prepareCatalogReview(links.find(link => link.entityId === destination), runtime, referenced);
        proofs.push(destinationProof);
        if (destinationProof.bindings.length !== 1) throw conflict();
      }
      await runtime.assertKnowledgeCurrent();
      const assertCurrent = () => {
        runtime.assertCurrent();
        if (!isDeepStrictEqual(allocationLinks(record), links)) throw conflict();
        for (const item of proofs) item.assertCurrent();
        if (destination && !isDeepStrictEqual(proof.destinationEvidence(binding, destination), referenced)) throw conflict();
      };
      assertCurrent();
      return { assertCurrent, close,
        source: { kind: 'catalog', target, assertedId }, context: { members, effects: [effectSummary('catalog', binding, target)] } };
    } catch (error) { close(); throw error; }
  }

  async function prepareObservationProtections(protections, runtime) {
    const originals = new Map(protections.map(({ original }) => [original.observationId, original]));
    const leased = [];
    const close = () => { for (const proof of leased) proof.close(); };
    let citations = 0;
    const reserve = count => {
      citations += count;
      if (citations >= limit) throw unavailable();
    };
    try {
      for (const original of originals.values()) leased.push(await sources.observation(original, runtime, reserve));
      return { close, assertCurrent: () => { for (const proof of leased) proof.assertCurrent(); } };
    } catch (error) { close(); throw error; }
  }

  function separate(selection, previous, effects, smsAttributions, smsExclusions) {
    const current = new Map(effects.map(effect => [key(effect), effect]));
    const protectedDecisions = new Set(effects.filter(isProtectedClaim).flatMap(effect => effect.witnessIds));
    const items = effects.map(effect => {
      const { assertedEntityId: entityId, target, witnessIds: [witnessId] } = effect;
      const prior = previous.get(key(effect));
      const witnesses = [...(smsExclusions.get(key(effect)) ?? [])];
      for (const witness of witnesses) protectedDecisions.add(witness.witnessId);
      if (prior?.assertedEntityId === entityId && prior.target.revision === target.revision && prior.witnessIds[0] === witnessId) {
        witnesses.push({ kind: 'prior-association', entityId, witnessId });
      } else if (prior && target.revision > prior.target.revision && target.kind !== 'contact-assignment') {
        // These owners append a revision to change an existing assertion only on
        // an explicit confirmation. Automatic SMS matching only creates a slot.
        witnesses.push({ kind: 'protected-correction', entityId, witnessId });
        protectedDecisions.add(witnessId);
      } else if (!prior && smsAttributions.has(key(effect))) {
        const basis = smsAttributions.get(key(effect));
        const assignmentKey = entityReviewSlotKey(slots.contact({ assignmentId: basis.assignmentId, role: 'recipient' }));
        const before = previous.get(assignmentKey);
        const after = current.get(assignmentKey);
        // Only an assignment independently established for this member before
        // the merge can establish the recipient of a newly matched SMS.
        if (before?.assertedEntityId === entityId && after?.assertedEntityId === entityId
          && after.target.revision === basis.assignmentRevision && isDeepStrictEqual(before, after)) {
          witnesses.push({ kind: 'verified-attribution', entityId, witnessId: digest([witnessId, after.witnessIds[0]]) });
        }
      }
      return { target, witnesses };
    });
    const planned = planEntitySeparation({ survivorId: selection.survivor.entityId, absorbedId: selection.absorbed.entityId, items })
      .map(effect => effect.status === 'unresolved'
        ? { ...effect, witnessIds: [...new Set([...effect.witnessIds, ...current.get(key(effect)).witnessIds])].sort(order) }
        : effect);
    return { effects: planned, protectedDecisionIds: [...protectedDecisions].sort(order) };
  }
  const isProtectedClaim = ({ target }) => target.kind === 'claim' && ['correction', 'preference'].includes(target.role);

  async function prepareEmailSender(selection, runtime, candidate = selection.candidate) {
    const { email, workId, workRevision } = selection;
    const entityId = candidate?.entityId;
    const link = candidate && metadata.getEntityKnowledgeLink(entityId);
    const record = link && link.entityRevision === candidate.entityRevision && await verifyKnowledgeLink(link, runtime);
    if (candidate && !record) throw unavailable();
    const original = await sources.email(email, entityId, runtime);
    try {
      if ((original.reviewedNoteRevision ?? original.witness.note.observedRevision) !== email.noteRevision) throw conflict();
      const getWork = () => sources.emailIdentityWork(email, original.witness.note, workId)[0];
      const work = getWork();
      const assertCurrent = () => {
        runtime.assertCurrent();
        original.assertCurrent();
        if (candidate && (!isDeepStrictEqual(metadata.getEntityKnowledgeLink(entityId), link)
          || !entityReviewTopologyMatches(selection, candidate, metadata.getEntityTopology(entityId)))
          || metadata.getEmailSenderAssociation(email) || work?.revision !== workRevision
          || !isDeepStrictEqual(getWork(), work)) throw conflict();
      };
      if (candidate) await runtime.assertKnowledgeCurrent();
      assertCurrent();
      const members = record ? [memberSummary(link, record)] : [];
      const target = slots.email({ ...email, revision: 1 });
      const effects = [{ status: selection.candidate ? 'link-on-approval' : 'choose-sender', target,
        entityId: selection.candidate?.entityId ?? null, witnessIds: [digest([original.witness, work])] }];
      const draft = { schemaVersion: 1, action: 'review-plan', selection, effects, protectedDecisionIds: [] };
      const plan = { ...draft, planDigest: entityReviewPlanDigest(draft) };
      assertEntityReviewPlan(plan, plan.planDigest, selection);
      return { plan, members, context: { members, effects: [effectSummary('email', email, target)], commitments: [work],
        emailNote: original.note },
        assertCurrent, close: original.close };
    } catch (error) { original.close(); throw error; }
  }

  return {
    prepareAllocation,
    async prepare(input, runtime, answerCandidate) {
      const selection = normalizeEntityReviewSelection(input);
      runtime.assertCurrent();
      if (selection.action === 'preview-email-sender') return prepareEmailSender(selection, runtime, answerCandidate);
      const snapshot = inventory(selection);
      const links = snapshot.map(({ link }) => link);
      const observedProtections = observationProtections(links);
      const baseline = selection.action === 'preview-separation' ? metadata.getApprovedEntityMergePlan(selection.mergeId) : null;
      if (selection.action === 'preview-separation' && !baseline) throw conflict();
      const previous = baseline && new Map(baseline.effects.map(effect => [key(effect), effect]));
      const smsAttributions = new Map();
      const smsExclusions = new Map();
      const memberIds = new Set(links.map(link => link.entityId));
      const leased = [];
      const close = () => { for (const proof of leased) proof.close?.(); };
      const retain = proof => {
        leased.push(proof);
        proof.assertCurrent();
        return proof;
      };
      const effects = [];
      const members = [];
      const details = [];
      const affiliatedLinks = new Map();
      const add = (entityId, target, witnesses, kind, item) => {
        if (effects.length === 100 || metadata.isEntitySlotUnresolved(target)) throw unavailable();
        effects.push({ status: 'resolve-to-survivor', target, assertedEntityId: entityId, entityId: selection.survivor.entityId,
          witnessIds: [digest(witnesses)] });
        details.push(effectSummary(kind, item, target));
      };
      try {
        retain(await prepareObservationProtections(observedProtections, runtime));
        for (const { link, rows } of snapshot) {
          const { entityId } = link;
          const record = await verifyKnowledgeLink(link, runtime);
          if (!record) throw unavailable();
          members.push(memberSummary(link, record));
          const reviewedCatalog = retain(await prepareCatalogReview(link, runtime));
          for (const { binding, target } of reviewedCatalog.bindings) add(entityId, target, binding, 'catalog', binding);
          for (const item of rows.email) {
            const proof = retain(await sources.email(item, entityId, runtime));
            add(entityId, slots.email(item), proof.witness, 'email', item);
          }
          const messenger = new Map();
          for (const item of rows.messenger) {
            if (!messenger.has(item.historyId)) messenger.set(item.historyId, []);
            messenger.get(item.historyId).push(item);
          }
          for (const [historyId, items] of messenger) {
            for (let offset = 0; offset < items.length; offset += 48) {
              const batch = items.slice(offset, offset + 48);
              retain(await sources.messenger(historyId, batch, runtime));
              for (const item of batch) add(entityId, slots.messenger(item), item, 'messenger', item);
            }
          }
          if (rows.sms.length) {
            const sms = retain(await sources.sms(rows.sms, runtime));
            for (const item of rows.sms) {
              const original = sms.messages.get(item.messageId);
              const target = slots.sms(item, original.direction);
              add(entityId, target, item, 'sms', original);
              const exclusions = sms.protections.forMessage(item.messageId).filter(item => memberIds.has(item.entityId))
                .map(({ kind, entityId, decisionId }) => ({ kind, entityId, witnessId: digest([target, decisionId]) }));
              if (exclusions.length) smsExclusions.set(entityReviewSlotKey(target), exclusions);
              if (previous && !previous.has(entityReviewSlotKey(target))) {
                const attribution = sources.smsRecipientAttribution(item, original, entityId);
                if (attribution) smsAttributions.set(entityReviewSlotKey(target), retain(attribution).basis);
              }
            }
          }
          for (const item of rows.document) {
            retain(await sources.document(item, runtime));
            add(entityId, slots.document(item), item, 'document', item);
          }
          for (const item of rows.contact) {
            retain(await sources.contact(item, runtime));
            add(entityId, slots.contact(item), item, 'contact', item);
          }
          for (const item of rows.affiliation) {
            const role = item.personId === entityId ? 'person' : 'company';
            const otherId = role === 'person' ? item.companyId : item.personId;
            if (!affiliatedLinks.has(otherId)) {
              const other = metadata.getEntityKnowledgeLink(otherId);
              if (!await verifyKnowledgeLink(other, runtime)) throw unavailable();
              affiliatedLinks.set(otherId, other);
            }
            add(entityId, slots.affiliation(item, entityId), item, 'affiliation', item);
          }
        }
        await runtime.assertKnowledgeCurrent();
        const assertCurrent = () => {
          runtime.assertCurrent();
          if (!isDeepStrictEqual(inventory(selection), snapshot)
            || !isDeepStrictEqual(observationProtections(links), observedProtections)
            || [...affiliatedLinks].some(([id, link]) => !isDeepStrictEqual(metadata.getEntityKnowledgeLink(id), link))) throw conflict();
          if (effects.some(({ target }) => metadata.isEntitySlotUnresolved(target))) throw conflict();
          for (const proof of leased) proof.assertCurrent();
        };
        assertCurrent();
        const planned = previous ? separate(selection, previous, effects, smsAttributions, smsExclusions)
          : { effects: effects.sort((a, b) => order(key(a), key(b))),
            protectedDecisionIds: [...effects.filter(isProtectedClaim).flatMap(effect => effect.witnessIds),
              ...[...smsExclusions.values()].flat().map(witness => witness.witnessId)] };
        const protectedDecisionIds = [...new Set([...planned.protectedDecisionIds, ...observedProtections.map(({ witnessId }) => witnessId)])].sort(order);
        if (protectedDecisionIds.length >= limit) throw unavailable();
        const draft = { schemaVersion: 1, action: 'review-plan', selection, ...planned, protectedDecisionIds };
        const plan = { ...draft, planDigest: entityReviewPlanDigest(draft) };
        assertEntityReviewPlan(plan, plan.planDigest, selection);
        return { plan, members, context: { members, effects: details }, assertCurrent, close };
      } catch (error) { close(); throw error; }
    }
  };
}
