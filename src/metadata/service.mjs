import { DatabaseSync } from 'node:sqlite';
import { closeSync, constants, existsSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, rmSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { assertAcceptedChatEffect } from '../open-loops/accepted-chat-scope.mjs';
import { isNoteFolderIdentity } from '../sources/note-folder-identity-format.mjs';
import {
  COMMAND_CENTER_SCHEMA_VERSION,
  SCHEMA_EIGHT_COMMAND_CENTER_VERSION,
  SCHEMA_SEVEN_COMMAND_CENTER_VERSION,
  SCHEMA_SIX_COMMAND_CENTER_VERSION,
  ATTENTION_METADATA_SCHEMA_VERSION,
  LEGACY_MIGRATION_SCHEMA_VERSION,
  LEGACY_METADATA_SCHEMA_VERSION,
  PRIOR_COMMAND_CENTER_SCHEMA_VERSION,
  SOURCE_SCHEMA_VERSION,
  conventionAspects,
  conventionStates,
  inspectSchema,
  inspectStoredIntegrity,
  metadataSchemaSql,
  metadataSchemaV1ToV2Sql,
  metadataSchemaV2Sql,
  metadataSchemaV2ToV3Sql,
  metadataTableNames,
  paraCategories,
  proposalStates,
  topicLifecycles
} from './schema.mjs';
import { evaluateOperatingMode, normalizeCapabilities } from './modes.mjs';
import { resolveCommandCenterDatabasePath } from './path.mjs';
import { openCommandCenterProjectionService } from './projections.mjs';
import {
  applyV1ToV2Migration,
  applyV2ToV3Migration,
  applyV3ToV4Migration,
  applyV4ToV5Migration,
  applyV5ToV6Migration,
  applyV6ToV7Migration,
  applyV7ToV8Migration,
  applyV8ToV9Migration,
  validateMigrationLedger
} from './migration-ledger.mjs';
import {
  RecoveryMaterialError,
  ensureRecoverySnapshot,
  inspectDatabaseAgainstRecoverySnapshot,
  isRollbackSnapshot,
  markRecoveryCommitted,
  readRecoveryMaterial,
  verifyRollbackMaterial
} from './recovery.mjs';
import { canonicalJson, normalizeEvidenceFacts, proposalIdentity, sanitizedPublicValue, sha256 } from '../topics/analysis-evidence.mjs';
import { topicAnalysisCronDeclaration } from '../topics/analysis-schedule.mjs';
import { isImportedHistoryOperation, installImportedHistoryMetadata } from './imported-history.mjs';
import { TOPIC_BOOTSTRAP_OPERATION, installTopicBootstrapMetadata } from './topic-bootstrap.mjs';
import { RECONCILIATION_OPERATION, installReconciliationMetadata } from './reconciliation.mjs';
import { CONDITIONAL_PRIMARY_MODE, PROVISIONING_PRIMARY_OPERATION, installProvisioningPrimaryMetadata, assertConditionalFolderClaims } from './provisioning-primary.mjs';
import { installOpenLoopMetadata } from './open-loops.mjs';
import { BILL_ACTION_KINDS, installBillActionMetadata } from './bill-actions.mjs';
import { PLAN_KINDS } from '../conversation-plans/contract.mjs';
import { installConversationPlanMetadata } from './conversation-plans.mjs';
import { assertMissingEmailDestination, planIntakeOutcomeOperation, planMissingEmailNote } from '../open-loops/intake-accounting.mjs';
import { installMessageIntake } from './message-intake.mjs';
import { supplierOutboundKind } from '../open-loops/supplier-outbound.mjs';
import { financePlanCheckpoint, financePlanReceipt, installFinancePlan } from './finance-plan.mjs';
import { shoppingPlanCheckpoint, shoppingPlanReceipt } from './shopping-plans.mjs';
import { insuranceReceipt, insuranceStage, savingsWatchCheckpoint, savingsWatchReceipt } from './savings-watch.mjs';
import { subscriptionChargeReceipt, subscriptionReviewCheckpoint, subscriptionReviewReceipt } from './subscription-reviews.mjs';
import { installOpenLoopActions } from './open-loop-actions.mjs';
import { CLARIFICATION_PROPOSAL_OPERATION, CLARIFICATION_WORKER_DISPOSITION_OPERATION, installClarificationProposalMetadata } from './clarification-proposals.mjs';
import { installNoteProposalMetadata } from './note-proposals.mjs';
import { NOTE_PROPOSAL_KIND } from '../maintenance/proposal-contract.mjs';
import { installTransactionIntake } from './transaction-intake.mjs';
import { installDecisionMemory } from './decision-memory.mjs';
import { installEntityCorrections } from './entity-corrections.mjs';
import { installSelectedSourceIntake } from './selected-source-intake.mjs';
import { createRenovationFollowThrough } from './renovation-follow-through.mjs';
import { emailReaderLocatorOperationId, emailReaderLocatorOperationPrefix, intakeSourceOperationId } from '../open-loops/email-reader-locator.mjs';
import { producerSourceExternalId } from '../open-loops/intake-retry.mjs';
import { emailReaderPlanDigest, normalizeEmailReaderPlan } from '../open-loops/email-reader-plan.mjs';
import { emailReaderRefreshIntentDigest, emailReaderRefreshOperationId, normalizeEmailReaderRefreshReceipt } from '../open-loops/email-reader-refresh-receipt.mjs';
import { validatedOutlookWebLink } from '../native-ui/outlook-web-link.mjs';

const SQLITE_HEADER = Buffer.from('SQLite format 3\u0000', 'ascii');
const diagnosticLimit = 300;
const migrationTestHooksSymbol = Symbol.for('openclaw.command-center.test.migration-hooks');
const commandCenterProjectionId = 'command-center-core-v1';
const sha256DigestPattern = /^sha256:[0-9a-f]{64}$/u;
const HISTORICAL_BACKFILL_STATE_OPERATION = 'historical-backfill.state.v1';

export class CommandCenterMetadataError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'CommandCenterMetadataError';
    this.code = code;
    Object.assign(this, details);
  }
}

function diagnostic(code, mode, summary, remediation, capability = null) {
  return Object.freeze({
    code,
    mode,
    capability,
    summary: String(summary).slice(0, diagnosticLimit),
    explanation: String(summary).slice(0, diagnosticLimit),
    remediation: String(remediation).slice(0, diagnosticLimit)
  });
}

function coreFailure(code, summary, remediation, schemaVersion = null) {
  return Object.freeze({
    mode: 'recovery-only',
    schemaVersion,
    diagnostics: Object.freeze([diagnostic(code, 'recovery-only', summary, remediation)])
  });
}

function isNonBlankString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function requiredString(value, field) {
  if (!isNonBlankString(value)) throw new CommandCenterMetadataError('invalid-value', `${field} must be a non-blank string`);
  return value;
}

function optionalString(value, field, defaultValue = '') {
  if (value === undefined) return defaultValue;
  if (typeof value !== 'string') throw new CommandCenterMetadataError('invalid-value', `${field} must be a string`);
  return value;
}

function enumValue(value, values, field) {
  if (!values.includes(value)) throw new CommandCenterMetadataError('invalid-enum', `${field} is not supported`);
  return value;
}

function integerValue(value, field, { minimum = undefined } = {}) {
  if (!Number.isInteger(value) || (minimum !== undefined && value < minimum)) throw new CommandCenterMetadataError('invalid-value', `${field} must be an integer`);
  return value;
}

function booleanValue(value, field) {
  if (typeof value !== 'boolean') throw new CommandCenterMetadataError('invalid-value', `${field} must be a boolean`);
  return value;
}

function timestamp(value, field, fallback = new Date().toISOString()) {
  const result = value === undefined ? fallback : value;
  return requiredString(result, field);
}

function objectValue(value, field) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new CommandCenterMetadataError('invalid-value', `${field} must be an object`);
  return value;
}

function strictInstant(value, field) {
  if (typeof value !== 'string' || !value.trim() || !Number.isFinite(Date.parse(value))) throw new CommandCenterMetadataError('invalid-value', `${field} must be an RFC 3339 instant`);
  return value;
}

function freezeSnapshot(value) {
  if (Array.isArray(value)) return Object.freeze(value.map(freezeSnapshot));
  if (value && typeof value === 'object') return Object.freeze(Object.fromEntries(Object.entries(value).map(([key, item]) => [key, freezeSnapshot(item)])));
  return value;
}

function allowedKeys(value, keys, field = 'value') {
  for (const key of Object.keys(value)) if (!keys.includes(key)) throw new CommandCenterMetadataError('invalid-value', `${field} contains unsupported field ${key}`);
}

function mapTopic(row) {
  return row && { topicId: row.topic_id, paraCategory: row.para_category, lifecycle: row.lifecycle, revision: row.revision, name: row.name, activatedAt: row.activated_at, createdAt: row.created_at, updatedAt: row.updated_at };
}

function mapSourceReference(row) {
  return row && {
    version: 1,
    referenceId: row.reference_id,
    topicId: row.topic_id,
    sourceSystem: row.source_system,
    sourceKind: row.source_kind,
    externalSourceId: row.external_source_id,
    observedRevision: row.last_observed_revision ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function mapConvention(row) {
  return row && { referenceId: row.reference_id, aspect: row.aspect, state: row.state, expectedValue: row.expected_value, updatedAt: row.updated_at };
}

function jsonValue(value, fallback = null) { try { return value === null || value === undefined ? fallback : JSON.parse(value); } catch { return fallback; } }
function mapLocator(row) { return row && { referenceId: row.reference_id, locator: row.locator, locatorVersion: row.locator_version, ownership: row.ownership, observedRevision: row.observed_revision, updatedAt: row.updated_at }; }
function mapTopicOperation(row) { return row && { logicalOperationId: row.logical_operation_id, topicId: row.topic_id, operationKind: row.operation_kind, state: row.state, currentStep: row.current_step, intent: jsonValue(row.intent_json, {}), result: jsonValue(row.result_json), createdAt: row.created_at, updatedAt: row.updated_at }; }
function mapRecovery(row) { return row && { recoveryId: row.recovery_id, topicId: row.topic_id, referenceId: row.reference_id, sourceKind: row.source_kind, state: row.state, revision: row.revision, lastLocator: row.last_locator, lastIdentity: row.last_identity, failure: row.failure, diagnostics: jsonValue(row.diagnostics_json, []), createdAt: row.created_at, updatedAt: row.updated_at }; }

function mapPreferences(row) {
  return row && { topicId: row.topic_id, displayLabel: row.display_label, sortOrder: row.sort_order, collapsed: row.collapsed === 1, updatedAt: row.updated_at };
}

function mapLink(row) {
  return row && { linkId: row.link_id, attentionId: row.attention_id, activityId: row.activity_id, topicId: row.topic_id, createdAt: row.created_at };
}

function mapProposal(row) {
  return row && { proposalId: row.proposal_id, topicId: row.topic_id, state: row.state, revision: row.revision, createdAt: row.created_at, updatedAt: row.updated_at };
}

function mapPolicy(row) {
  return row && { policyId: row.policy_id, version: row.version, digest: row.digest, updatedAt: row.updated_at };
}

function mapProjection(row) {
  return row && { projectionId: row.projection_id, sourceRevision: row.source_revision, inputDigest: row.input_digest, updatedAt: row.updated_at };
}

function mapOperation(row) {
  return row && {
    logicalOperationId: row.logical_operation_id,
    transportRequestId: row.transport_request_id,
    intentDigest: row.intent_digest,
    operationKind: row.operation_kind,
    state: row.state,
    resultStatus: row.result_status,
    resultIdentity: row.result_identity,
    observedRevision: row.observed_revision,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function mapSessionState(row) {
  return row && { referenceId: row.reference_id, sessionId: row.session_id, status: row.status, isPrimary: row.is_primary === 1, wasPrimary: row.was_primary === 1, displayName: row.display_name, updatedAt: row.updated_at };
}

function mapActivity(row) {
  return row && {
    activityId: row.activity_id,
    topicId: row.topic_id,
    logicalOperationId: row.logical_operation_id,
    transportRequestId: row.transport_request_id,
    operationKind: row.operation_kind,
    outcome: row.outcome,
    observedRevision: row.observed_revision,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function mapAnalysisSettings(row) {
  return row && { schemaVersion: row.schema_version, enabled: row.enabled === 1, weekday: row.weekday, localTime: row.local_time, timeZone: row.time_zone, revision: row.revision, nextDueAt: row.next_due_at };
}
function mapAnalysisRun(row) {
  return row && { runId: row.run_id, schemaVersion: row.schema_version, trigger: row.trigger, outcome: row.outcome, baselineCursor: jsonValue(row.baseline_cursor_json, {}), successCursor: jsonValue(row.success_cursor_json), changedCount: row.changed_count, evaluatedCount: row.evaluated_count, proposalCount: row.proposal_count, retainedOverflowCount: row.retained_overflow_count, startedAt: row.started_at, finishedAt: row.finished_at, error: row.error };
}
function mapWatermark(row) { return row && { subjectId: row.subject_id, subjectType: row.subject_type, topicId: row.topic_id, observedRevision: row.observed_revision, lastSuccessRunId: row.last_success_run_id, updatedAt: row.updated_at }; }
function mapEvidence(row) { return row && { evidenceId: row.evidence_id, proposalId: row.proposal_id, sourceId: row.source_id, sourceRevision: row.source_revision, fact: row.fact, material: row.material === 1, ...(row.kind ? { kind: row.kind } : {}), observedAt: row.observed_at }; }
function mapTopicProposal(row) {
  return row && { schemaVersion: row.schema_version, proposalId: row.proposal_id, revision: row.revision, predecessorId: row.predecessor_id, successorId: row.successor_id, operation: row.operation,
    affectedTopicIds: jsonValue(row.affected_topic_ids_json, []), affectedSourceIds: jsonValue(row.affected_source_ids_json, []), plannedSourceIds: jsonValue(row.planned_source_ids_json, []), before: jsonValue(row.before_json, {}), after: jsonValue(row.after_json, {}), rationale: row.rationale,
    provenance: jsonValue(row.provenance_json, {}), searchRetrievalConsequences: jsonValue(row.consequences_json, {}), dependencies: jsonValue(row.dependencies_json, []), blockers: jsonValue(row.blockers_json, []), reversibility: jsonValue(row.reversibility_json, {}), materialEvidenceDigest: row.material_digest, state: row.state, decisionRevision: row.decision_revision, suppressedDigest: row.suppressed_digest, createdAt: row.created_at, updatedAt: row.updated_at };
}
function mapTopicReview(row) { return row && { reviewId: row.review_id, subject: row.review_id, schemaVersion: row.schema_version, episodeRevision: row.episode_revision, state: row.state, snoozedUntil: row.snoozed_until, groups: jsonValue(row.groups_json, []), retainedBlockers: jsonValue(row.retained_blockers_json, []), applicationSummary: jsonValue(row.application_summary_json, {}), updatedAt: row.updated_at }; }
function mapApplicationPlan(row) { return row && { applicationId: row.application_id, schemaVersion: row.schema_version, planRevision: row.plan_revision, reviewRevision: row.review_revision, currentProposalRevisions: jsonValue(row.current_proposals_json, []), approvedProposalRevisions: jsonValue(row.approved_proposals_json, []), dependencies: jsonValue(row.dependencies_json, {}), status: row.status, outcomes: jsonValue(row.outcomes_json, {}), createdAt: row.created_at, updatedAt: row.updated_at }; }
function mapApplicationStep(row) { return row && { applicationId: row.application_id, stepId: row.step_id, proposalId: row.proposal_id, logicalOperationId: row.logical_operation_id, operationKind: row.operation_kind, intent: jsonValue(row.intent_json, {}), preconditions: jsonValue(row.preconditions_json, {}), compensation: jsonValue(row.compensation_json, {}), state: row.state, outcome: jsonValue(row.outcome_json), updatedAt: row.updated_at }; }

function mapMigrationState(row) { return row && { stateId: row.state_id, schemaVersion: row.schema_version, configDigest: row.config_digest, sourceDigest: row.source_digest, revision: row.revision, phase: row.phase, failureCode: row.failure_code, failureSummary: row.failure_summary, failureCount: row.failure_count, updatedAt: row.updated_at }; }

function mapMigrationChannel(row) {
  return row && {
    sourceChannelId: row.source_channel_id,
    topicId: row.topic_id,
    noteFolderReferenceId: row.note_folder_reference_id,
    sessionReferenceId: row.session_reference_id,
    sessionId: row.session_id,
    phase: row.phase,
    expectedCount: row.expected_count,
    expectedDigest: row.expected_digest,
    importedCount: row.imported_count,
    importedDigest: row.imported_digest,
    nextOrdinal: row.next_ordinal,
    failureCode: row.failure_code,
    failureSummary: row.failure_summary,
    failureCount: row.failure_count,
    updatedAt: row.updated_at
  };
}

function mapMigrationOccurrence(row) { return row && { sourceChannelId: row.source_channel_id, occurrenceId: row.occurrence_id, occurrenceDigest: row.occurrence_digest, displayOrder: row.display_order, destinationMessageId: row.destination_message_id, destinationAnchor: row.destination_anchor_json ? JSON.parse(row.destination_anchor_json) : null, destinationAnchorDigest: row.destination_anchor_digest }; }
function mapMigrationCompletion(row) { return row && { completionId: row.completion_id, schemaVersion: row.schema_version, configDigest: row.config_digest, sourceDigest: row.source_digest, verifiedChannelCount: row.verified_channel_count, verifiedOccurrenceCount: row.verified_occurrence_count, completionRevision: row.completion_revision, verifiedAt: row.verified_at }; }

function readSchemaVersion(database) {
  const row = database.prepare('PRAGMA user_version').get();
  return Number(row?.user_version ?? 0);
}

function inspectSqliteHeader(databasePath) {
  let descriptor;
  try {
    descriptor = openSync(databasePath, 'r');
    const header = Buffer.alloc(SQLITE_HEADER.length);
    const bytesRead = readSync(descriptor, header, 0, header.length, 0);
    return Object.freeze({ valid: bytesRead === SQLITE_HEADER.length && header.equals(SQLITE_HEADER), bytesRead });
  } catch (error) {
    return Object.freeze({ valid: false, error });
  } finally {
    if (descriptor !== undefined) {
      try { closeSync(descriptor); } catch { /* header inspection classification is already determined */ }
    }
  }
}

function isStorageAccessError(error) {
  const sqlitePrimaryCode = Number.isInteger(error?.errcode) ? error.errcode & 0xff : undefined;
  return ['EACCES', 'EPERM', 'EROFS'].includes(error?.code) || [3, 8, 10, 14, 23].includes(sqlitePrimaryCode);
}

function throwIfStorageContended(error) {
  if (error instanceof CommandCenterMetadataError && error.code === 'storage-contended') throw error;
  const primaryCode = Number.isInteger(error?.errcode) ? error.errcode & 0xff : undefined;
  if ([5, 6].includes(primaryCode)) {
    // A failed inspection under SQLite exclusion proves neither corruption nor
    // a valid schema. Refuse admission without opening a recovery-only service.
    throw new CommandCenterMetadataError('storage-contended', 'Command Center metadata is temporarily busy; retry admission after the competing owner releases storage.', { retryable: true, errcode: error.errcode, cause: error });
  }
}

function closeQuietly(database) {
  try { database?.close(); } catch { /* preflight cleanup must not write or mask its classification */ }
}

function recoveryFailure(error, schemaVersion = null) {
  const code = error?.code || 'recovery-validation-failure';
  const summary = error?.message || 'Recovery material could not be verified.';
  return coreFailure(code, summary, 'Restore the retained recovery material or repair the storage through the external recovery workflow.', schemaVersion);
}

function inspectSchemaOneDatabase(database, schemaVersion) {
  const integrity = database.prepare('PRAGMA integrity_check').get()?.integrity_check;
  if (integrity !== 'ok') return coreFailure('integrity-failure', 'The Command Center database failed SQLite integrity checks.', 'Restore a verified database before allowing metadata mutations.', schemaVersion);
  let shape;
  try { shape = inspectSchema(database, schemaVersion); } catch (error) {
    throwIfStorageContended(error);
    return coreFailure('malformed-schema', 'The Command Center database does not match the supported schema shape.', 'Restore or migrate the database through the separate recovery workflow.', schemaVersion);
  }
  if (!shape.valid) return coreFailure('malformed-schema', 'The Command Center database does not match the supported schema shape.', 'Restore or migrate the database through the separate recovery workflow.', schemaVersion);
  try {
    if (!inspectStoredIntegrity(database)) return coreFailure('integrity-failure', 'The Command Center database failed stored integrity checks for identities or relationships.', 'Restore a verified database before allowing metadata mutations.', schemaVersion);
  } catch (error) {
    throwIfStorageContended(error);
    return coreFailure('integrity-failure', 'The Command Center database failed stored integrity inspection.', 'Restore a verified database before allowing metadata mutations.', schemaVersion);
  }
  return null;
}

function validateCurrentSchema(databasePath, stateDir, options = {}) {
  let database;
  try {
    database = options.database ?? new DatabaseSync(databasePath, { readOnly: true });
    if (options.readOnly && readSchemaVersion(database) !== COMMAND_CENTER_SCHEMA_VERSION) return coreFailure('current-schema-required', 'Read-only inspection requires an existing current-schema database.', 'Run the normal approved startup or migration separately.');
    const baseFailure = inspectSchemaOneDatabase(database, COMMAND_CENTER_SCHEMA_VERSION);
    if (baseFailure) return baseFailure;
    const ledger = validateMigrationLedger(database, { allowEmpty: true });
    if (!ledger.valid) return coreFailure('migration-ledger-invalid', 'The migration ledger is not an exact record of the supported migrations.', 'Restore a verified database and matching recovery material before allowing metadata mutations.', COMMAND_CENTER_SCHEMA_VERSION);
    let material;
    try { material = readRecoveryMaterial(stateDir); } catch (error) { return recoveryFailure(error, COMMAND_CENTER_SCHEMA_VERSION); }
    const hasMigrationRecovery = ledger.rows.length > 0;
    if (!hasMigrationRecovery) {
      if (material.exists) return coreFailure('unexpected-recovery-material', 'Recovery material exists without a committed migration ledger.', 'Repair storage through the external recovery workflow before allowing metadata mutations.', COMMAND_CENTER_SCHEMA_VERSION);
    } else {
      if (!material.exists) return coreFailure('recovery-material-missing', 'The committed migration recovery material is missing.', 'Restore the retained recovery directory before allowing metadata mutations.', COMMAND_CENTER_SCHEMA_VERSION);
      if (ledger.rows.some((row) => row.snapshot_id !== material.manifest.snapshotId)) return coreFailure('recovery-ledger-mismatch', 'The migration ledger does not identify the retained recovery snapshot.', 'Restore matching recovery material before allowing metadata mutations.', COMMAND_CENTER_SCHEMA_VERSION);
      if (material.manifest.state === 'prepared') {
        if (options.readOnly) return coreFailure('recovery-reconciliation-required', 'Read-only inspection cannot complete pending recovery.', 'Run the normal approved recovery separately.', COMMAND_CENTER_SCHEMA_VERSION);
        try { material = markRecoveryCommitted(material); } catch (error) { return recoveryFailure(error, COMMAND_CENTER_SCHEMA_VERSION); }
      }
      if (material.manifest.state !== 'committed') return coreFailure('recovery-manifest-invalid', 'The migration recovery manifest is not committed.', 'Complete recovery reconciliation before allowing metadata mutations.', COMMAND_CENTER_SCHEMA_VERSION);
    }
    return Object.freeze({ mode: 'ready', schemaVersion: COMMAND_CENTER_SCHEMA_VERSION, diagnostics: Object.freeze([]) });
  } catch (error) {
    throwIfStorageContended(error);
    return isStorageAccessError(error)
      ? coreFailure('storage-access-failure', 'The Command Center database could not be opened for inspection.', 'Check storage access and retry Command Center startup.', COMMAND_CENTER_SCHEMA_VERSION)
      : recoveryFailure(error, COMMAND_CENTER_SCHEMA_VERSION);
  } finally {
    if (!options.database) closeQuietly(database);
  }
}

function inspectExistingDatabase(databasePath, stateDir, migrationHooks) {
  const header = inspectSqliteHeader(databasePath);
  if (header.error) return coreFailure('storage-access-failure', 'The Command Center database could not be read for inspection.', 'Check storage access and retry Command Center startup.');
  if (header.bytesRead === 0) return coreFailure('unversioned-schema', 'The existing Command Center database is pristine schema version 0.', 'Initialize only a missing database; move this existing file through the separate recovery workflow.', null);
  if (!header.valid) return coreFailure('corrupt-storage', 'The Command Center database is not a valid SQLite file.', 'Restore or replace the database through the separate recovery workflow.');
  let database;
  try {
    database = new DatabaseSync(databasePath, { readOnly: true });
  } catch (error) {
    throwIfStorageContended(error);
    return isStorageAccessError(error)
      ? coreFailure('storage-access-failure', 'The Command Center database could not be opened for inspection.', 'Check storage access and retry Command Center startup.')
      : coreFailure('corrupt-storage', 'The Command Center database could not be read safely.', 'Restore or replace the database through the separate recovery workflow.');
  }
  let schemaVersion;
  try {
    try {
      schemaVersion = readSchemaVersion(database);
    } catch (error) {
      throwIfStorageContended(error);
      return isStorageAccessError(error)
        ? coreFailure('storage-access-failure', 'The Command Center database could not be read for inspection.', 'Check storage access and retry Command Center startup.')
        : coreFailure('corrupt-storage', 'The Command Center database could not be read safely.', 'Restore or replace the database through the separate recovery workflow.');
    }
    if (schemaVersion > COMMAND_CENTER_SCHEMA_VERSION) return coreFailure('future-schema', 'The Command Center database uses a newer schema version.', 'Upgrade Command Center to a compatible version; no automatic migration is attempted.', null);
    if (schemaVersion === SOURCE_SCHEMA_VERSION) {
      const sourceFailure = inspectSchemaOneDatabase(database, SOURCE_SCHEMA_VERSION);
      if (sourceFailure) return sourceFailure;
    } else if (schemaVersion === LEGACY_METADATA_SCHEMA_VERSION) {
      const legacyFailure = inspectSchemaOneDatabase(database, LEGACY_METADATA_SCHEMA_VERSION);
      if (legacyFailure) return legacyFailure;
    } else if (schemaVersion === LEGACY_MIGRATION_SCHEMA_VERSION) {
      const priorFailure = inspectSchemaOneDatabase(database, LEGACY_MIGRATION_SCHEMA_VERSION);
      if (priorFailure) return priorFailure;
    } else if (schemaVersion === ATTENTION_METADATA_SCHEMA_VERSION) {
      const priorFailure = inspectSchemaOneDatabase(database, ATTENTION_METADATA_SCHEMA_VERSION);
      if (priorFailure) return priorFailure;
    } else if (schemaVersion === PRIOR_COMMAND_CENTER_SCHEMA_VERSION) {
      const priorFailure = inspectSchemaOneDatabase(database, PRIOR_COMMAND_CENTER_SCHEMA_VERSION);
      if (priorFailure) return priorFailure;
    } else if (schemaVersion === SCHEMA_SIX_COMMAND_CENTER_VERSION) {
      const currentFailure = inspectSchemaOneDatabase(database, SCHEMA_SIX_COMMAND_CENTER_VERSION);
      if (currentFailure) return currentFailure;
    } else if (schemaVersion === SCHEMA_SEVEN_COMMAND_CENTER_VERSION) {
      const priorFailure = inspectSchemaOneDatabase(database, SCHEMA_SEVEN_COMMAND_CENTER_VERSION);
      if (priorFailure) return priorFailure;
    } else if (schemaVersion === SCHEMA_EIGHT_COMMAND_CENTER_VERSION) {
      const priorFailure = inspectSchemaOneDatabase(database, SCHEMA_EIGHT_COMMAND_CENTER_VERSION);
      if (priorFailure) return priorFailure;
    } else if (schemaVersion !== COMMAND_CENTER_SCHEMA_VERSION) return coreFailure('unversioned-schema', 'The existing Command Center database is not a declared migratable schema.', 'Use the separate migration or recovery workflow before writing metadata.', null);
  } finally {
    closeQuietly(database);
  }

  // Current-schema validation performs a full integrity check. Release the
  // lightweight classification handle before opening that validation handle.
  if (schemaVersion === COMMAND_CENTER_SCHEMA_VERSION) return validateCurrentSchema(databasePath, stateDir);

  // A restored committed snapshot requires its prior release, regardless of
  // which supported migration would otherwise run. Prepared recovery may resume.
  let material;
  try {
    material = readRecoveryMaterial(stateDir);
    if (isRollbackSnapshot(databasePath, material)) return coreFailure('rollback-snapshot-detected', 'The database is the retained source-schema rollback snapshot.', 'Install the exact prior compatible release before using this restored database.', schemaVersion);
    if (material.exists && material.manifest.snapshot.schemaVersion === schemaVersion && !inspectDatabaseAgainstRecoverySnapshot(databasePath, material)) return coreFailure('recovery-snapshot-mismatch', 'The retained recovery snapshot does not match the current source-schema database.', 'Do not overwrite recovery evidence; restore a matching database or complete recovery externally.', schemaVersion);
    if (material.exists && material.manifest.snapshot.schemaVersion !== schemaVersion) {
      let boundToSnapshot = false;
      if (material.manifest.snapshot.schemaVersion < schemaVersion) {
        let ledgerDatabase;
        try {
          ledgerDatabase = new DatabaseSync(databasePath, { readOnly: true });
          const ledger = validateMigrationLedger(ledgerDatabase, { snapshotId: material.manifest.snapshotId });
          boundToSnapshot = ledger.valid && ledger.rows[0]?.from_version === material.manifest.snapshot.schemaVersion
            && ledger.rows.every((row) => row.snapshot_id === material.manifest.snapshotId);
        } finally { closeQuietly(ledgerDatabase); }
      }
      if (!boundToSnapshot) return coreFailure('recovery-snapshot-mismatch', 'The retained recovery snapshot is not bound to this intermediate-schema database.', 'Restore matching recovery evidence before continuing the ordered upgrade.', schemaVersion);
    }
  } catch (error) { return recoveryFailure(error, schemaVersion); }

  if (schemaVersion === SCHEMA_EIGHT_COMMAND_CENTER_VERSION) {
    try {
      if (!material.exists) material = ensureRecoverySnapshot({ stateDir, databasePath, sourceSchemaVersion: SCHEMA_EIGHT_COMMAND_CENTER_VERSION });
    } catch (error) { return recoveryFailure(error, SCHEMA_EIGHT_COMMAND_CENTER_VERSION); }
    let migrationDatabase;
    try {
      migrationDatabase = new DatabaseSync(databasePath);
      migrationDatabase.exec('PRAGMA foreign_keys = ON;');
      applyV8ToV9Migration(migrationDatabase, { snapshotId: material.manifest.snapshotId, hooks: migrationHooks });
    } catch {
      return coreFailure('migration-failed', 'The schema-8 to schema-9 migration was rolled back and the store remains recovery-only.', 'Retry startup with the current supported release before allowing metadata mutations.', SCHEMA_EIGHT_COMMAND_CENTER_VERSION);
    } finally { closeQuietly(migrationDatabase); }
    migrationHooks?.afterDatabaseCommit?.();
    try { markRecoveryCommitted(material); } catch (error) { return recoveryFailure(error, COMMAND_CENTER_SCHEMA_VERSION); }
    return validateCurrentSchema(databasePath, stateDir);
  }

  if (schemaVersion === SCHEMA_SEVEN_COMMAND_CENTER_VERSION) {
    try {
      if (!material.exists) material = ensureRecoverySnapshot({ stateDir, databasePath, sourceSchemaVersion: SCHEMA_SEVEN_COMMAND_CENTER_VERSION });
    } catch (error) { return recoveryFailure(error, SCHEMA_SEVEN_COMMAND_CENTER_VERSION); }
    let migrationDatabase;
    try {
      migrationDatabase = new DatabaseSync(databasePath);
      migrationDatabase.exec('PRAGMA foreign_keys = ON;');
      applyV7ToV8Migration(migrationDatabase, { snapshotId: material.manifest.snapshotId, hooks: migrationHooks });
      applyV8ToV9Migration(migrationDatabase, { snapshotId: material.manifest.snapshotId, hooks: migrationHooks });
    } catch {
      return coreFailure('migration-failed', 'The schema-7 to schema-8 migration was rolled back and the store remains recovery-only.', 'Retry startup with the current supported release before allowing metadata mutations.', SCHEMA_SEVEN_COMMAND_CENTER_VERSION);
    } finally { closeQuietly(migrationDatabase); }
    migrationHooks?.afterDatabaseCommit?.();
    try { markRecoveryCommitted(material); } catch (error) { return recoveryFailure(error, COMMAND_CENTER_SCHEMA_VERSION); }
    return validateCurrentSchema(databasePath, stateDir);
  }

  if (schemaVersion === SCHEMA_SIX_COMMAND_CENTER_VERSION) {
    try {
      if (!material.exists) material = ensureRecoverySnapshot({ stateDir, databasePath, sourceSchemaVersion: SCHEMA_SIX_COMMAND_CENTER_VERSION });
    } catch (error) { return recoveryFailure(error, SCHEMA_SIX_COMMAND_CENTER_VERSION); }
    let migrationDatabase;
    try {
      migrationDatabase = new DatabaseSync(databasePath);
      migrationDatabase.exec('PRAGMA foreign_keys = ON;');
      applyV6ToV7Migration(migrationDatabase, { snapshotId: material.manifest.snapshotId, hooks: migrationHooks });
      applyV7ToV8Migration(migrationDatabase, { snapshotId: material.manifest.snapshotId, hooks: migrationHooks });
      applyV8ToV9Migration(migrationDatabase, { snapshotId: material.manifest.snapshotId, hooks: migrationHooks });
    } catch {
      return coreFailure('migration-failed', 'The schema-6 to schema-7 migration was rolled back and the store remains recovery-only.', 'Retry startup with the current supported release before allowing metadata mutations.', SCHEMA_SIX_COMMAND_CENTER_VERSION);
    } finally { closeQuietly(migrationDatabase); }
    migrationHooks?.afterDatabaseCommit?.();
    try { markRecoveryCommitted(material); } catch (error) { return recoveryFailure(error, COMMAND_CENTER_SCHEMA_VERSION); }
    return validateCurrentSchema(databasePath, stateDir);
  }

  if (schemaVersion === PRIOR_COMMAND_CENTER_SCHEMA_VERSION) {
    try {
      if (!material.exists) material = ensureRecoverySnapshot({ stateDir, databasePath, sourceSchemaVersion: PRIOR_COMMAND_CENTER_SCHEMA_VERSION });
    } catch (error) { return recoveryFailure(error, PRIOR_COMMAND_CENTER_SCHEMA_VERSION); }
    let migrationDatabase;
    try {
      migrationDatabase = new DatabaseSync(databasePath);
      migrationDatabase.exec('PRAGMA foreign_keys = ON;');
      applyV5ToV6Migration(migrationDatabase, { snapshotId: material.manifest.snapshotId, hooks: migrationHooks });
      applyV6ToV7Migration(migrationDatabase, { snapshotId: material.manifest.snapshotId, hooks: migrationHooks });
      applyV7ToV8Migration(migrationDatabase, { snapshotId: material.manifest.snapshotId, hooks: migrationHooks });
      applyV8ToV9Migration(migrationDatabase, { snapshotId: material.manifest.snapshotId, hooks: migrationHooks });
    } catch {
      return coreFailure('migration-failed', 'The schema-4 to schema-5 migration was rolled back and the store remains recovery-only.', 'Retry startup with the current supported release before allowing metadata mutations.', PRIOR_COMMAND_CENTER_SCHEMA_VERSION);
    } finally { closeQuietly(migrationDatabase); }
    migrationHooks?.afterDatabaseCommit?.();
    try { markRecoveryCommitted(material); } catch (error) { return recoveryFailure(error, COMMAND_CENTER_SCHEMA_VERSION); }
    return validateCurrentSchema(databasePath, stateDir);
  }

  if (schemaVersion === ATTENTION_METADATA_SCHEMA_VERSION) {
    try {
      if (!material.exists) material = ensureRecoverySnapshot({ stateDir, databasePath, sourceSchemaVersion: ATTENTION_METADATA_SCHEMA_VERSION });
    } catch (error) { return recoveryFailure(error, ATTENTION_METADATA_SCHEMA_VERSION); }
    let migrationDatabase;
    try {
      migrationDatabase = new DatabaseSync(databasePath);
      migrationDatabase.exec('PRAGMA foreign_keys = ON;');
      applyV4ToV5Migration(migrationDatabase, { snapshotId: material.manifest.snapshotId, hooks: migrationHooks });
      applyV5ToV6Migration(migrationDatabase, { snapshotId: material.manifest.snapshotId, hooks: migrationHooks });
      applyV6ToV7Migration(migrationDatabase, { snapshotId: material.manifest.snapshotId, hooks: migrationHooks });
      applyV7ToV8Migration(migrationDatabase, { snapshotId: material.manifest.snapshotId, hooks: migrationHooks });
      applyV8ToV9Migration(migrationDatabase, { snapshotId: material.manifest.snapshotId, hooks: migrationHooks });
    } catch {
      return coreFailure('migration-failed', 'The schema-4 to schema-6 migration was rolled back and the store remains recovery-only.', 'Retry startup with the current supported release before allowing metadata mutations.', ATTENTION_METADATA_SCHEMA_VERSION);
    } finally { closeQuietly(migrationDatabase); }
    migrationHooks?.afterDatabaseCommit?.();
    try { markRecoveryCommitted(material); } catch (error) { return recoveryFailure(error, COMMAND_CENTER_SCHEMA_VERSION); }
    return validateCurrentSchema(databasePath, stateDir);
  }

  if (schemaVersion === LEGACY_MIGRATION_SCHEMA_VERSION) {
    try {
      if (!material.exists) material = ensureRecoverySnapshot({ stateDir, databasePath, sourceSchemaVersion: LEGACY_MIGRATION_SCHEMA_VERSION });
    } catch (error) { return recoveryFailure(error, LEGACY_MIGRATION_SCHEMA_VERSION); }
    let migrationDatabase;
    try {
      migrationDatabase = new DatabaseSync(databasePath);
      migrationDatabase.exec('PRAGMA foreign_keys = ON;');
      applyV3ToV4Migration(migrationDatabase, { snapshotId: material.manifest.snapshotId, hooks: migrationHooks });
      applyV4ToV5Migration(migrationDatabase, { snapshotId: material.manifest.snapshotId, hooks: migrationHooks });
      applyV5ToV6Migration(migrationDatabase, { snapshotId: material.manifest.snapshotId, hooks: migrationHooks });
      applyV6ToV7Migration(migrationDatabase, { snapshotId: material.manifest.snapshotId, hooks: migrationHooks });
      applyV7ToV8Migration(migrationDatabase, { snapshotId: material.manifest.snapshotId, hooks: migrationHooks });
      applyV8ToV9Migration(migrationDatabase, { snapshotId: material.manifest.snapshotId, hooks: migrationHooks });
    } catch {
      return coreFailure('migration-failed', 'The schema-3 to schema-5 migration was rolled back and the store remains recovery-only.', 'Retry startup with the current supported release before allowing metadata mutations.', LEGACY_MIGRATION_SCHEMA_VERSION);
    } finally { closeQuietly(migrationDatabase); }
    migrationHooks?.afterDatabaseCommit?.();
    try { markRecoveryCommitted(material); } catch (error) { return recoveryFailure(error, COMMAND_CENTER_SCHEMA_VERSION); }
    return validateCurrentSchema(databasePath, stateDir);
  }

  if (schemaVersion === LEGACY_METADATA_SCHEMA_VERSION) {
    try {
      if (!material.exists) material = ensureRecoverySnapshot({ stateDir, databasePath, sourceSchemaVersion: LEGACY_METADATA_SCHEMA_VERSION });
    } catch (error) { return recoveryFailure(error, LEGACY_METADATA_SCHEMA_VERSION); }
    let migrationDatabase;
    try {
      migrationDatabase = new DatabaseSync(databasePath);
      migrationDatabase.exec('PRAGMA foreign_keys = ON;');
      applyV2ToV3Migration(migrationDatabase, { snapshotId: material.manifest.snapshotId, hooks: migrationHooks });
      applyV3ToV4Migration(migrationDatabase, { snapshotId: material.manifest.snapshotId, hooks: migrationHooks });
      applyV4ToV5Migration(migrationDatabase, { snapshotId: material.manifest.snapshotId, hooks: migrationHooks });
      applyV5ToV6Migration(migrationDatabase, { snapshotId: material.manifest.snapshotId, hooks: migrationHooks });
      applyV6ToV7Migration(migrationDatabase, { snapshotId: material.manifest.snapshotId, hooks: migrationHooks });
      applyV7ToV8Migration(migrationDatabase, { snapshotId: material.manifest.snapshotId, hooks: migrationHooks });
      applyV8ToV9Migration(migrationDatabase, { snapshotId: material.manifest.snapshotId, hooks: migrationHooks });
    } catch {
      closeQuietly(migrationDatabase);
      return coreFailure('migration-failed', 'The schema-2 to schema-4 migration was rolled back and the store remains recovery-only.', 'Retry startup with the current supported release before allowing metadata mutations.', LEGACY_METADATA_SCHEMA_VERSION);
    } finally { closeQuietly(migrationDatabase); }
    migrationHooks?.afterDatabaseCommit?.();
    try { markRecoveryCommitted(material); } catch (error) { return recoveryFailure(error, COMMAND_CENTER_SCHEMA_VERSION); }
    return validateCurrentSchema(databasePath, stateDir);
  }

  try {
    if (!material.exists) material = ensureRecoverySnapshot({ stateDir, databasePath });
  } catch (error) {
    return recoveryFailure(error, SOURCE_SCHEMA_VERSION);
  }

  let migrationDatabase;
  try {
    migrationDatabase = new DatabaseSync(databasePath);
    migrationDatabase.exec('PRAGMA foreign_keys = ON;');
    applyV1ToV2Migration(migrationDatabase, { snapshotId: material.manifest.snapshotId, hooks: migrationHooks });
    applyV2ToV3Migration(migrationDatabase, { snapshotId: material.manifest.snapshotId, hooks: migrationHooks });
    applyV3ToV4Migration(migrationDatabase, { snapshotId: material.manifest.snapshotId, hooks: migrationHooks });
    applyV4ToV5Migration(migrationDatabase, { snapshotId: material.manifest.snapshotId, hooks: migrationHooks });
    applyV5ToV6Migration(migrationDatabase, { snapshotId: material.manifest.snapshotId, hooks: migrationHooks });
    applyV6ToV7Migration(migrationDatabase, { snapshotId: material.manifest.snapshotId, hooks: migrationHooks });
    applyV7ToV8Migration(migrationDatabase, { snapshotId: material.manifest.snapshotId, hooks: migrationHooks });
    applyV8ToV9Migration(migrationDatabase, { snapshotId: material.manifest.snapshotId, hooks: migrationHooks });
  } catch (error) {
    closeQuietly(migrationDatabase);
    return coreFailure('migration-failed', 'The schema-1 to schema-4 migration was rolled back and the store remains recovery-only.', 'Retry startup with the retained verified snapshot or restore the prior compatible release.', SOURCE_SCHEMA_VERSION);
  } finally {
    closeQuietly(migrationDatabase);
  }
  migrationHooks?.afterDatabaseCommit?.();
  try {
    markRecoveryCommitted(material);
  } catch (error) {
    return recoveryFailure(error, COMMAND_CENTER_SCHEMA_VERSION);
  }
  return validateCurrentSchema(databasePath, stateDir);
}

function createNewDatabase(databasePath) {
  const directory = path.dirname(databasePath);
  const temporaryPath = path.join(directory, `.${path.basename(databasePath)}.creating-${randomUUID()}`);
  let database;
  try {
    mkdirSync(directory, { recursive: true });
    database = new DatabaseSync(temporaryPath);
    database.exec('PRAGMA foreign_keys = ON;');
    database.exec(metadataSchemaSql);
    database.close();
    database = undefined;
    if (existsSync(databasePath)) throw new Error('database appeared during creation');
    linkSync(temporaryPath, databasePath);
    unlinkSync(temporaryPath);
  } catch (error) {
    closeQuietly(database);
    try { rmSync(temporaryPath, { force: true }); } catch { /* best-effort cleanup of our named temporary */ }
    throw error;
  }
  return Object.freeze({ mode: 'ready', schemaVersion: COMMAND_CENTER_SCHEMA_VERSION, migrationNeeded: false, diagnostics: Object.freeze([]) });
}

function migrateSchemaV1(databasePath) {
  let database;
  try {
    database = new DatabaseSync(databasePath);
    database.exec('PRAGMA foreign_keys = OFF; PRAGMA legacy_alter_table = ON; BEGIN IMMEDIATE;');
    database.exec(metadataSchemaV1ToV2Sql);
    const version = readSchemaVersion(database);
    if (version !== COMMAND_CENTER_SCHEMA_VERSION) throw new Error('schema migration did not reach the declared version');
    if (database.prepare('PRAGMA foreign_key_check').all().length > 0) throw new Error('schema migration violated foreign-key integrity');
    database.exec('COMMIT;');
    database.exec('PRAGMA legacy_alter_table = OFF; PRAGMA foreign_keys = ON;');
  } catch (error) {
    try { database?.exec('ROLLBACK;'); } catch { /* preserve migration failure */ }
    throw error;
  } finally {
    closeQuietly(database);
  }
}

function assertPluginDirectoryChain(databasePath) {
  const commandCenterDirectory = path.dirname(databasePath);
  const pluginsDirectory = path.dirname(commandCenterDirectory);
  for (const directory of [pluginsDirectory, commandCenterDirectory]) {
    try {
      if (lstatSync(directory).isSymbolicLink()) throw new Error('plugin-owned directory is a symlink');
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
  }
}

function openCore(stateDir, explicitDatabasePath, migrationHooks) {
  const databasePath = explicitDatabasePath ?? resolveCommandCenterDatabasePath(stateDir);
  let core;
  let phase = 'inspection';
  try {
    assertPluginDirectoryChain(databasePath);
    let existing = false;
    try {
      const pathStat = lstatSync(databasePath);
      if (pathStat.isSymbolicLink()) throw new Error('database path is a symlink');
      existing = pathStat.isFile();
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    if (existing) core = inspectExistingDatabase(databasePath, stateDir, migrationHooks);
    else if (existsSync(databasePath)) core = coreFailure('storage-access-failure', 'The Command Center database path is not a regular file.', 'Check storage access and retry Command Center startup.');
    else {
      phase = 'creation';
      core = createNewDatabase(databasePath);
    }
    if (core.mode === 'ready' && core.migrationNeeded === true) {
      phase = 'migration';
      migrateSchemaV1(databasePath);
      core = inspectExistingDatabase(databasePath);
    }
  } catch (error) {
    throwIfStorageContended(error);
    if (phase === 'migration') core = coreFailure('migration-failure', 'The Command Center database migration could not be completed atomically.', 'Restore or retry the exact schema-1 database through the separate recovery workflow.');
    else core = phase === 'inspection' && isStorageAccessError(error)
      ? coreFailure('storage-access-failure', 'The Command Center database path could not be inspected.', 'Check storage access and retry Command Center startup.')
      : coreFailure('storage-creation-failure', 'The Command Center database could not be created or opened.', 'Check the resolved state directory and storage access, then retry startup.');
  }
  let database;
  if (core.mode === 'ready') {
    try {
      database = new DatabaseSync(databasePath);
      // Runtime writes may briefly overlap an external read snapshot. Wait at the
      // SQLite lock boundary; never replay the operation or change journal mode.
      database.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 1000;');
    } catch (error) {
      closeQuietly(database);
      throwIfStorageContended(error);
      core = coreFailure('storage-access-failure', 'The Command Center database could not be opened for use.', 'Check storage access and retry Command Center startup.', core.schemaVersion);
    }
  }
  return Object.freeze({ databasePath, core, database });
}

function openReadOnlyCore(stateDir, explicitDatabasePath) {
  const databasePath = explicitDatabasePath ?? resolveCommandCenterDatabasePath(stateDir);
  let database;
  try {
    assertPluginDirectoryChain(databasePath);
    const stat = lstatSync(databasePath);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('unsafe database');
    database = new DatabaseSync(databasePath, { readOnly: true });
    const core = validateCurrentSchema(databasePath, stateDir, { database, readOnly: true });
    if (core.mode !== 'ready') throw new CommandCenterMetadataError(core.diagnostics?.[0]?.code ?? 'current-schema-required', 'An existing validated current-schema database is required for read-only inspection.');
    return Object.freeze({ databasePath, database, core });
  } catch (error) {
    closeQuietly(database);
    throwIfStorageContended(error);
    if (error instanceof CommandCenterMetadataError) throw error;
    throw new CommandCenterMetadataError('existing-metadata-required', 'Read-only inspection cannot create or migrate metadata.');
  }
}

function createService(stateDir, databasePath, capabilities, migrationHooks, readOnly = false) {
  const normalizedCapabilities = normalizeCapabilities(capabilities);
  const resolvedStateDir = stateDir ?? path.resolve(databasePath, '..', '..', '..');
  const opened = readOnly ? openReadOnlyCore(resolvedStateDir, databasePath) : openCore(resolvedStateDir, databasePath, migrationHooks);
  const operating = evaluateOperatingMode({ core: opened.core, capabilities: normalizedCapabilities });
  let database = opened.database;
  let closed = false;
  let projectionService;

  const service = {
    databasePath: opened.databasePath,
    getOperatingStatus() {
      return {
        mode: operating.mode,
        schemaVersion: operating.schemaVersion,
        diagnostics: operating.diagnostics.map((item) => ({ ...item })),
        unavailableCapabilities: [...operating.unavailableCapabilities]
      };
    },
    verifyRollbackSnapshot(input) {
      if (closed) throw new CommandCenterMetadataError('service-closed', 'The Command Center metadata service is closed.');
      try {
        return verifyRollbackMaterial(resolvedStateDir, input || {}, opened.databasePath);
      } catch (error) {
        if (error instanceof RecoveryMaterialError) throw new CommandCenterMetadataError(error.code, error.message, { mode: operating.mode, cause: error });
        throw error;
      }
    },
    close() {
      if (closed) return;
      closed = true;
      projectionService?.close();
      closeQuietly(database);
      database = undefined;
    }
  };

  function assertOpen() {
    if (closed) throw new CommandCenterMetadataError('service-closed', 'The Command Center metadata service is closed.');
    if (!database) throw new CommandCenterMetadataError('recovery-only', 'Command Center metadata is recovery-only.', { mode: 'recovery-only' });
  }

  function assertMutation(capability = null) {
    if (closed) throw new CommandCenterMetadataError('service-closed', 'The Command Center metadata service is closed.');
    if (readOnly) throw new CommandCenterMetadataError('read-only', 'Read-only metadata cannot accept mutations.');
    if (operating.mode === 'recovery-only') throw new CommandCenterMetadataError('recovery-only', 'Command Center metadata is recovery-only; mutations are blocked.', { mode: operating.mode });
    if (capability && normalizedCapabilities[capability]?.available === false) throw new CommandCenterMetadataError('capability-unavailable', `${capability} capability is unavailable; this mutation is blocked.`, { mode: operating.mode, capability });
    if (!database) throw new CommandCenterMetadataError('storage-unavailable', 'Command Center metadata storage is unavailable.', { mode: operating.mode });
  }

  function readOne(sql, values, mapper) {
    assertOpen();
    return mapper(database.prepare(sql).get(...values));
  }

  // Retain only each fixed statement. Every read still checks service
  // lifetime and resolves its row against the current SQLite snapshot.
  function referenceReader(sql, mapper) {
    let statement;
    return referenceId => {
      const id = requiredString(referenceId, 'referenceId');
      assertOpen();
      statement ??= database.prepare(sql);
      return mapper(statement.get(id)) || null;
    };
  }

  function readMany(sql, values, mapper) {
    assertOpen();
    return database.prepare(sql).all(...values).map(mapper);
  }

  const inspect = operation => { assertOpen(); return operation(database); };

  service.readProjectionSnapshot = () => {
    assertOpen();
    const unavailableProjectionCapability = ['notes', 'sessions', 'scheduler'].find((capability) => normalizedCapabilities[capability]?.available !== true);
    if (operating.mode === 'recovery-only' || unavailableProjectionCapability) throw new CommandCenterMetadataError('metadata-not-ready', 'Command Center metadata is not ready for projection.', { mode: operating.mode, capability: unavailableProjectionCapability ?? null });
      database.exec('BEGIN');
      try {
        const snapshot = {
        topics: database.prepare("SELECT topic_id AS topicId, para_category AS paraCategory, lifecycle, created_at AS createdAt, updated_at AS updatedAt FROM topics WHERE lifecycle = 'active' ORDER BY topic_id").all(),
        sourceReferences: database.prepare("SELECT reference_id AS referenceId, topic_id AS topicId, source_system AS sourceSystem, source_kind AS sourceKind, external_source_id AS externalSourceId, created_at AS createdAt, updated_at AS updatedAt FROM source_references WHERE topic_id IN (SELECT topic_id FROM topics WHERE lifecycle = 'active') ORDER BY referenceId").all(),
        sourceConventionState: database.prepare("SELECT state.reference_id AS referenceId, state.aspect, state.state, state.updated_at AS updatedAt FROM source_convention_state AS state JOIN source_references AS reference ON reference.reference_id = state.reference_id JOIN topics ON topics.topic_id = reference.topic_id WHERE topics.lifecycle = 'active' ORDER BY state.reference_id, state.aspect").all(),
        presentationPreferences: database.prepare("SELECT preferences.topic_id AS topicId, preferences.display_label AS displayLabel, preferences.sort_order AS sortOrder, preferences.collapsed, preferences.updated_at AS updatedAt FROM presentation_preferences AS preferences JOIN topics ON topics.topic_id = preferences.topic_id WHERE topics.lifecycle = 'active' ORDER BY preferences.topic_id").all().map((row) => ({ ...row, collapsed: row.collapsed === 1 })),
        attentionActivityLinks: database.prepare("SELECT link_id AS linkId, attention_id AS attentionId, activity_id AS activityId, topic_id AS topicId, created_at AS createdAt FROM attention_activity_links WHERE topic_id IS NULL OR topic_id IN (SELECT topic_id FROM topics WHERE lifecycle = 'active') ORDER BY linkId").all(),
        proposalStates: database.prepare("SELECT proposal_id AS proposalId, topic_id AS topicId, state, revision, created_at AS createdAt, updated_at AS updatedAt FROM proposal_states WHERE topic_id IN (SELECT topic_id FROM topics WHERE lifecycle = 'active') ORDER BY proposalId").all(),
        policyVersions: database.prepare('SELECT policy_id AS policyId, version, digest, updated_at AS updatedAt FROM policy_versions ORDER BY policyId').all()
      };
      database.exec('COMMIT');
      return freezeSnapshot(snapshot);
    } catch (error) {
      try { database.exec('ROLLBACK'); } catch { /* preserve the original read failure */ }
      throw error;
    }
  };
  service.readCanonicalProjectionSnapshot = service.readProjectionSnapshot;

  function mutate(capability, operation) {
    assertMutation(capability);
    database.exec('BEGIN IMMEDIATE');
    try {
      const result = operation(database);
      database.exec('COMMIT');
      return result;
    } catch (error) {
      try { database.exec('ROLLBACK'); } catch { /* preserve the original public failure */ }
      throw error;
    }
  }

  function topicInput(input, { partial = false } = {}) {
    const value = objectValue(input, 'topic');
    allowedKeys(value, ['topicId', 'name', 'paraCategory', 'lifecycle', 'revision', 'expectedRevision', 'activatedAt', 'createdAt', 'updatedAt'], 'topic');
    const result = {};
    if (!partial || value.topicId !== undefined) result.topicId = requiredString(value.topicId, 'topicId');
    if (!partial || value.paraCategory !== undefined) result.paraCategory = enumValue(value.paraCategory, paraCategories, 'paraCategory');
    if (!partial || value.lifecycle !== undefined) result.lifecycle = enumValue(value.lifecycle, topicLifecycles, 'lifecycle');
    if (!partial || value.name !== undefined) result.name = requiredString(value.name ?? value.topicId, 'name');
    if (value.revision !== undefined) result.revision = integerValue(value.revision, 'revision', { minimum: 0 });
    if (value.expectedRevision !== undefined) result.expectedRevision = integerValue(value.expectedRevision, 'expectedRevision', { minimum: 0 });
    if (value.activatedAt !== undefined) result.activatedAt = value.activatedAt === null ? null : timestamp(value.activatedAt, 'activatedAt');
    if (value.createdAt !== undefined) result.createdAt = timestamp(value.createdAt, 'createdAt');
    if (value.updatedAt !== undefined) result.updatedAt = timestamp(value.updatedAt, 'updatedAt');
    return result;
  }

  service.createTopic = (input) => {
    const value = topicInput(input);
    const now = timestamp(undefined, 'createdAt');
    return mutate(null, (db) => {
      const createdAt = value.createdAt ?? now;
      db.prepare('INSERT INTO topics (topic_id, para_category, lifecycle, revision, name, activated_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(value.topicId, value.paraCategory, value.lifecycle, value.revision ?? 0, value.name, value.activatedAt ?? (value.lifecycle === 'active' ? createdAt : null), createdAt, value.updatedAt ?? createdAt);
      return mapTopic(db.prepare('SELECT * FROM topics WHERE topic_id = ?').get(value.topicId));
    });
  };

  service.updateTopic = (input) => {
    const value = topicInput(input, { partial: true });
    if (!value.topicId) throw new CommandCenterMetadataError('invalid-value', 'topicId is required');
    if (!value.paraCategory && !value.lifecycle && value.activatedAt === undefined) throw new CommandCenterMetadataError('invalid-value', 'topic classification update is empty');
    const updatedAt = value.updatedAt ?? timestamp(undefined, 'updatedAt');
    return mutate(null, (db) => {
      const current = db.prepare('SELECT * FROM topics WHERE topic_id = ?').get(value.topicId);
      if (!current) throw new CommandCenterMetadataError('not-found', 'Topic was not found.');
      if (value.expectedRevision !== undefined && value.expectedRevision !== current.revision) throw new CommandCenterMetadataError('conflict', 'Topic revision is stale.');
      const activatedAt = current.activated_at ?? value.activatedAt ?? (value.lifecycle === 'active' ? updatedAt : null);
      db.prepare('UPDATE topics SET para_category = ?, lifecycle = ?, activated_at = ?, revision = revision + 1, updated_at = ? WHERE topic_id = ?').run(value.paraCategory ?? current.para_category, value.lifecycle ?? current.lifecycle, activatedAt, updatedAt, value.topicId);
      return mapTopic(db.prepare('SELECT * FROM topics WHERE topic_id = ?').get(value.topicId));
    });
  };

  service.getTopic = (topicId) => readOne('SELECT * FROM topics WHERE topic_id = ?', [requiredString(topicId, 'topicId')], mapTopic) || null;
  service.listTopics = () => readMany('SELECT * FROM topics ORDER BY topic_id', [], mapTopic);
  service.listUsableTopics = () => readMany("SELECT * FROM topics WHERE lifecycle = 'active' ORDER BY topic_id", [], mapTopic);
  service.getTopicName = (topicId) => service.getTopic(topicId)?.name ?? null;
  service.setTopicName = ({ topicId, name, expectedRevision, updatedAt } = {}) => mutate(null, (db) => {
    const current = db.prepare('SELECT * FROM topics WHERE topic_id = ?').get(requiredString(topicId, 'topicId'));
    if (!current) throw new CommandCenterMetadataError('not-found', 'Topic was not found.');
    if (current.revision !== integerValue(expectedRevision, 'expectedRevision', { minimum: 0 })) throw new CommandCenterMetadataError('conflict', 'Topic revision is stale.');
    db.prepare('UPDATE topics SET name = ?, revision = revision + 1, updated_at = ? WHERE topic_id = ?').run(requiredString(name, 'name'), timestamp(updatedAt, 'updatedAt'), topicId);
    return mapTopic(db.prepare('SELECT * FROM topics WHERE topic_id = ?').get(topicId));
  });
  service.deleteTopic = (topicId) => {
    requiredString(topicId, 'topicId');
    return mutate(null, (db) => {
      if (db.prepare('SELECT intent_json FROM topic_operations WHERE topic_id=?').all(topicId).some(row => jsonValue(row.intent_json, {}).primaryMode === CONDITIONAL_PRIMARY_MODE)) throw new CommandCenterMetadataError('provisioning-owner-required', 'Conditional provisioning evidence cannot be removed by legacy cleanup.');
      const topic = db.prepare('SELECT activated_at FROM topics WHERE topic_id = ?').get(topicId);
      if (topic?.activated_at) throw new CommandCenterMetadataError('unsupported-operation', 'An activated Topic cannot be permanently deleted.');
      if (db.prepare('SELECT 1 FROM source_references WHERE topic_id = ? LIMIT 1').get(topicId)) {
        throw new CommandCenterMetadataError('dependent-record', 'Topic is still referenced by a Source Reference.');
      }
      return db.prepare('DELETE FROM topics WHERE topic_id = ?').run(topicId).changes > 0;
    });
  };

  function capabilityForSourceSystem(sourceSystem) {
    if (sourceSystem === 'obsidian') return 'notes';
    if (sourceSystem === 'openclaw') return 'sessions';
    if (sourceSystem === 'scheduler') return 'scheduler';
    return null;
  }

  function mutateCapabilityInsideTransaction(sourceSystem) {
    const capability = capabilityForSourceSystem(sourceSystem);
    if (capability && normalizedCapabilities[capability]?.available === false) throw new CommandCenterMetadataError('capability-unavailable', `${capability} capability is unavailable; this mutation is blocked.`, { mode: operating.mode, capability });
  }

  function referenceInput(input) {
    const value = objectValue(input, 'source reference');
    allowedKeys(value, ['version', 'referenceId', 'topicId', 'sourceSystem', 'sourceKind', 'externalSourceId', 'observedRevision', 'createdAt', 'updatedAt'], 'source reference');
    if (value.version !== 1) throw new CommandCenterMetadataError('unsupported-version', 'Source Reference version must be 1.');
    if (value.observedRevision !== undefined && value.observedRevision !== null && !isNonBlankString(value.observedRevision)) throw new CommandCenterMetadataError('invalid-value', 'observedRevision must be a non-blank string or null');
    return {
      referenceId: requiredString(value.referenceId, 'referenceId'),
      topicId: requiredString(value.topicId, 'topicId'),
      sourceSystem: requiredString(value.sourceSystem, 'sourceSystem'),
      sourceKind: requiredString(value.sourceKind, 'sourceKind'),
      externalSourceId: requiredString(value.externalSourceId, 'externalSourceId'),
      observedRevision: value.observedRevision ?? null,
      createdAt: value.createdAt === undefined ? undefined : timestamp(value.createdAt, 'createdAt'),
      updatedAt: value.updatedAt === undefined ? undefined : timestamp(value.updatedAt, 'updatedAt')
    };
  }

  function insertSourceReference(db, value, now) {
    const topic = db.prepare('SELECT 1 FROM topics WHERE topic_id = ?').get(value.topicId);
    if (!topic) throw new CommandCenterMetadataError('not-found', 'Topic was not found.');
    if (value.sourceSystem === 'openclaw' && value.sourceKind === 'session') {
      const owner = db.prepare(`SELECT reference.reference_id FROM source_references AS reference LEFT JOIN source_locators AS locator ON locator.reference_id = reference.reference_id
        WHERE reference.source_system = 'openclaw' AND reference.source_kind = 'session' AND locator.locator = ? LIMIT 1`).get(value.externalSourceId);
      if (owner) throw new CommandCenterMetadataError('conflict', 'Session identity is already owned by another Source Reference locator.');
    }
    db.prepare('INSERT INTO source_references (reference_id, topic_id, source_system, source_kind, external_source_id, last_observed_revision, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(value.referenceId, value.topicId, value.sourceSystem, value.sourceKind, value.externalSourceId, value.observedRevision, value.createdAt ?? now, value.updatedAt ?? value.createdAt ?? now);
    return mapSourceReference(db.prepare('SELECT * FROM source_references WHERE reference_id = ?').get(value.referenceId));
  }

  service.createSourceReference = (input) => {
    const value = referenceInput(input);
    return mutate(capabilityForSourceSystem(value.sourceSystem), (db) => insertSourceReference(db, value, timestamp(undefined, 'createdAt')));
  };

  service.observeSourceReferences = (inputs = []) => {
    if (!Array.isArray(inputs)) throw new CommandCenterMetadataError('invalid-value', 'Source Reference observations must be an array.');
    const values = inputs.map(referenceInput);
    return mutate(null, (db) => {
      const now = timestamp(undefined, 'updatedAt');
      // A catalogue observation can contain thousands of Notes. Compile each
      // statement once for the transaction instead of recompiling the same
      // lookup/update/insert statements for every Source Reference.
      const findReference = db.prepare('SELECT * FROM source_references WHERE reference_id = ?');
      const findTopic = db.prepare('SELECT 1 FROM topics WHERE topic_id = ?');
      const findSessionOwner = db.prepare(`SELECT reference.reference_id FROM source_references AS reference LEFT JOIN source_locators AS locator ON locator.reference_id = reference.reference_id
        WHERE reference.source_system = 'openclaw' AND reference.source_kind = 'session' AND locator.locator = ? LIMIT 1`);
      const insertReference = db.prepare('INSERT INTO source_references (reference_id, topic_id, source_system, source_kind, external_source_id, last_observed_revision, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
      const updateReference = db.prepare('UPDATE source_references SET last_observed_revision = ?, updated_at = ? WHERE reference_id = ?');
      return values.map((value) => {
        const current = findReference.get(value.referenceId);
        if (!current) {
          mutateCapabilityInsideTransaction(value.sourceSystem);
          if (!findTopic.get(value.topicId)) throw new CommandCenterMetadataError('not-found', 'Topic was not found.');
          if (value.sourceSystem === 'openclaw' && value.sourceKind === 'session' && findSessionOwner.get(value.externalSourceId)) throw new CommandCenterMetadataError('conflict', 'Session identity is already owned by another Source Reference locator.');
          insertReference.run(value.referenceId, value.topicId, value.sourceSystem, value.sourceKind, value.externalSourceId, value.observedRevision, value.createdAt ?? now, value.updatedAt ?? value.createdAt ?? now);
          return mapSourceReference(findReference.get(value.referenceId));
        }
        for (const [field, column] of [['topicId', 'topic_id'], ['sourceSystem', 'source_system'], ['sourceKind', 'source_kind'], ['externalSourceId', 'external_source_id']]) {
          if (value[field] !== current[column]) throw new CommandCenterMetadataError('identity-change', 'Source Reference identity is immutable.');
        }
        mutateCapabilityInsideTransaction(current.source_system);
        updateReference.run(value.observedRevision, value.updatedAt ?? now, value.referenceId);
        return mapSourceReference(findReference.get(value.referenceId));
      });
    });
  };

  service.createMigrationTopicBinding = ({ topic: topicInputValue, reference: referenceInputValue, locator: locatorInput } = {}) => {
    const topic = topicInput(topicInputValue);
    const reference = referenceInput(referenceInputValue);
    if (topic.lifecycle !== 'provisioning' || reference.topicId !== topic.topicId || reference.sourceSystem !== 'obsidian' || reference.sourceKind !== 'note_folder') throw new CommandCenterMetadataError('invalid-value', 'Migration Topic bootstrap requires its exact provisioning Note Folder binding.');
    const locator = objectValue(locatorInput, 'Migration Note Folder locator');
    allowedKeys(locator, ['locator', 'ownership', 'observedRevision'], 'Migration Note Folder locator');
    if (locator.locator !== reference.externalSourceId || locator.ownership !== 'external' || !isNoteFolderIdentity(locator.observedRevision)) throw new CommandCenterMetadataError('invalid-value', 'Migration Note Folder requires its exact enrolled identity.');
    return mutate('notes', (db) => {
      const owner = db.prepare("SELECT reference.reference_id FROM source_references AS reference LEFT JOIN source_locators AS locator ON locator.reference_id = reference.reference_id WHERE reference.source_system = 'obsidian' AND reference.source_kind = 'note_folder' AND (reference.external_source_id = ? OR locator.locator = ?)").get(locator.locator, locator.locator);
      if (owner) throw new CommandCenterMetadataError('conflict', 'The mapped Note Folder already belongs to another binding.');
      const now = topic.createdAt ?? timestamp(undefined, 'createdAt');
      db.prepare('INSERT INTO topics (topic_id, para_category, lifecycle, revision, name, activated_at, created_at, updated_at) VALUES (?, ?, ?, 0, ?, NULL, ?, ?)').run(topic.topicId, topic.paraCategory, topic.lifecycle, topic.name, now, topic.updatedAt ?? now);
      const boundReference = insertSourceReference(db, reference, now);
      db.prepare('INSERT INTO source_locators (reference_id, locator, locator_version, ownership, observed_revision, updated_at) VALUES (?, ?, 1, ?, ?, ?)').run(reference.referenceId, locator.locator, locator.ownership, locator.observedRevision, now);
      return Object.freeze({ topic: mapTopic(db.prepare('SELECT * FROM topics WHERE topic_id = ?').get(topic.topicId)), reference: boundReference, locator: mapLocator(db.prepare('SELECT * FROM source_locators WHERE reference_id = ?').get(reference.referenceId)) });
    });
  };

  service.updateSourceReference = (input) => {
    const value = objectValue(input, 'source reference update');
    allowedKeys(value, ['version', 'referenceId', 'topicId', 'sourceSystem', 'sourceKind', 'externalSourceId', 'observedRevision', 'createdAt', 'updatedAt'], 'source reference update');
    if (value.version !== 1) throw new CommandCenterMetadataError('unsupported-version', 'Source Reference version must be 1.');
    const referenceId = requiredString(value.referenceId, 'referenceId');
    if (value.observedRevision !== undefined && value.observedRevision !== null && !isNonBlankString(value.observedRevision)) throw new CommandCenterMetadataError('invalid-value', 'observedRevision must be a non-blank string or null');
    return mutate(null, (db) => {
      const current = db.prepare('SELECT * FROM source_references WHERE reference_id = ?').get(referenceId);
      if (!current) throw new CommandCenterMetadataError('not-found', 'Source Reference was not found.');
      for (const [field, column] of [['topicId', 'topic_id'], ['sourceSystem', 'source_system'], ['sourceKind', 'source_kind'], ['externalSourceId', 'external_source_id']]) {
        if (value[field] !== undefined && value[field] !== current[column]) throw new CommandCenterMetadataError('identity-change', 'Source Reference identity is immutable.');
      }
      mutateCapabilityInsideTransaction(current.source_system);
      const updatedAt = timestamp(undefined, 'updatedAt');
      db.prepare('UPDATE source_references SET last_observed_revision = ?, updated_at = ? WHERE reference_id = ?').run(value.observedRevision === undefined ? current.last_observed_revision : value.observedRevision, updatedAt, referenceId);
      return mapSourceReference(db.prepare('SELECT * FROM source_references WHERE reference_id = ?').get(referenceId));
    });
  };

  service.observeSourceReference = ({ referenceId, observedRevision, updatedAt } = {}) => {
    requiredString(referenceId, 'referenceId');
    if (observedRevision !== null && !isNonBlankString(observedRevision)) throw new CommandCenterMetadataError('invalid-value', 'observedRevision must be a non-blank string or null');
    return mutate(null, (db) => {
      const current = db.prepare('SELECT * FROM source_references WHERE reference_id = ?').get(referenceId);
      if (!current) throw new CommandCenterMetadataError('not-found', 'Source Reference was not found.');
      db.prepare('UPDATE source_references SET last_observed_revision = ?, updated_at = ? WHERE reference_id = ?').run(observedRevision, timestamp(updatedAt, 'updatedAt'), referenceId);
      return mapSourceReference(db.prepare('SELECT * FROM source_references WHERE reference_id = ?').get(referenceId));
    });
  };

  service.deleteSourceReference = (referenceId) => {
    requiredString(referenceId, 'referenceId');
    return mutate(null, (db) => {
      const current = db.prepare('SELECT * FROM source_references WHERE reference_id = ?').get(referenceId);
      if (!current) throw new CommandCenterMetadataError('not-found', 'Source Reference was not found.');
      throw new CommandCenterMetadataError('unsupported-operation', 'A durable Source Reference cannot be deleted directly; only an exact unactivated Provisioning rollback may remove it.');
    });
  };

  service.deleteProvisioningSourceReference = (input = {}) => {
    const value = objectValue(input, 'Provisioning Source Reference deletion');
    allowedKeys(value, ['referenceId', 'topicId', 'expectedTopicRevision', 'provisioningOperationId'], 'Provisioning Source Reference deletion');
    const referenceId = requiredString(value.referenceId, 'referenceId');
    const topicId = requiredString(value.topicId, 'topicId');
    const expectedTopicRevision = integerValue(value.expectedTopicRevision, 'expectedTopicRevision', { minimum: 0 });
    const provisioningOperationId = requiredString(value.provisioningOperationId, 'provisioningOperationId');
    return mutate(null, (db) => {
      const topic = db.prepare('SELECT * FROM topics WHERE topic_id = ?').get(topicId);
      if (!topic) throw new CommandCenterMetadataError('not-found', 'Topic was not found.');
      if (topic.lifecycle !== 'provisioning' || topic.activated_at !== null) throw new CommandCenterMetadataError('unsupported-operation', 'Only an unactivated Provisioning Topic may remove a Source Reference.');
      if (topic.revision !== expectedTopicRevision) throw new CommandCenterMetadataError('conflict', 'Topic revision is stale.');
      const operation = db.prepare('SELECT * FROM topic_operations WHERE logical_operation_id = ?').get(provisioningOperationId);
      if (operation && jsonValue(operation.intent_json, {}).primaryMode === CONDITIONAL_PRIMARY_MODE) throw new CommandCenterMetadataError('provisioning-owner-required', 'Conditional provisioning evidence cannot be removed by legacy cleanup.');
      if (!operation || operation.topic_id !== topicId || operation.operation_kind !== 'topics.create' || operation.state === 'applied') throw new CommandCenterMetadataError('conflict', 'The exact durable Provisioning operation does not authorize Source Reference cleanup.');
      const current = db.prepare('SELECT * FROM source_references WHERE reference_id = ?').get(referenceId);
      if (!current || current.topic_id !== topicId) throw new CommandCenterMetadataError('conflict', 'The Source Reference is not owned by the exact Provisioning Topic.');
      mutateCapabilityInsideTransaction(current.source_system);
      db.prepare('DELETE FROM source_references WHERE reference_id = ?').run(referenceId);
      return true;
    });
  };

  service.getSourceReference = referenceReader('SELECT * FROM source_references WHERE reference_id = ?', mapSourceReference);
  service.listSourceReferences = (topicId = undefined, filter = undefined) => {
    if (filter !== undefined) {
      allowedKeys(objectValue(filter, 'source filter'), ['sourceSystem', 'sourceKind'], 'source filter');
      return readMany('SELECT * FROM source_references WHERE topic_id = ? AND source_system = ? AND source_kind = ? ORDER BY reference_id',
        [requiredString(topicId, 'topicId'), requiredString(filter.sourceSystem, 'sourceSystem'), requiredString(filter.sourceKind, 'sourceKind')], mapSourceReference);
    }
    return topicId === undefined
      ? readMany('SELECT * FROM source_references ORDER BY reference_id', [], mapSourceReference)
      : readMany('SELECT * FROM source_references WHERE topic_id = ? ORDER BY reference_id', [requiredString(topicId, 'topicId')], mapSourceReference);
  };

  service.setSourceConventionState = (input) => {
    const value = objectValue(input, 'convention state');
    allowedKeys(value, ['referenceId', 'aspect', 'state', 'expectedValue', 'updatedAt'], 'convention state');
    const referenceId = requiredString(value.referenceId, 'referenceId');
    const aspect = enumValue(value.aspect, conventionAspects, 'aspect');
    const state = enumValue(value.state, conventionStates, 'state');
    return mutate(null, (db) => {
      const reference = db.prepare('SELECT source_system FROM source_references WHERE reference_id = ?').get(referenceId);
      if (!reference) throw new CommandCenterMetadataError('not-found', 'Source Reference was not found.');
      mutateCapabilityInsideTransaction(reference.source_system);
      const updatedAt = timestamp(value.updatedAt, 'updatedAt');
      db.prepare('INSERT INTO source_convention_state (reference_id, aspect, state, expected_value, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(reference_id, aspect) DO UPDATE SET state = excluded.state, expected_value = excluded.expected_value, updated_at = excluded.updated_at').run(referenceId, aspect, state, value.expectedValue ?? null, updatedAt);
      return mapConvention(db.prepare('SELECT * FROM source_convention_state WHERE reference_id = ? AND aspect = ?').get(referenceId, aspect));
    });
  };

  service.getSourceConventionState = (referenceId) => readMany('SELECT * FROM source_convention_state WHERE reference_id = ? ORDER BY aspect', [requiredString(referenceId, 'referenceId')], mapConvention);

  service.setPresentationPreferences = (input) => {
    const value = objectValue(input, 'presentation preferences');
    allowedKeys(value, ['topicId', 'displayLabel', 'sortOrder', 'collapsed', 'updatedAt'], 'presentation preferences');
    const topicId = requiredString(value.topicId, 'topicId');
    const displayLabel = optionalString(value.displayLabel, 'displayLabel');
    const sortOrder = integerValue(value.sortOrder ?? 0, 'sortOrder');
    const collapsed = booleanValue(value.collapsed ?? false, 'collapsed');
    const updatedAt = timestamp(value.updatedAt, 'updatedAt');
    return mutate(null, (db) => {
      if (!db.prepare('SELECT 1 FROM topics WHERE topic_id = ?').get(topicId)) throw new CommandCenterMetadataError('not-found', 'Topic was not found.');
      db.prepare('INSERT INTO presentation_preferences (topic_id, display_label, sort_order, collapsed, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(topic_id) DO UPDATE SET display_label = excluded.display_label, sort_order = excluded.sort_order, collapsed = excluded.collapsed, updated_at = excluded.updated_at').run(topicId, displayLabel, sortOrder, collapsed ? 1 : 0, updatedAt);
      return mapPreferences(db.prepare('SELECT * FROM presentation_preferences WHERE topic_id = ?').get(topicId));
    });
  };

  service.getPresentationPreferences = (topicId) => readOne('SELECT * FROM presentation_preferences WHERE topic_id = ?', [requiredString(topicId, 'topicId')], mapPreferences) || null;

  service.linkAttentionActivity = (input) => {
    const value = objectValue(input, 'Attention/Activity link');
    allowedKeys(value, ['linkId', 'attentionId', 'activityId', 'topicId', 'createdAt'], 'Attention/Activity link');
    const linkId = requiredString(value.linkId, 'linkId');
    const attentionId = requiredString(value.attentionId, 'attentionId');
    const activityId = requiredString(value.activityId, 'activityId');
    const topicId = value.topicId === undefined ? null : requiredString(value.topicId, 'topicId');
    const createdAt = timestamp(value.createdAt, 'createdAt');
    return mutate(null, (db) => {
      if (topicId !== null && !db.prepare('SELECT 1 FROM topics WHERE topic_id = ?').get(topicId)) throw new CommandCenterMetadataError('not-found', 'Topic was not found.');
      db.prepare('INSERT INTO attention_activity_links (link_id, attention_id, activity_id, topic_id, created_at) VALUES (?, ?, ?, ?, ?)').run(linkId, attentionId, activityId, topicId, createdAt);
      return mapLink(db.prepare('SELECT * FROM attention_activity_links WHERE link_id = ?').get(linkId));
    });
  };

  service.getAttentionActivityLink = (linkId) => readOne('SELECT * FROM attention_activity_links WHERE link_id = ?', [requiredString(linkId, 'linkId')], mapLink) || null;
  service.listAttentionActivityLinks = () => readMany('SELECT * FROM attention_activity_links ORDER BY link_id', [], mapLink);
  service.deleteAttentionActivityLink = (linkId) => {
    requiredString(linkId, 'linkId');
    return mutate(null, (db) => {
      const result = db.prepare('DELETE FROM attention_activity_links WHERE link_id = ?').run(linkId);
      return result.changes > 0;
    });
  };

  service.setProposalState = (input) => {
    const value = objectValue(input, 'proposal state');
    allowedKeys(value, ['proposalId', 'topicId', 'state', 'revision', 'createdAt', 'updatedAt'], 'proposal state');
    const proposalId = requiredString(value.proposalId, 'proposalId');
    const topicId = requiredString(value.topicId, 'topicId');
    const state = enumValue(value.state, proposalStates, 'state');
    const revision = integerValue(value.revision ?? 0, 'revision', { minimum: 0 });
    const createdAt = timestamp(value.createdAt, 'createdAt');
    const updatedAt = timestamp(value.updatedAt, 'updatedAt');
    return mutate(null, (db) => {
      if (!db.prepare('SELECT 1 FROM topics WHERE topic_id = ?').get(topicId)) throw new CommandCenterMetadataError('not-found', 'Topic was not found.');
      const existing = db.prepare('SELECT topic_id FROM proposal_states WHERE proposal_id = ?').get(proposalId);
      if (existing && existing.topic_id !== topicId) throw new CommandCenterMetadataError('identity-change', 'Proposal identity is immutable.');
      db.prepare('INSERT INTO proposal_states (proposal_id, topic_id, state, revision, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(proposal_id) DO UPDATE SET topic_id = excluded.topic_id, state = excluded.state, revision = excluded.revision, updated_at = excluded.updated_at').run(proposalId, topicId, state, revision, createdAt, updatedAt);
      return mapProposal(db.prepare('SELECT * FROM proposal_states WHERE proposal_id = ?').get(proposalId));
    });
  };

  service.getProposalState = (proposalId) => readOne('SELECT * FROM proposal_states WHERE proposal_id = ?', [requiredString(proposalId, 'proposalId')], mapProposal) || null;
  service.listProposalStates = () => readMany('SELECT * FROM proposal_states ORDER BY proposal_id', [], mapProposal);

  service.setPolicyVersion = (input) => {
    const value = objectValue(input, 'policy version');
    allowedKeys(value, ['policyId', 'version', 'digest', 'updatedAt'], 'policy version');
    const policyId = requiredString(value.policyId, 'policyId');
    const version = requiredString(value.version, 'version');
    const digest = requiredString(value.digest, 'digest');
    const updatedAt = timestamp(value.updatedAt, 'updatedAt');
    return mutate(null, (db) => {
      db.prepare('INSERT INTO policy_versions (policy_id, version, digest, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(policy_id) DO UPDATE SET version = excluded.version, digest = excluded.digest, updated_at = excluded.updated_at').run(policyId, version, digest, updatedAt);
      return mapPolicy(db.prepare('SELECT * FROM policy_versions WHERE policy_id = ?').get(policyId));
    });
  };

  service.getPolicyVersion = (policyId) => readOne('SELECT * FROM policy_versions WHERE policy_id = ?', [requiredString(policyId, 'policyId')], mapPolicy) || null;
  service.listPolicyVersions = () => readMany('SELECT * FROM policy_versions ORDER BY policy_id', [], mapPolicy);

  service.setProjectionBookkeeping = (input) => {
    const value = objectValue(input, 'projection bookkeeping');
    allowedKeys(value, ['projectionId', 'sourceRevision', 'inputDigest', 'updatedAt'], 'projection bookkeeping');
    const projectionId = requiredString(value.projectionId, 'projectionId');
    const sourceRevision = requiredString(value.sourceRevision, 'sourceRevision');
    const inputDigest = requiredString(value.inputDigest, 'inputDigest');
    if (projectionId === commandCenterProjectionId && !sha256DigestPattern.test(inputDigest)) {
      throw new CommandCenterMetadataError('invalid-value', 'Command Center projection inputDigest must be sha256:<64 lowercase hex>.');
    }
    const updatedAt = timestamp(value.updatedAt, 'updatedAt');
    return mutate(null, (db) => {
      db.prepare('INSERT INTO projection_bookkeeping (projection_id, source_revision, input_digest, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(projection_id) DO UPDATE SET source_revision = excluded.source_revision, input_digest = excluded.input_digest, updated_at = excluded.updated_at').run(projectionId, sourceRevision, inputDigest, updatedAt);
      return mapProjection(db.prepare('SELECT * FROM projection_bookkeeping WHERE projection_id = ?').get(projectionId));
    });
  };

  service.setProjectionBookkeepingBatch = (inputs) => {
    if (!Array.isArray(inputs) || inputs.length === 0) throw new CommandCenterMetadataError('invalid-value', 'Projection bookkeeping batch must be a non-empty array.');
    const rows = inputs.map((input) => {
      const value = objectValue(input, 'projection bookkeeping');
      allowedKeys(value, ['projectionId', 'sourceRevision', 'inputDigest', 'updatedAt'], 'projection bookkeeping');
      return {
        projectionId: requiredString(value.projectionId, 'projectionId'),
        sourceRevision: requiredString(value.sourceRevision, 'sourceRevision'),
        inputDigest: requiredString(value.inputDigest, 'inputDigest'),
        updatedAt: timestamp(value.updatedAt, 'updatedAt')
      };
    });
    if (new Set(rows.map(({ projectionId }) => projectionId)).size !== rows.length) throw new CommandCenterMetadataError('invalid-value', 'Projection bookkeeping batch contains duplicate projection IDs.');
    return mutate(null, (db) => {
      const statement = db.prepare('INSERT INTO projection_bookkeeping (projection_id, source_revision, input_digest, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(projection_id) DO UPDATE SET source_revision = excluded.source_revision, input_digest = excluded.input_digest, updated_at = excluded.updated_at');
      for (const row of rows) statement.run(row.projectionId, row.sourceRevision, row.inputDigest, row.updatedAt);
      return rows.map(({ projectionId }) => mapProjection(db.prepare('SELECT * FROM projection_bookkeeping WHERE projection_id = ?').get(projectionId)));
    });
  };

  service.getProjectionBookkeeping = (projectionId) => readOne('SELECT * FROM projection_bookkeeping WHERE projection_id = ?', [requiredString(projectionId, 'projectionId')], mapProjection) || null;
  // Serialize core filesystem publication and recovery with the checkpoint commit.
  service.withCoreProjectionPublication = (operation) => mutate(null, (db) => operation({
    checkpoint: () => mapProjection(db.prepare('SELECT * FROM projection_bookkeeping WHERE projection_id = ?').get(commandCenterProjectionId)) || null,
    commit: ({ sourceRevision, inputDigest, updatedAt }) => {
      if (!isNonBlankString(sourceRevision) || !sha256DigestPattern.test(inputDigest)) throw new CommandCenterMetadataError('invalid-value', 'Core projection bookkeeping is invalid.');
      db.prepare('INSERT INTO projection_bookkeeping (projection_id, source_revision, input_digest, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(projection_id) DO UPDATE SET source_revision = excluded.source_revision, input_digest = excluded.input_digest, updated_at = excluded.updated_at').run(commandCenterProjectionId, sourceRevision, inputDigest, timestamp(updatedAt, 'updatedAt'));
      return mapProjection(db.prepare('SELECT * FROM projection_bookkeeping WHERE projection_id = ?').get(commandCenterProjectionId));
    }
  }));
  service.listProjectionBookkeeping = () => readMany('SELECT * FROM projection_bookkeeping ORDER BY projection_id', [], mapProjection);

  function commitIntakeAccountingOperation(input, db, assignedTopicId, missingNote = false) {
    const value = objectValue(input, 'intake accounting operation');
    allowedKeys(value, ['logicalOperationId', 'intentDigest', 'operationKind', 'state', 'resultStatus', 'resultIdentity', 'observedRevision', 'createdAt'], 'intake accounting operation');
    const logicalOperationId = requiredString(value.logicalOperationId, 'logicalOperationId');
    const intentDigest = requiredString(value.intentDigest, 'intentDigest');
    const operationKind = requiredString(value.operationKind, 'operationKind');
    const match = missingNote ? /^(intake-outcome)\.(email)\.pre-effect\.v1$/u.exec(operationKind)
      : /^(intake-source|intake-outcome)\.(email|chat|note)\.v1$/u.exec(operationKind);
    if (!match) throw new CommandCenterMetadataError('invalid-value', 'Intake accounting operation kind is unsupported.');
    const state = enumValue(value.state, ['applied', 'not-applied', 'unknown'], 'state');
    const resultStatus = requiredString(value.resultStatus, 'resultStatus');
    const resultIdentity = requiredString(value.resultIdentity, 'resultIdentity');
    const observedRevision = requiredString(value.observedRevision, 'observedRevision');
    const createdAt = timestamp(value.createdAt, 'createdAt');
    let result;
    try { result = JSON.parse(resultIdentity); } catch { throw new CommandCenterMetadataError('invalid-value', 'Intake accounting result is invalid.'); }
    if (!result || result.schemaVersion !== 1 || result.sourceKind !== match[2] || result.sourceVersion !== observedRevision) throw new CommandCenterMetadataError('invalid-value', 'Intake accounting result does not match its operation identity.');
    const commit = db => {
      if (result.sourceKind === 'chat') assertAcceptedChatEffect(service, result, match[1] === 'intake-source' ? 'plan' : 'outcome');
      const existing = db.prepare('SELECT * FROM operation_journal WHERE logical_operation_id = ?').get(logicalOperationId);
      if (existing) {
        if (existing.operation_kind !== operationKind || existing.intent_digest !== intentDigest) throw new CommandCenterMetadataError('intent-mismatch', 'Intake accounting identity was reused with a different result.');
        return Object.freeze({ disposition: 'duplicate', operation: mapOperation(existing) });
      }
      if (match[1] === 'intake-outcome' && !missingNote) {
        if (result.status === 'quiet' || result.status === 'unresolved-topic') assertMissingEmailDestination(service, result);
        const plans = db.prepare('SELECT * FROM operation_journal WHERE operation_kind = ? AND observed_revision = ? ORDER BY rowid').all(`intake-source.${result.sourceKind}.v1`, result.sourceVersion)
          .filter(row => { try { const plan = JSON.parse(row.result_identity); return plan.sourceExternalId === result.sourceExternalId; } catch { return false; } });
        if (plans.length !== 1) throw new CommandCenterMetadataError('conflict', 'The exact intake source plan is unavailable.');
        const plan = JSON.parse(plans[0].result_identity);
        const planned = plan.outcomes?.find(item => item.outcomeId === result.outcomeId);
        if (!planned || planned.kind !== result.kind) throw new CommandCenterMetadataError('intent-mismatch', 'The intake outcome does not match its source plan.');
        if (['applied', 'pending-decision'].includes(result.status)) {
          const loop = db.prepare('SELECT * FROM open_loops WHERE loop_id = ?').get(result.loopId);
          const plannedTopicName = plan.acceptedExtraction?.proposedTopic;
          const matchingTopics = typeof plannedTopicName === 'string' ? db.prepare("SELECT topic_id FROM topics WHERE name = ? AND lifecycle = 'active'").all(plannedTopicName) : [];
          const topicMatchesPlan = assignedTopicId === undefined
            ? matchingTopics.length === 1 && matchingTopics[0].topic_id === loop?.topic_id
            : match[2] === 'email' && result.status === 'applied' && loop?.topic_id === assignedTopicId;
          const evidence = db.prepare(`SELECT 1 FROM open_loop_evidence e JOIN source_observations o ON o.observation_id = e.observation_id
            WHERE e.loop_id = ? AND o.source_system = 'command-center-capture' AND o.source_kind = ? AND o.external_source_id = ?
              AND json_extract(o.facts_json, '$.sourceVersion') = ? AND json_extract(o.facts_json, '$.obligationId') = ? LIMIT 1`).get(result.loopId, result.sourceKind, result.sourceExternalId, result.sourceVersion, result.outcomeId);
          if (result.sourceKind === 'chat' && result.status === 'pending-decision') {
            const captureHex = createHash('sha256').update(['command-center.source-capture.v1', 'chat', result.sourceExternalId, result.sourceVersion, result.outcomeId].join('\0')).digest('hex');
            const captureId = `${captureHex.slice(0, 8)}-${captureHex.slice(8, 12)}-4${captureHex.slice(13, 16)}-${(Number.parseInt(captureHex[16], 16) & 3 | 8).toString(16)}${captureHex.slice(17, 20)}-${captureHex.slice(20, 32)}`;
            let captured;
            try { captured = JSON.parse(db.prepare("SELECT result_json FROM open_loop_operations WHERE logical_operation_id = ? AND state = 'applied'").get(captureId)?.result_json ?? 'null'); } catch { captured = null; }
            if (captured?.loop?.loopId !== result.loopId || !['suggested', 'decision-needed', 'uncertain'].includes(captured.loop.state) || captured.observation?.source?.kind !== 'chat' || captured.observation.source.externalId !== result.sourceExternalId || captured.observation.facts?.sourceVersion !== result.sourceVersion || captured.observation.facts?.obligationId !== result.outcomeId || captured.observation.facts?.classification !== 'decision') throw new CommandCenterMetadataError('conflict', 'The accepted Chat decision lacks its original pending capture receipt.');
          }
          if (!loop || !topicMatchesPlan || !evidence || result.status === 'pending-decision' && result.sourceKind !== 'chat' && !['suggested', 'decision-needed', 'uncertain'].includes(loop.state)) throw new CommandCenterMetadataError('conflict', 'The exact intake effect is unavailable.');
        } else if (result.status === 'quiet') {
          const reference = db.prepare(`SELECT reference.*, locator.locator AS current_locator FROM source_references AS reference
            LEFT JOIN source_locators AS locator ON locator.reference_id = reference.reference_id
            WHERE reference.reference_id = ?`).get(result.sourceReferenceId);
          const sourceNoteHex = createHash('sha256').update(['command-center.source-note.v1', result.topicId, result.sourceKind, result.sourceExternalId, result.sourceVersion].join('\0')).digest('hex');
          const sourceNoteOperationId = `${sourceNoteHex.slice(0, 8)}-${sourceNoteHex.slice(8, 12)}-4${sourceNoteHex.slice(13, 16)}-${(Number.parseInt(sourceNoteHex[16], 16) & 3 | 8).toString(16)}${sourceNoteHex.slice(17, 20)}-${sourceNoteHex.slice(20, 32)}`;
          const sourceNote = db.prepare('SELECT * FROM operation_journal WHERE logical_operation_id = ?').get(sourceNoteOperationId);
          const intakeSourceHex = createHash('sha256').update(`command-center:intake-source:${result.sourceKind}:${result.sourceExternalId}:${result.sourceVersion}`).digest('hex');
          const intakeSourceOperationId = `${intakeSourceHex.slice(0, 8)}-${intakeSourceHex.slice(8, 12)}-4${intakeSourceHex.slice(13, 16)}-${(Number.parseInt(intakeSourceHex[16], 16) & 3 | 8).toString(16)}${intakeSourceHex.slice(17, 20)}-${intakeSourceHex.slice(20, 32)}`;
          const intakeSource = db.prepare('SELECT * FROM operation_journal WHERE logical_operation_id = ?').get(intakeSourceOperationId);
          let acceptedPlan;
          try { acceptedPlan = JSON.parse(intakeSource?.result_identity ?? 'null'); } catch { acceptedPlan = null; }
          const plannedTopicName = acceptedPlan?.acceptedExtraction?.proposedTopic;
          const matchingTopics = typeof plannedTopicName === 'string' ? db.prepare("SELECT topic_id FROM topics WHERE name = ? AND lifecycle = 'active'").all(plannedTopicName) : [];
          const topicMatchesPlan = matchingTopics.length === 1 && matchingTopics[0].topic_id === result.topicId;
          const existingNoteEvidence = result.sourceKind === 'note' && result.sourceReferenceId === result.sourceExternalId;
          const createdNoteEvidence = sourceNote?.operation_kind === 'notes.create' && sourceNote.state === 'applied' && sourceNote.result_identity === reference?.external_source_id && sourceNote.observed_revision === result.sourceReferenceVersion;
          const admittedProducerEvidence = intakeSource?.operation_kind === `intake-source.${result.sourceKind}.v1` && intakeSource.state === 'applied' && topicMatchesPlan && acceptedPlan?.retainedNoteRevision === result.sourceReferenceVersion && acceptedPlan?.acceptedExtraction?.notePath === result.sourcePath;
          const normalizedExternalPath = (reference?.current_locator ?? reference?.external_source_id)?.replaceAll('\\', '/').replace(/\/$/, '');
          const normalizedSourcePath = result.sourcePath?.replaceAll('\\', '/').replace(/^\/+/, '');
          const folders = db.prepare(`SELECT COALESCE(locator.locator, reference.external_source_id) AS effective_locator FROM source_references AS reference
            LEFT JOIN source_locators AS locator ON locator.reference_id = reference.reference_id
            WHERE reference.topic_id = ? AND reference.source_kind = 'note_folder'`).all(result.topicId);
          const roots = folders.map(folder => folder.effective_locator).filter(Boolean).map(root => root.replaceAll('\\', '/').replace(/\/$/, ''));
          const relativePaths = [...new Set(roots.filter(root => normalizedExternalPath?.startsWith(`${root}/`)).map(root => normalizedExternalPath.slice(root.length + 1)))];
          const exactPath = folders.length === 1 && relativePaths.length === 1 && relativePaths[0] === normalizedSourcePath;
          if (!reference || reference.topic_id !== result.topicId || !['note', 'document'].includes(reference.source_kind) || reference.last_observed_revision !== result.sourceReferenceVersion || !exactPath || !(existingNoteEvidence || createdNoteEvidence || admittedProducerEvidence)) throw new CommandCenterMetadataError('conflict', 'The exact quiet intake evidence is unavailable.');
        }
      }
      db.prepare(`INSERT INTO operation_journal
        (logical_operation_id, transport_request_id, intent_digest, operation_kind, state, result_status, result_identity, observed_revision, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(logicalOperationId, logicalOperationId, intentDigest, operationKind, state, resultStatus, resultIdentity, observedRevision, createdAt, createdAt);
      return Object.freeze({ disposition: 'recorded', operation: mapOperation(db.prepare('SELECT * FROM operation_journal WHERE logical_operation_id = ?').get(logicalOperationId)) });
    };
    return db ? commit(db) : mutate(null, commit);
  }

  service.commitIntakeAccountingOperation = input => commitIntakeAccountingOperation(input);
  service.recordMissingEmailNote = (admission, proof) => mutate(null, db =>
    commitIntakeAccountingOperation(planMissingEmailNote(service, admission, proof), db, undefined, true));

  service.commitIntakeReceiptOperation = (input) => {
    const value = objectValue(input, 'intake receipt operation');
    allowedKeys(value, ['logicalOperationId', 'transportRequestId', 'intentDigest', 'operationKind', 'state', 'resultStatus', 'resultIdentity', 'observedRevision', 'createdAt', 'updatedAt'], 'intake receipt operation');
    const logicalOperationId = requiredString(value.logicalOperationId, 'logicalOperationId');
    const transportRequestId = requiredString(value.transportRequestId, 'transportRequestId');
    const intentDigest = requiredString(value.intentDigest, 'intentDigest');
    const operationKind = requiredString(value.operationKind, 'operationKind');
    const exactEmail = operationKind === 'exact-intake-receipt.email.v1';
    const match = exactEmail ? [operationKind, 'email'] : /^intake-receipt\.(email|chat|note)\.v1$/u.exec(operationKind);
    if (!match) throw new CommandCenterMetadataError('invalid-value', 'Intake receipt operation kind is unsupported.');
    const state = enumValue(value.state, ['pending', 'applied', 'not-applied'], 'state');
    const resultStatus = requiredString(value.resultStatus, 'resultStatus');
    const resultIdentity = requiredString(value.resultIdentity, 'resultIdentity');
    const observedRevision = requiredString(value.observedRevision, 'observedRevision');
    const createdAt = timestamp(value.createdAt, 'createdAt');
    const updatedAt = timestamp(value.updatedAt, 'updatedAt', createdAt);
    let result;
    try { result = JSON.parse(resultIdentity); } catch { throw new CommandCenterMetadataError('invalid-value', 'Intake receipt result is invalid.'); }
    if (!result || result.schemaVersion !== 1 || result.sourceKind !== match[1] || !observedRevision.startsWith(`${result.runId}:`)) throw new CommandCenterMetadataError('invalid-value', 'Intake receipt result does not match its operation identity.');
    return mutate(null, db => {
      const existing = db.prepare('SELECT rowid, * FROM operation_journal WHERE logical_operation_id = ?').get(logicalOperationId);
      if (existing && (existing.operation_kind !== operationKind || existing.intent_digest !== intentDigest)) throw new CommandCenterMetadataError('intent-mismatch', 'Intake receipt identity was reused with a different run.');
      if (!existing) {
        db.prepare(`INSERT INTO operation_journal
          (logical_operation_id, transport_request_id, intent_digest, operation_kind, state, result_status, result_identity, observed_revision, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(logicalOperationId, transportRequestId, intentDigest, operationKind, state, resultStatus, resultIdentity, observedRevision, createdAt, updatedAt);
        return Object.freeze({ disposition: 'recorded', operation: mapOperation(db.prepare('SELECT * FROM operation_journal WHERE logical_operation_id = ?').get(logicalOperationId)) });
      }
      const latest = db.prepare('SELECT rowid FROM operation_journal WHERE operation_kind = ? ORDER BY rowid DESC LIMIT 1').get(operationKind);
      if (existing.result_status !== 'pending') {
        if (state === 'pending' || existing.result_identity === resultIdentity) return Object.freeze({ disposition: 'duplicate', operation: mapOperation(existing) });
        throw new CommandCenterMetadataError('intent-mismatch', 'A terminal intake receipt cannot be replaced by a different result.');
      }
      if (!exactEmail && state !== 'pending' && latest?.rowid !== existing.rowid) {
        db.prepare("UPDATE operation_journal SET state = 'not-applied', result_status = 'superseded', updated_at = ? WHERE logical_operation_id = ?").run(updatedAt, logicalOperationId);
        return Object.freeze({ disposition: 'superseded', operation: mapOperation(db.prepare('SELECT * FROM operation_journal WHERE logical_operation_id = ?').get(logicalOperationId)) });
      }
      db.prepare(`UPDATE operation_journal SET transport_request_id = ?, state = ?, result_status = ?, result_identity = ?, observed_revision = ?, updated_at = ?
        WHERE logical_operation_id = ?`).run(transportRequestId, state, resultStatus, resultIdentity, observedRevision, updatedAt, logicalOperationId);
      return Object.freeze({ disposition: 'updated', operation: mapOperation(db.prepare('SELECT * FROM operation_journal WHERE logical_operation_id = ?').get(logicalOperationId)) });
    });
  };

  service.commitEmailReaderRefreshOperation = input => {
    const value = objectValue(input, 'email reader refresh operation');
    allowedKeys(value, ['logicalOperationId', 'intentDigest', 'operationKind', 'state', 'resultStatus', 'resultIdentity', 'observedRevision', 'createdAt', 'updatedAt', 'readerPlan'], 'email reader refresh operation');
    const logicalOperationId = requiredString(value.logicalOperationId, 'logicalOperationId');
    const intentDigest = requiredString(value.intentDigest, 'intentDigest');
    if (value.operationKind !== 'email-reader.refresh.v1') throw new CommandCenterMetadataError('invalid-value', 'Email reader refresh operation kind is unsupported.');
    const state = enumValue(value.state, ['pending', 'applied', 'not-applied'], 'state');
    const resultStatus = enumValue(value.resultStatus, ['pending', 'completed', 'failed'], 'resultStatus');
    const resultIdentity = requiredString(value.resultIdentity, 'resultIdentity');
    const observedRevision = requiredString(value.observedRevision, 'observedRevision');
    const createdAt = timestamp(value.createdAt, 'createdAt');
    const updatedAt = timestamp(value.updatedAt, 'updatedAt', createdAt);
    let receipt;
    try { receipt = normalizeEmailReaderRefreshReceipt(JSON.parse(resultIdentity)); }
    catch { throw new CommandCenterMetadataError('invalid-value', 'Email reader refresh result is invalid.'); }
    let readerPlan;
    if (state === 'applied') {
      try { readerPlan = normalizeEmailReaderPlan(value.readerPlan); }
      catch { throw new CommandCenterMetadataError('invalid-value', 'Completed reader refresh requires its exact reader plan.'); }
      if (emailReaderPlanDigest(readerPlan) !== receipt.readerPlanDigest || readerPlan.sourceNamespace !== receipt.sourceNamespace || receipt.selectedCount !== readerPlan.records.length || receipt.linkedCount !== readerPlan.records.filter(record => record.status === 'available').length || receipt.unavailableCount !== readerPlan.records.filter(record => record.status === 'unavailable').length) throw new CommandCenterMetadataError('intent-mismatch', 'Reader refresh counts differ from the pinned reader plan.');
    } else if (value.readerPlan !== undefined) throw new CommandCenterMetadataError('invalid-value', 'A non-completed reader refresh cannot claim a reader plan.');
    if (receipt.status !== resultStatus || receipt.batchId !== observedRevision || emailReaderRefreshOperationId(receipt) !== logicalOperationId || emailReaderRefreshIntentDigest(receipt) !== intentDigest || (state === 'pending' ? resultStatus !== 'pending' : state === 'applied' ? resultStatus !== 'completed' : resultStatus !== 'failed') || receipt.observedAt !== updatedAt) throw new CommandCenterMetadataError('invalid-value', 'Email reader refresh identity differs.');
    return mutate(null, db => {
      const accountBinding = receipt.sourceNamespace.slice('microsoft-graph:'.length);
      const acceptedCapture = db.prepare(`SELECT 1 FROM operation_journal WHERE operation_kind = 'intake-receipt.email.v1' AND state = 'applied'
        AND json_extract(result_identity, '$.runId') = ? AND json_extract(result_identity, '$.scope.accountBinding') = ? AND created_at <= ?
        AND COALESCE(json_extract(result_identity, '$.purpose'), 'producer') = 'producer' LIMIT 1`).get(receipt.captureRunId, accountBinding, createdAt);
      if (!acceptedCapture) throw new CommandCenterMetadataError('conflict', 'Reader refresh status requires its exact accepted email capture run.');
      const existing = db.prepare('SELECT rowid, * FROM operation_journal WHERE logical_operation_id = ?').get(logicalOperationId);
      const latest = db.prepare("SELECT rowid, * FROM operation_journal WHERE operation_kind = 'email-reader.refresh.v1' AND json_extract(result_identity, '$.sourceNamespace') = ? AND json_extract(result_identity, '$.captureRunId') = ? AND json_extract(result_identity, '$.batchId') = ? ORDER BY rowid DESC LIMIT 1").get(receipt.sourceNamespace, receipt.captureRunId, receipt.batchId);
      if (existing && (existing.operation_kind !== value.operationKind || existing.intent_digest !== intentDigest)) throw new CommandCenterMetadataError('intent-mismatch', 'Email reader refresh identity was reused with another batch.');
      if (existing?.result_status === 'superseded') return Object.freeze({ disposition: 'superseded', operation: mapOperation(existing) });
      if (existing && existing.state !== 'pending') {
        if (existing.result_identity === resultIdentity) return Object.freeze({ disposition: 'duplicate', operation: mapOperation(existing) });
        throw new CommandCenterMetadataError('intent-mismatch', 'A terminal reader refresh receipt cannot be replaced.');
      }
      if (existing && state === 'pending') {
        if (existing.result_identity === resultIdentity) return Object.freeze({ disposition: 'duplicate', operation: mapOperation(existing) });
        throw new CommandCenterMetadataError('intent-mismatch', 'A reader refresh start cannot change under the same attempt.');
      }
      if (existing && latest?.rowid !== existing.rowid) {
        db.prepare("UPDATE operation_journal SET state = 'not-applied', result_status = 'superseded', updated_at = ? WHERE logical_operation_id = ?").run(updatedAt, logicalOperationId);
        return Object.freeze({ disposition: 'superseded', operation: mapOperation(db.prepare('SELECT * FROM operation_journal WHERE logical_operation_id = ?').get(logicalOperationId)) });
      }
      if (readerPlan && !existing) throw new CommandCenterMetadataError('conflict', 'Reader refresh completion requires its durable start.');
      if (readerPlan) for (const record of readerPlan.records) {
        const sourceExternalId = producerSourceExternalId(receipt.sourceNamespace, record.sourceExternalId);
        const locator = { schemaVersion: 1, sourceExternalId, sourceVersion: record.sourceVersion, messageId: record.messageId, status: record.status, ...(record.webLink ? { webLink: record.webLink } : {}), observedAt: record.observedAt };
        const latestLocator = db.prepare("SELECT rowid, * FROM operation_journal WHERE logical_operation_id LIKE ? AND operation_kind = 'email-reader.locator.v1' ORDER BY updated_at DESC, logical_operation_id DESC LIMIT 1").get(`${emailReaderLocatorOperationPrefix(sourceExternalId, record.sourceVersion)}%`);
        if (!latestLocator || latestLocator.state !== 'applied' || latestLocator.transport_request_id !== logicalOperationId || latestLocator.rowid <= existing.rowid || latestLocator.created_at < existing.created_at || latestLocator.created_at > updatedAt || latestLocator.logical_operation_id !== emailReaderLocatorOperationId(locator) || latestLocator.result_identity !== JSON.stringify(locator)) throw new CommandCenterMetadataError('conflict', 'The exact reader location effect was not applied by this attempt.');
      }
      if (existing) {
        if (updatedAt < existing.created_at) throw new CommandCenterMetadataError('conflict', 'Reader refresh completion predates its start.');
        db.prepare('UPDATE operation_journal SET state = ?, result_status = ?, result_identity = ?, updated_at = ? WHERE logical_operation_id = ?').run(state, resultStatus, resultIdentity, updatedAt, logicalOperationId);
        return Object.freeze({ disposition: 'updated', operation: mapOperation(db.prepare('SELECT * FROM operation_journal WHERE logical_operation_id = ?').get(logicalOperationId)) });
      }
      if (state !== 'pending') throw new CommandCenterMetadataError('conflict', 'Reader refresh completion requires a durable start.');
      if (latest && createdAt <= latest.updated_at) throw new CommandCenterMetadataError('conflict', 'A stale reader refresh attempt cannot supersede a newer result.');
      if (latest?.state === 'pending') db.prepare("UPDATE operation_journal SET state = 'not-applied', result_status = 'superseded', updated_at = ? WHERE rowid = ?").run(updatedAt, latest.rowid);
      db.prepare(`INSERT INTO operation_journal (logical_operation_id, transport_request_id, intent_digest, operation_kind, state, result_status, result_identity, observed_revision, created_at, updated_at)
        VALUES (?, ?, ?, 'email-reader.refresh.v1', 'pending', 'pending', ?, ?, ?, ?)`).run(logicalOperationId, logicalOperationId, intentDigest, resultIdentity, observedRevision, createdAt, updatedAt);
      return Object.freeze({ disposition: 'recorded', operation: mapOperation(db.prepare('SELECT * FROM operation_journal WHERE logical_operation_id = ?').get(logicalOperationId)) });
    });
  };
  service.listEmailReaderRefreshOperations = sourceNamespace => {
    if (typeof sourceNamespace !== 'string' || !/^microsoft-graph:sha256:[a-f0-9]{64}$/u.test(sourceNamespace)) throw new CommandCenterMetadataError('invalid-value', 'Email reader refresh source namespace is invalid.');
    return readMany("SELECT * FROM operation_journal WHERE operation_kind = 'email-reader.refresh.v1' AND json_extract(result_identity, '$.sourceNamespace') = ? ORDER BY rowid", [sourceNamespace], mapOperation);
  };

  service.recordOperation = (input) => {
    const value = objectValue(input, 'operation journal record');
    allowedKeys(value, ['logicalOperationId', 'transportRequestId', 'intentDigest', 'operationKind', 'state', 'resultStatus', 'resultIdentity', 'observedRevision', 'createdAt', 'updatedAt'], 'operation journal record');
    const logicalOperationId = requiredString(value.logicalOperationId, 'logicalOperationId');
    const transportRequestId = requiredString(value.transportRequestId, 'transportRequestId');
    const intentDigest = requiredString(value.intentDigest, 'intentDigest');
    const operationKind = requiredString(value.operationKind, 'operationKind');
    const state = enumValue(value.state, ['pending', 'applied', 'not-applied', 'conflict', 'unknown'], 'state');
    const now = timestamp(value.createdAt, 'createdAt');
    const updatedAt = timestamp(value.updatedAt, 'updatedAt', now);
    return mutate(null, (db) => {
      const existing = db.prepare('SELECT * FROM operation_journal WHERE logical_operation_id = ?').get(logicalOperationId);
      if (operationKind === supplierOutboundKind || existing?.operation_kind === supplierOutboundKind) throw new CommandCenterMetadataError('supplier-outbound-owner-required', 'Supplier deliveries require their dedicated owner.');
      if ([financePlanCheckpoint, financePlanReceipt, subscriptionReviewCheckpoint, subscriptionReviewReceipt, subscriptionChargeReceipt, savingsWatchCheckpoint, savingsWatchReceipt, insuranceStage, insuranceReceipt, shoppingPlanCheckpoint, shoppingPlanReceipt].some(kind => kind === operationKind || kind === existing?.operation_kind || logicalOperationId.startsWith(`${kind}:`))) throw new CommandCenterMetadataError('finance-plan-owner-required', 'Finance plans and reviews require their dedicated owner.');
      if (isImportedHistoryOperation(operationKind) || isImportedHistoryOperation(existing?.operation_kind)) throw new CommandCenterMetadataError('history-owner-required', 'Imported History receipts require their dedicated owner.');
      if (operationKind === TOPIC_BOOTSTRAP_OPERATION || existing?.operation_kind === TOPIC_BOOTSTRAP_OPERATION) throw new CommandCenterMetadataError('bootstrap-owner-required', 'Topic bootstrap receipts require their dedicated owner.');
      if (operationKind === RECONCILIATION_OPERATION || existing?.operation_kind === RECONCILIATION_OPERATION) throw new CommandCenterMetadataError('reconciliation-owner-required', 'Reconciliation receipts require their dedicated owner.');
      if (operationKind === PROVISIONING_PRIMARY_OPERATION || existing?.operation_kind === PROVISIONING_PRIMARY_OPERATION) throw new CommandCenterMetadataError('provisioning-owner-required', 'Conditional provisioning receipts require their dedicated owner.');
      if (operationKind === HISTORICAL_BACKFILL_STATE_OPERATION || existing?.operation_kind === HISTORICAL_BACKFILL_STATE_OPERATION) throw new CommandCenterMetadataError('historical-backfill-owner-required', 'Historical backfill state requires its dedicated owner.');
      if (/^intake-(?:source|outcome)\./u.test(operationKind) || /^intake-(?:source|outcome)\./u.test(existing?.operation_kind ?? '')) throw new CommandCenterMetadataError('intake-accounting-owner-required', 'Intake accounting receipts require their dedicated owner.');
      if (/^intake-receipt\./u.test(operationKind) || /^intake-receipt\./u.test(existing?.operation_kind ?? '')) throw new CommandCenterMetadataError('intake-receipt-owner-required', 'Intake run receipts require their dedicated owner.');
      if (operationKind === 'email-reader.locator.v1' || existing?.operation_kind === 'email-reader.locator.v1') throw new CommandCenterMetadataError('email-reader-owner-required', 'Email reader locations require their dedicated owner.');
      if (operationKind === 'email-reader.refresh.v1' || existing?.operation_kind === 'email-reader.refresh.v1') throw new CommandCenterMetadataError('email-reader-owner-required', 'Email reader refresh receipts require their dedicated owner.');
      if (operationKind === CLARIFICATION_PROPOSAL_OPERATION || existing?.operation_kind === CLARIFICATION_PROPOSAL_OPERATION) throw new CommandCenterMetadataError('clarification-proposal-owner-required', 'Clarification proposals require their dedicated owner.');
      if (operationKind === CLARIFICATION_WORKER_DISPOSITION_OPERATION || existing?.operation_kind === CLARIFICATION_WORKER_DISPOSITION_OPERATION) throw new CommandCenterMetadataError('clarification-disposition-owner-required', 'Clarification worker dispositions require their dedicated owner.');
      if (BILL_ACTION_KINDS.includes(operationKind) || BILL_ACTION_KINDS.includes(existing?.operation_kind)) throw new CommandCenterMetadataError('bill-action-owner-required', 'Bill action recovery requires its dedicated owner.');
      if (PLAN_KINDS.includes(operationKind) || PLAN_KINDS.includes(existing?.operation_kind)) throw new CommandCenterMetadataError('conversation-plan-owner-required', 'Conversation plan recovery requires its dedicated owner.');
      reconciliationClaims.assertChildClaim(db, { logicalOperationId, operationKind, intentDigest }, true);
      if (existing && existing.intent_digest !== intentDigest) throw new CommandCenterMetadataError('intent-mismatch', 'Logical operation ID was reused with a different intent.');
      db.prepare(`INSERT INTO operation_journal
        (logical_operation_id, transport_request_id, intent_digest, operation_kind, state, result_status, result_identity, observed_revision, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(logical_operation_id) DO UPDATE SET transport_request_id = excluded.transport_request_id, state = excluded.state,
          result_status = excluded.result_status, result_identity = excluded.result_identity, observed_revision = excluded.observed_revision, updated_at = excluded.updated_at`).run(
        logicalOperationId, transportRequestId, intentDigest, operationKind, state, value.resultStatus ?? null, value.resultIdentity ?? null,
        value.observedRevision ?? null, existing?.created_at ?? now, updatedAt
      );
      return mapOperation(db.prepare('SELECT * FROM operation_journal WHERE logical_operation_id = ?').get(logicalOperationId));
    });
  };
  const privateFinanceOperations = [financePlanCheckpoint, subscriptionReviewCheckpoint, savingsWatchCheckpoint, shoppingPlanCheckpoint, insuranceStage, insuranceReceipt];
  service.getOperation = (logicalOperationId) => readOne('SELECT * FROM operation_journal WHERE logical_operation_id = ? AND operation_kind NOT IN (?, ?, ?, ?, ?, ?)', [requiredString(logicalOperationId, 'logicalOperationId'), ...privateFinanceOperations], mapOperation) || null;
  service.listOperations = () => readMany('SELECT * FROM operation_journal WHERE operation_kind NOT IN (?, ?, ?, ?, ?, ?) ORDER BY created_at, logical_operation_id', privateFinanceOperations, mapOperation);
  service.listIntakeOutcomeOperations = ids => {
    if (!Array.isArray(ids) || ids.length > 400) throw new CommandCenterMetadataError('invalid-value', 'Expected outcome keys for one intake plan.');
    return readMany(`SELECT * FROM operation_journal
      WHERE logical_operation_id IN (SELECT value FROM json_each(?))
        AND operation_kind IN ('intake-outcome.email.v1', 'intake-outcome.chat.v1', 'intake-outcome.note.v1')
      ORDER BY created_at, logical_operation_id`, [JSON.stringify(ids)], mapOperation);
  };

  // A reader location may change after an Outlook folder move. It is not an
  // intake outcome or an observation and must never reconcile an open loop.
  service.recordEmailReaderLocator = (input = {}) => {
    allowedKeys(input, ['sourceExternalId', 'sourceVersion', 'messageId', 'webLink', 'status', 'observedAt', 'refreshOperationId'], 'Email reader locator');
    const sourceExternalId = requiredString(input.sourceExternalId, 'sourceExternalId');
    const sourceVersion = requiredString(input.sourceVersion, 'sourceVersion');
    const messageId = requiredString(input.messageId, 'messageId');
    if (sourceExternalId.length > 500 || sourceVersion.length > 300 || messageId.length > 1000) throw new CommandCenterMetadataError('invalid-value', 'Email reader identity is too long.');
    if (!['available', 'unavailable'].includes(input.status)) throw new CommandCenterMetadataError('invalid-value', 'Email reader availability is invalid.');
    const webLink = input.status === 'available' ? validatedOutlookWebLink(input.webLink) : undefined;
    if (input.status === 'unavailable' && input.webLink !== undefined) throw new CommandCenterMetadataError('invalid-value', 'Unavailable email readers cannot retain a link.');
    const observedAtInput = requiredString(input.observedAt, 'observedAt');
    if (observedAtInput.length > 64 || !Number.isFinite(Date.parse(observedAtInput))) throw new CommandCenterMetadataError('invalid-value', 'Email reader observation time is invalid.');
    const observedAt = new Date(observedAtInput).toISOString();
    const refreshOperationId = input.refreshOperationId === undefined ? undefined : requiredString(input.refreshOperationId, 'refreshOperationId');
    if (refreshOperationId !== undefined && !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(refreshOperationId)) throw new CommandCenterMetadataError('invalid-value', 'Reader refresh operation identity is invalid.');
    const locator = { schemaVersion: 1, sourceExternalId, sourceVersion, messageId, status: input.status, ...(webLink ? { webLink } : {}), observedAt };
    const logicalOperationId = emailReaderLocatorOperationId(locator);
    const intentDigest = `sha256:${createHash('sha256').update(JSON.stringify(locator)).digest('hex')}`;
    return mutate(null, db => {
      if (refreshOperationId) {
        const refresh = db.prepare("SELECT state, created_at FROM operation_journal WHERE logical_operation_id = ? AND operation_kind = 'email-reader.refresh.v1'").get(refreshOperationId);
        if (!refresh || refresh.state !== 'pending' || refresh.created_at > observedAt) throw new CommandCenterMetadataError('conflict', 'Reader location requires its active refresh attempt.');
      }
      const source = db.prepare('SELECT * FROM operation_journal WHERE logical_operation_id = ?').get(intakeSourceOperationId(sourceExternalId, sourceVersion));
      if (!source || source.operation_kind !== 'intake-source.email.v1' || source.state !== 'applied') throw new CommandCenterMetadataError('not-found', 'The accepted email source is unavailable.');
      let accepted;
      try { accepted = JSON.parse(source.result_identity); } catch { /* fail closed below */ }
      if (accepted?.sourceExternalId !== sourceExternalId || accepted?.sourceVersion !== sourceVersion) throw new CommandCenterMetadataError('conflict', 'The accepted email source identity differs.');
      const latest = db.prepare("SELECT * FROM operation_journal WHERE logical_operation_id LIKE ? AND operation_kind = 'email-reader.locator.v1' ORDER BY updated_at DESC, logical_operation_id DESC LIMIT 1").get(`${emailReaderLocatorOperationPrefix(sourceExternalId, sourceVersion)}%`);
      let prior;
      try { prior = latest && JSON.parse(latest.result_identity); } catch { throw new CommandCenterMetadataError('conflict', 'The retained email reader locator is invalid.'); }
      if (prior) {
        if (prior.sourceExternalId !== sourceExternalId || prior.sourceVersion !== sourceVersion || typeof prior.messageId !== 'string' || typeof prior.observedAt !== 'string' || !Number.isFinite(Date.parse(prior.observedAt)) || !['available', 'unavailable'].includes(prior.status) || (prior.status === 'available' ? validatedOutlookWebLink(prior.webLink) !== prior.webLink : prior.webLink !== undefined)) throw new CommandCenterMetadataError('conflict', 'The retained email reader locator identity differs.');
        if (prior.observedAt > observedAt) return Object.freeze({ disposition: 'stale', locator: Object.freeze(prior) });
        if (prior.observedAt === observedAt) {
          if (JSON.stringify(prior) !== JSON.stringify(locator)) throw new CommandCenterMetadataError('conflict', 'The same locator observation changed under retry.');
          return Object.freeze({ disposition: 'duplicate', locator: Object.freeze(prior) });
        }
      }
      db.prepare(`INSERT INTO operation_journal (logical_operation_id, transport_request_id, intent_digest, operation_kind, state, result_status, result_identity, observed_revision, created_at, updated_at)
        VALUES (?, ?, ?, 'email-reader.locator.v1', 'applied', ?, ?, ?, ?, ?)`).run(logicalOperationId, refreshOperationId ?? logicalOperationId, intentDigest, input.status === 'available' ? 'unverified' : 'unavailable', JSON.stringify(locator), messageId, observedAt, observedAt);
      return Object.freeze({ disposition: latest ? 'updated' : 'recorded', locator: Object.freeze(locator) });
    });
  };
  service.getEmailReaderLocator = (sourceExternalId, sourceVersion) => {
    const prefix = emailReaderLocatorOperationPrefix(requiredString(sourceExternalId, 'sourceExternalId'), requiredString(sourceVersion, 'sourceVersion'));
    const row = readOne("SELECT * FROM operation_journal WHERE logical_operation_id LIKE ? AND operation_kind = 'email-reader.locator.v1' ORDER BY updated_at DESC, logical_operation_id DESC LIMIT 1", [`${prefix}%`], mapOperation);
    return verifiedEmailLocator(row, sourceExternalId, sourceVersion);
  };

  // Dashboard already owns a journal snapshot. Select the same newest row as
  // getEmailReaderLocator before validation. A bad latest row must never
  // resurrect an older working link. This projection cannot return a URL.
  service.readEmailReaderCoverage = journal => {
    const latest = new Map();
    const prefixLength = emailReaderLocatorOperationPrefix('', '').length;
    for (const row of journal) {
      if (row.operationKind !== 'email-reader.locator.v1') continue;
      const prefix = row.logicalOperationId.slice(0, prefixLength).toLowerCase();
      const previous = latest.get(prefix);
      if (!previous || row.updatedAt > previous.updatedAt ||
          (row.updatedAt === previous.updatedAt && row.logicalOperationId > previous.logicalOperationId)) latest.set(prefix, row);
    }
    return (sourceExternalId, sourceVersion) => {
      const prefix = emailReaderLocatorOperationPrefix(requiredString(sourceExternalId, 'sourceExternalId'), requiredString(sourceVersion, 'sourceVersion'));
      const locator = verifiedEmailLocator(latest.get(prefix), sourceExternalId, sourceVersion);
      return locator && { status: locator.status, observedAt: locator.observedAt };
    };
  };

  function verifiedEmailLocator(row, sourceExternalId, sourceVersion) {
    if (!row || row.state !== 'applied') return null;
    try {
      const locator = JSON.parse(row.resultIdentity);
      if (locator.sourceExternalId !== sourceExternalId || locator.sourceVersion !== sourceVersion || typeof locator.messageId !== 'string' || typeof locator.observedAt !== 'string' || !Number.isFinite(Date.parse(locator.observedAt)) || !['available', 'unavailable'].includes(locator.status) || (locator.status === 'available' ? validatedOutlookWebLink(locator.webLink) !== locator.webLink : locator.webLink !== undefined)) return null;
      return Object.freeze(locator);
    } catch { return null; }
  }

  service.commitDailyWorkspaceOperation = (input) => {
    const value = objectValue(input, 'daily workspace operation');
    allowedKeys(value, ['logicalOperationId', 'intentDigest', 'operationKind', 'entityId', 'expectedRevision', 'result', 'createdAt'], 'daily workspace operation');
    const logicalOperationId = requiredString(value.logicalOperationId, 'logicalOperationId');
    const intentDigest = requiredString(value.intentDigest, 'intentDigest');
    const operationKind = enumValue(value.operationKind, ['daily-workspace.briefing.publish', 'daily-workspace.briefing.read', 'daily-workspace.routine.decision'], 'operationKind');
    const entityId = requiredString(value.entityId, 'entityId');
    const createdAt = timestamp(value.createdAt, 'createdAt');
    const requestedResult = objectValue(value.result, 'daily workspace result');
    return mutate(null, (db) => {
      const existingOperation = db.prepare('SELECT * FROM operation_journal WHERE logical_operation_id = ?').get(logicalOperationId);
      if (existingOperation) {
        if (existingOperation.operation_kind !== operationKind || existingOperation.intent_digest !== intentDigest) throw new CommandCenterMetadataError('intent-mismatch', 'Logical operation ID was reused with a different intent.');
        return mapOperation(existingOperation);
      }
      const prior = db.prepare('SELECT result_identity FROM operation_journal WHERE operation_kind = ? AND state = ? ORDER BY rowid').all(operationKind, 'applied').map(row => { try { return JSON.parse(row.result_identity); } catch { return null; } }).filter(Boolean);
      let result = structuredClone(requestedResult);
      if (operationKind === 'daily-workspace.briefing.publish') {
        const bound = prior.find(item => item.editionId === entityId);
        if (bound && JSON.stringify(bound) !== JSON.stringify(result)) throw new CommandCenterMetadataError('conflict', 'Briefing edition identity is already bound to different content.');
        result = bound ?? result;
      } else if (operationKind === 'daily-workspace.briefing.read') {
        result.sequence = prior.filter(item => item.editionId === entityId).reduce((highest, item) => Math.max(highest, item.sequence ?? 0), 0) + 1;
      } else {
        const occurrenceDecisions = prior.filter(item => `${item.routineId}:${item.occurrenceDate}` === entityId);
        const revision = occurrenceDecisions.reduce((highest, item) => Math.max(highest, item.revision ?? 0), 0);
        if (value.expectedRevision !== revision) throw new CommandCenterMetadataError('conflict', 'Routine occurrence revision is stale.');
        const latest = occurrenceDecisions.find(item => item.revision === revision);
        if (latest?.action === 'complete') throw new CommandCenterMetadataError('conflict', 'A completed routine occurrence is terminal.');
        if (latest?.action === 'defer' && Date.parse(latest.until) > Date.parse(result.decidedAt)) throw new CommandCenterMetadataError('conflict', 'The routine occurrence is not visible while its deferral is active.');
        result.revision = revision + 1;
      }
      db.prepare(`INSERT INTO operation_journal
        (logical_operation_id, transport_request_id, intent_digest, operation_kind, state, result_status, result_identity, observed_revision, created_at, updated_at)
        VALUES (?, ?, ?, ?, 'applied', 'applied', ?, NULL, ?, ?)`).run(logicalOperationId, logicalOperationId, intentDigest, operationKind, JSON.stringify(result), createdAt, createdAt);
      return mapOperation(db.prepare('SELECT * FROM operation_journal WHERE logical_operation_id = ?').get(logicalOperationId));
    });
  };

  const historicalBackfillStateId = (stateKey) => {
    const key = requiredString(stateKey, 'stateKey');
    if (key.length > 300) throw new CommandCenterMetadataError('invalid-value', 'stateKey is too long');
    return `historical-backfill-state:${createHash('sha256').update(key).digest('hex')}`;
  };

  const decodeHistoricalBackfillState = (row, stateKey) => {
    if (!row) return null;
    if (row.operation_kind !== HISTORICAL_BACKFILL_STATE_OPERATION) throw new CommandCenterMetadataError('historical-backfill-state-conflict', 'Historical backfill state is owned by another operation.');
    let envelope;
    try { envelope = JSON.parse(row.result_identity); } catch { throw new CommandCenterMetadataError('historical-backfill-state-corrupt', 'Historical backfill state is unreadable.'); }
    if (!envelope || envelope.schemaVersion !== 1 || envelope.stateKey !== stateKey || !Number.isSafeInteger(envelope.sequence) || envelope.sequence < 1 || !envelope.state || typeof envelope.state !== 'object' || Array.isArray(envelope.state)) {
      throw new CommandCenterMetadataError('historical-backfill-state-corrupt', 'Historical backfill state is invalid.');
    }
    return Object.freeze({ sequence: envelope.sequence, state: structuredClone(envelope.state), updatedAt: row.updated_at });
  };

  service.getHistoricalBackfillState = (stateKey) => {
    const key = requiredString(stateKey, 'stateKey');
    return readOne('SELECT * FROM operation_journal WHERE logical_operation_id = ?', [historicalBackfillStateId(key)], row => decodeHistoricalBackfillState(row, key));
  };

  service.saveHistoricalBackfillState = (input) => {
    const value = objectValue(input, 'historical backfill state');
    allowedKeys(value, ['stateKey', 'expectedSequence', 'state', 'updatedAt'], 'historical backfill state');
    const stateKey = requiredString(value.stateKey, 'stateKey');
    const expectedSequence = integerValue(value.expectedSequence, 'expectedSequence', { minimum: 0 });
    if (!value.state || typeof value.state !== 'object' || Array.isArray(value.state)) throw new CommandCenterMetadataError('invalid-value', 'state must be an object');
    const logicalOperationId = historicalBackfillStateId(stateKey);
    const updatedAt = timestamp(value.updatedAt, 'updatedAt');
    const intentDigest = `sha256:${createHash('sha256').update(canonicalJson({ owner: HISTORICAL_BACKFILL_STATE_OPERATION, stateKey })).digest('hex')}`;
    return mutate(null, (db) => {
      const existing = db.prepare('SELECT * FROM operation_journal WHERE logical_operation_id = ?').get(logicalOperationId);
      const current = existing ? decodeHistoricalBackfillState(existing, stateKey) : null;
      const currentSequence = current?.sequence ?? 0;
      if (currentSequence !== expectedSequence) throw new CommandCenterMetadataError('historical-backfill-state-conflict', 'Historical backfill state changed concurrently.');
      const sequence = currentSequence + 1;
      const serialized = canonicalJson({ schemaVersion: 1, stateKey, sequence, state: structuredClone(value.state) });
      if (!existing) {
        db.prepare(`INSERT INTO operation_journal
          (logical_operation_id, transport_request_id, intent_digest, operation_kind, state, result_status, result_identity, observed_revision, created_at, updated_at)
          VALUES (?, ?, ?, ?, 'pending', 'checkpoint', ?, ?, ?, ?)`).run(
          logicalOperationId, logicalOperationId, intentDigest, HISTORICAL_BACKFILL_STATE_OPERATION, serialized, String(sequence), updatedAt, updatedAt
        );
      } else {
        if (existing.intent_digest !== intentDigest) throw new CommandCenterMetadataError('historical-backfill-state-conflict', 'Historical backfill state intent changed.');
        const result = db.prepare(`UPDATE operation_journal SET result_identity = ?, observed_revision = ?, updated_at = ?
          WHERE logical_operation_id = ? AND observed_revision = ?`).run(serialized, String(sequence), updatedAt, logicalOperationId, String(expectedSequence));
        if (result.changes !== 1) throw new CommandCenterMetadataError('historical-backfill-state-conflict', 'Historical backfill state changed concurrently.');
      }
      return Object.freeze({ sequence, state: structuredClone(value.state), updatedAt });
    });
  };

  service.setSessionState = (input) => {
    const value = objectValue(input, 'session state');
    allowedKeys(value, ['referenceId', 'sessionId', 'status', 'isPrimary', 'wasPrimary', 'displayName', 'updatedAt'], 'session state');
    const referenceId = requiredString(value.referenceId, 'referenceId');
    const status = enumValue(value.status, ['open', 'closed'], 'status');
    const isPrimary = booleanValue(value.isPrimary ?? false, 'isPrimary');
    const updatedAt = timestamp(value.updatedAt, 'updatedAt');
    return mutate('sessions', (db) => {
      const reference = db.prepare('SELECT topic_id, external_source_id FROM source_references WHERE reference_id = ? AND source_system = ? AND source_kind = ?').get(referenceId, 'openclaw', 'session');
      if (!reference) throw new CommandCenterMetadataError('not-found', 'Session Source Reference was not found.');
      const current = db.prepare('SELECT * FROM session_state WHERE reference_id = ?').get(referenceId);
      const displayName = optionalString(value.displayName, 'displayName', current?.display_name || reference.external_source_id).trim();
      if ((!displayName && current?.display_name !== '') || displayName.length > 300) throw new CommandCenterMetadataError('invalid-value', 'displayName must be 1–300 characters');
      const wasPrimary = value.wasPrimary === undefined ? current?.was_primary === 1 || current?.is_primary === 1 && !isPrimary : booleanValue(value.wasPrimary, 'wasPrimary');
      if (status === 'closed' && isPrimary) throw new CommandCenterMetadataError('primary-session', 'Choose another Main conversation before closing this one.');
      if (isPrimary) {
        db.prepare(`UPDATE session_state SET is_primary = 0, was_primary = 1, updated_at = ?
          WHERE reference_id <> ? AND reference_id IN (
            SELECT reference_id FROM source_references WHERE topic_id = ? AND source_system = 'openclaw' AND source_kind = 'session'
          )`).run(updatedAt, referenceId, reference.topic_id);
      }
      db.prepare(`INSERT INTO session_state (reference_id, session_id, status, is_primary, was_primary, display_name, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(reference_id) DO UPDATE SET session_id = excluded.session_id, status = excluded.status, is_primary = excluded.is_primary, was_primary = excluded.was_primary, display_name = excluded.display_name, updated_at = excluded.updated_at`).run(referenceId, value.sessionId ?? null, status, isPrimary ? 1 : 0, wasPrimary ? 1 : 0, displayName, updatedAt);
      return mapSessionState(db.prepare('SELECT * FROM session_state WHERE reference_id = ?').get(referenceId));
    });
  };

  service.createSessionBinding = ({ reference: referenceInputValue, state: stateInputValue } = {}) => {
    const reference = referenceInput(referenceInputValue);
    if (reference.sourceSystem !== 'openclaw' || reference.sourceKind !== 'session') throw new CommandCenterMetadataError('invalid-value', 'A Session binding requires an openclaw/session Source Reference.');
    const stateValue = objectValue(stateInputValue, 'session state');
    allowedKeys(stateValue, ['referenceId', 'sessionId', 'status', 'isPrimary', 'wasPrimary', 'displayName', 'updatedAt'], 'session state');
    const referenceId = requiredString(stateValue.referenceId, 'referenceId');
    const sessionId = requiredString(stateValue.sessionId, 'sessionId');
    const status = enumValue(stateValue.status, ['open', 'closed'], 'status');
    const isPrimary = booleanValue(stateValue.isPrimary ?? false, 'isPrimary');
    const wasPrimary = booleanValue(stateValue.wasPrimary ?? false, 'wasPrimary');
    const displayName = optionalString(stateValue.displayName, 'displayName', reference.externalSourceId).trim();
    if (!displayName || displayName.length > 300) throw new CommandCenterMetadataError('invalid-value', 'displayName must be 1–300 characters');
    const updatedAt = timestamp(stateValue.updatedAt, 'updatedAt');
    if (referenceId !== reference.referenceId) throw new CommandCenterMetadataError('invalid-value', 'Session state must identify the new Source Reference.');
    if (status === 'closed' && isPrimary) throw new CommandCenterMetadataError('primary-session', 'The Primary Session cannot be created closed.');
    return mutate('sessions', (db) => {
      const created = insertSourceReference(db, reference, updatedAt);
      if (isPrimary) {
        db.prepare(`UPDATE session_state SET is_primary = 0, was_primary = 1, updated_at = ?
          WHERE reference_id <> ? AND reference_id IN (
            SELECT reference_id FROM source_references WHERE topic_id = ? AND source_system = 'openclaw' AND source_kind = 'session'
          )`).run(updatedAt, referenceId, reference.topicId);
      }
      db.prepare('INSERT INTO session_state (reference_id, session_id, status, is_primary, was_primary, display_name, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(referenceId, sessionId, status, isPrimary ? 1 : 0, wasPrimary ? 1 : 0, displayName, updatedAt);
      return Object.freeze({ reference: created, state: mapSessionState(db.prepare('SELECT * FROM session_state WHERE reference_id = ?').get(referenceId)) });
    });
  };
  service.getSessionState = referenceReader('SELECT * FROM session_state WHERE reference_id = ?', mapSessionState);
  service.listSessionStates = () => readMany('SELECT * FROM session_state ORDER BY reference_id', [], mapSessionState);

  service.getMigrationState = () => readOne('SELECT * FROM migration_state WHERE state_id = ?', ['legacy-discord-v1'], mapMigrationState) || null;
  service.getMigrationCompletion = () => readOne('SELECT * FROM migration_completion WHERE completion_id = ?', ['legacy-discord-v1'], mapMigrationCompletion) || null;
  service.listMigrationChannels = () => readMany('SELECT * FROM migration_channels ORDER BY source_channel_id', [], mapMigrationChannel);
  service.getMigrationChannel = (sourceChannelId) => readOne('SELECT * FROM migration_channels WHERE source_channel_id = ?', [requiredString(sourceChannelId, 'sourceChannelId')], mapMigrationChannel) || null;
  service.listMigrationOccurrences = (sourceChannelId) => readMany('SELECT * FROM migration_occurrences WHERE source_channel_id = ? ORDER BY display_order', [requiredString(sourceChannelId, 'sourceChannelId')], mapMigrationOccurrence);

  service.setMigrationState = (input) => {
    const value = objectValue(input, 'migration state');
    allowedKeys(value, ['stateId', 'schemaVersion', 'configDigest', 'sourceDigest', 'revision', 'phase', 'failureCode', 'failureSummary', 'failureCount', 'updatedAt'], 'migration state');
    const stateId = value.stateId ?? 'legacy-discord-v1';
    const schemaVersion = value.schemaVersion ?? 1;
    const configDigest = requiredString(value.configDigest, 'configDigest');
    const sourceDigest = requiredString(value.sourceDigest, 'sourceDigest');
    const phase = enumValue(value.phase, ['pending', 'provisioning', 'importing', 'verifying', 'review'], 'phase');
    const failureCode = value.failureCode === undefined || value.failureCode === null ? null : optionalString(value.failureCode, 'failureCode');
    const failureSummary = value.failureSummary === undefined || value.failureSummary === null ? null : optionalString(value.failureSummary, 'failureSummary').slice(0, 300);
    const failureCount = integerValue(value.failureCount ?? 0, 'failureCount', { minimum: 0 });
    const updatedAt = timestamp(value.updatedAt, 'updatedAt');
    if (stateId !== 'legacy-discord-v1' || schemaVersion !== 1) throw new CommandCenterMetadataError('invalid-value', 'Unsupported migration state identity.');
    return mutate(null, (db) => {
      const existing = db.prepare('SELECT revision FROM migration_state WHERE state_id = ?').get(stateId);
      const revision = existing ? existing.revision + 1 : integerValue(value.revision ?? 1, 'revision', { minimum: 1 });
      db.prepare(`INSERT INTO migration_state (state_id, schema_version, config_digest, source_digest, revision, phase, failure_code, failure_summary, failure_count, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(state_id) DO UPDATE SET config_digest = excluded.config_digest, source_digest = excluded.source_digest, revision = excluded.revision, phase = excluded.phase, failure_code = excluded.failure_code, failure_summary = excluded.failure_summary, failure_count = excluded.failure_count, updated_at = excluded.updated_at`).run(stateId, schemaVersion, configDigest, sourceDigest, revision, phase, failureCode, failureSummary, failureCount, updatedAt);
      return mapMigrationState(db.prepare('SELECT * FROM migration_state WHERE state_id = ?').get(stateId));
    });
  };

  function writeMigrationOccurrences(db, sourceChannelId, occurrences) {
    const channelId = requiredString(sourceChannelId, 'sourceChannelId');
    if (!Array.isArray(occurrences)) throw new CommandCenterMetadataError('invalid-value', 'migration occurrences must be an array');
    const affected = [];
    for (const occurrence of occurrences) {
      const value = objectValue(occurrence, 'migration occurrence');
      allowedKeys(value, ['occurrenceId', 'occurrenceDigest', 'displayOrder', 'destinationMessageId', 'destinationAnchor'], 'migration occurrence');
      const occurrenceId = requiredString(value.occurrenceId, 'occurrenceId');
      const occurrenceDigest = requiredString(value.occurrenceDigest, 'occurrenceDigest');
      const displayOrder = integerValue(value.displayOrder, 'displayOrder', { minimum: 0 });
      const destinationMessageId = value.destinationMessageId == null ? null : requiredString(value.destinationMessageId, 'destinationMessageId');
      const destinationAnchorJson = value.destinationAnchor == null ? null : JSON.stringify(objectValue(value.destinationAnchor, 'destinationAnchor'));
      const destinationAnchorDigest = destinationAnchorJson ? 'sha256:' + createHash('sha256').update(destinationAnchorJson).digest('hex') : null;
      if (destinationAnchorJson && destinationAnchorJson.length > 2000) throw new CommandCenterMetadataError('invalid-value', 'destinationAnchor is too large.');
      const existing = db.prepare('SELECT occurrence_digest, display_order, destination_message_id, destination_anchor_json, destination_anchor_digest FROM migration_occurrences WHERE source_channel_id = ? AND occurrence_id = ?').get(channelId, occurrenceId);
      if (existing && (existing.occurrence_digest !== occurrenceDigest || existing.display_order !== displayOrder || (existing.destination_message_id && destinationMessageId && existing.destination_message_id !== destinationMessageId) || (existing.destination_anchor_json && destinationAnchorJson && existing.destination_anchor_json !== destinationAnchorJson))) throw new CommandCenterMetadataError('conflict', 'Migration occurrence identity cannot be rebound.');
      const persisted = db.prepare(`INSERT INTO migration_occurrences (source_channel_id, occurrence_id, occurrence_digest, display_order, destination_message_id, destination_anchor_json, destination_anchor_digest) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(source_channel_id, occurrence_id) DO UPDATE SET destination_message_id = COALESCE(migration_occurrences.destination_message_id, excluded.destination_message_id), destination_anchor_json = COALESCE(migration_occurrences.destination_anchor_json, excluded.destination_anchor_json), destination_anchor_digest = COALESCE(migration_occurrences.destination_anchor_digest, excluded.destination_anchor_digest)
        RETURNING *`).get(channelId, occurrenceId, occurrenceDigest, displayOrder, destinationMessageId, destinationAnchorJson, destinationAnchorDigest);
      affected.push(mapMigrationOccurrence(persisted));
    }
    return affected;
  }
  service.setMigrationOccurrences = (sourceChannelId, occurrences) =>
    mutate(null, db => writeMigrationOccurrences(db, sourceChannelId, occurrences));

  function writeMigrationChannel(db, input) {
    const value = objectValue(input, 'migration channel');
    allowedKeys(value, ['sourceChannelId', 'topicId', 'noteFolderReferenceId', 'sessionReferenceId', 'sessionId', 'phase', 'expectedCount', 'expectedDigest', 'importedCount', 'importedDigest', 'nextOrdinal', 'failureCode', 'failureSummary', 'failureCount', 'updatedAt'], 'migration channel');
    const sourceChannelId = requiredString(value.sourceChannelId, 'sourceChannelId');
    const topicId = requiredString(value.topicId, 'topicId');
    const noteFolderReferenceId = requiredString(value.noteFolderReferenceId, 'noteFolderReferenceId');
    const sessionReferenceId = requiredString(value.sessionReferenceId, 'sessionReferenceId');
    const sessionId = requiredString(value.sessionId, 'sessionId');
    const phase = enumValue(value.phase, ['pending', 'provisioning', 'importing', 'verifying', 'review', 'complete'], 'phase');
    const expectedCount = integerValue(value.expectedCount, 'expectedCount', { minimum: 0 });
    const expectedDigest = requiredString(value.expectedDigest, 'expectedDigest');
    const importedCount = integerValue(value.importedCount ?? 0, 'importedCount', { minimum: 0 });
    const importedDigest = requiredString(value.importedDigest ?? 'sha256:' + '0'.repeat(64), 'importedDigest');
    const nextOrdinal = integerValue(value.nextOrdinal ?? 0, 'nextOrdinal', { minimum: 0 });
    const failureCount = integerValue(value.failureCount ?? 0, 'failureCount', { minimum: 0 });
    const failureCode = value.failureCode === undefined || value.failureCode === null ? null : optionalString(value.failureCode, 'failureCode');
    const failureSummary = value.failureSummary === undefined || value.failureSummary === null ? null : optionalString(value.failureSummary, 'failureSummary').slice(0, 300);
    const updatedAt = timestamp(value.updatedAt, 'updatedAt');
    const existing = db.prepare('SELECT * FROM migration_channels WHERE source_channel_id = ?').get(sourceChannelId);
    if (existing && (existing.topic_id !== topicId || existing.note_folder_reference_id !== noteFolderReferenceId || existing.session_reference_id !== sessionReferenceId || existing.session_id !== sessionId)) {
      throw new CommandCenterMetadataError('conflict', 'Migration destination identity cannot be rebound.');
    }
    db.prepare(`INSERT INTO migration_channels
      (source_channel_id, topic_id, note_folder_reference_id, session_reference_id, session_id, phase, expected_count, expected_digest, imported_count, imported_digest, next_ordinal, failure_code, failure_summary, failure_count, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(source_channel_id) DO UPDATE SET phase = excluded.phase, expected_count = excluded.expected_count, expected_digest = excluded.expected_digest, imported_count = excluded.imported_count, imported_digest = excluded.imported_digest, next_ordinal = excluded.next_ordinal, failure_code = excluded.failure_code, failure_summary = excluded.failure_summary, failure_count = excluded.failure_count, updated_at = excluded.updated_at`).run(
      sourceChannelId, topicId, noteFolderReferenceId, sessionReferenceId, sessionId, phase, expectedCount, expectedDigest, importedCount, importedDigest, nextOrdinal, failureCode, failureSummary, failureCount, updatedAt
    );
    return mapMigrationChannel(db.prepare('SELECT * FROM migration_channels WHERE source_channel_id = ?').get(sourceChannelId));
  }
  service.setMigrationChannel = input => mutate(null, db => writeMigrationChannel(db, input));
  service.commitMigrationCheckpoint = (input, occurrences) => mutate(null, db => {
    const sourceChannelId = requiredString(input?.sourceChannelId, 'sourceChannelId');
    const existing = db.prepare('SELECT phase, expected_count, expected_digest FROM migration_channels WHERE source_channel_id = ?').get(sourceChannelId);
    if (!existing || !['pending', 'importing'].includes(existing.phase)
      || existing.expected_count !== input.expectedCount || existing.expected_digest !== input.expectedDigest) {
      throw new CommandCenterMetadataError('conflict', 'Migration checkpoint no longer matches an importing channel.');
    }
    const channel = writeMigrationChannel(db, input);
    writeMigrationOccurrences(db, channel.sourceChannelId, occurrences);
    return channel;
  });

  service.removeMigrationTransientState = () => mutate(null, (db) => {
    db.prepare('DELETE FROM migration_channels').run();
    db.prepare('DELETE FROM migration_state').run();
    return true;
  });

  function assertMigrationFolderBinding(db, referenceId, expected) {
    const current = mapLocator(db.prepare('SELECT * FROM source_locators WHERE reference_id = ?').get(referenceId));
    if (!current || !expected || expected.referenceId !== referenceId || ['locator', 'locatorVersion', 'ownership', 'observedRevision'].some(field => current[field] !== expected[field]) || current.ownership !== 'external' || !isNoteFolderIdentity(current.observedRevision)) throw new CommandCenterMetadataError('source-recovery', 'Migration completion requires its unchanged verified Note Folder binding.');
  }

  service.completeLegacyDiscordMigrationChannel = (sourceChannelId, verifiedAt, folderBinding) => {
    requiredString(sourceChannelId, 'sourceChannelId');
    const completedAt = timestamp(verifiedAt, 'verifiedAt');
    return mutate(null, (db) => {
      const channel = db.prepare('SELECT * FROM migration_channels WHERE source_channel_id = ?').get(sourceChannelId);
      if (!channel) throw new CommandCenterMetadataError('not-found', 'Migration channel was not found.');
      assertMigrationFolderBinding(db, channel.note_folder_reference_id, folderBinding);
      const topic = db.prepare('SELECT lifecycle FROM topics WHERE topic_id = ?').get(channel.topic_id);
      if (channel.phase === 'complete') {
        if (!topic || topic.lifecycle !== 'active') throw new CommandCenterMetadataError('conflict', 'Completed migration Topic is not active.');
        return mapMigrationChannel(channel);
      }
      if (channel.phase !== 'verifying' || !topic || topic.lifecycle !== 'provisioning') throw new CommandCenterMetadataError('conflict', 'Migration channel must pass verification before activation.');
      const references = db.prepare('SELECT * FROM source_references WHERE topic_id = ? ORDER BY reference_id').all(channel.topic_id);
      const folder = references.filter((reference) => reference.reference_id === channel.note_folder_reference_id && reference.source_system === 'obsidian' && reference.source_kind === 'note_folder');
      const session = references.filter((reference) => reference.reference_id === channel.session_reference_id && reference.source_system === 'openclaw' && reference.source_kind === 'session');
      const sessionState = db.prepare('SELECT * FROM session_state WHERE reference_id = ?').get(channel.session_reference_id);
      if (references.length !== 2 || folder.length !== 1 || session.length !== 1 || session[0].external_source_id !== `agent:main:command-center:legacy-discord:${channel.source_channel_id}` || !sessionState || sessionState.session_id !== channel.session_id || sessionState.status !== 'open' || sessionState.is_primary !== 1) throw new CommandCenterMetadataError('conflict', 'Migration channel activation requires exact authoritative Topic bindings.');
      db.prepare("UPDATE topics SET lifecycle = 'active', activated_at = COALESCE(activated_at, ?), revision = revision + 1, updated_at = ? WHERE topic_id = ?").run(completedAt, completedAt, channel.topic_id);
      db.prepare("UPDATE migration_channels SET phase = 'complete', failure_code = NULL, failure_summary = NULL, updated_at = ? WHERE source_channel_id = ?").run(completedAt, sourceChannelId);
      return mapMigrationChannel(db.prepare('SELECT * FROM migration_channels WHERE source_channel_id = ?').get(sourceChannelId));
    });
  };

  service.reconcileCompletedLegacyDiscordTopics = ({ configDigest, verifiedTopicCount, verifiedAt } = {}) => {
    const ownershipMarker = `legacy-discord-owner:${requiredString(configDigest, 'configDigest')}`;
    const expectedCount = integerValue(verifiedTopicCount, 'verifiedTopicCount', { minimum: 0 });
    const completedAt = timestamp(verifiedAt, 'verifiedAt');
    return mutate(null, (db) => {
      const topics = db.prepare(`SELECT DISTINCT topic.*, state.status AS migration_session_status, state.is_primary AS migration_session_is_primary FROM topics topic
        JOIN source_references folder ON folder.topic_id = topic.topic_id
        JOIN source_references session ON session.topic_id = topic.topic_id AND session.reference_id = replace(folder.reference_id, 'migration:folder:', 'migration:session:')
        JOIN session_state state ON state.reference_id = session.reference_id
        WHERE folder.source_system = 'obsidian' AND folder.source_kind = 'note_folder' AND folder.reference_id LIKE 'migration:folder:%' AND folder.last_observed_revision = ?
          AND session.source_system = 'openclaw' AND session.source_kind = 'session'
          AND session.external_source_id = 'agent:main:command-center:legacy-discord:' || substr(folder.reference_id, length('migration:folder:') + 1)
          AND state.session_id IS NOT NULL
        ORDER BY topic.topic_id`).all(ownershipMarker);
      if (topics.length !== expectedCount) throw new CommandCenterMetadataError('conflict', `Completed migration Topic ownership count ${topics.length} does not match ${expectedCount}.`);
      for (const topic of topics) {
        if (topic.lifecycle !== 'active') throw new CommandCenterMetadataError('conflict', 'Completed migration Topic is not active.');
        if (topic.revision >= 1 && topic.activated_at) continue;
        if (topic.revision !== 0 || topic.activated_at !== null) throw new CommandCenterMetadataError('conflict', 'Completed migration Topic activation metadata is inconsistent.');
        if (topic.migration_session_status !== 'open' || topic.migration_session_is_primary !== 1) throw new CommandCenterMetadataError('conflict', 'Legacy activation repair requires its original open Primary Session binding.');
        db.prepare('UPDATE topics SET activated_at = ?, revision = 1, updated_at = ? WHERE topic_id = ? AND lifecycle = ? AND revision = 0 AND activated_at IS NULL').run(completedAt, completedAt, topic.topic_id, 'active');
      }
      return topics.map((topic) => mapTopic(db.prepare('SELECT * FROM topics WHERE topic_id = ?').get(topic.topic_id)));
    });
  };

  service.completeLegacyDiscordMigration = (input) => {
    const value = objectValue(input, 'migration completion');
    allowedKeys(value, ['configDigest', 'sourceDigest', 'verifiedChannelCount', 'verifiedOccurrenceCount', 'completionRevision', 'verifiedAt', 'folderBindings'], 'migration completion');
    const configDigest = requiredString(value.configDigest, 'configDigest');
    const sourceDigest = requiredString(value.sourceDigest, 'sourceDigest');
    const verifiedChannelCount = integerValue(value.verifiedChannelCount, 'verifiedChannelCount', { minimum: 0 });
    const verifiedOccurrenceCount = integerValue(value.verifiedOccurrenceCount, 'verifiedOccurrenceCount', { minimum: 0 });
    const completionRevision = integerValue(value.completionRevision, 'completionRevision', { minimum: 1 });
    const verifiedAt = timestamp(value.verifiedAt, 'verifiedAt');
    return mutate(null, (db) => {
      const existing = db.prepare('SELECT * FROM migration_completion WHERE completion_id = ?').get('legacy-discord-v1');
      if (existing) {
        if (existing.config_digest !== configDigest || existing.source_digest !== sourceDigest || existing.completion_revision !== completionRevision) throw new CommandCenterMetadataError('conflict', 'Migration completion identity cannot be changed.');
        return mapMigrationCompletion(existing);
      }
      const channels = db.prepare('SELECT * FROM migration_channels').all();
      if (channels.length === 0 || channels.some((row) => row.phase !== 'complete')) throw new CommandCenterMetadataError('conflict', 'Migration completion requires every channel to pass verification.');
      if (channels.length !== verifiedChannelCount || channels.reduce((sum, row) => sum + row.expected_count, 0) !== verifiedOccurrenceCount) throw new CommandCenterMetadataError('conflict', 'Migration completion counts do not match verified channels.');
      if (!Array.isArray(value.folderBindings) || value.folderBindings.length !== channels.length || new Set(value.folderBindings.map(binding => binding.referenceId)).size !== channels.length) throw new CommandCenterMetadataError('source-recovery', 'Migration completion requires the exact verified Note Folder set.');
      for (const row of channels) {
        assertMigrationFolderBinding(db, row.note_folder_reference_id, value.folderBindings.find(binding => binding.referenceId === row.note_folder_reference_id));
        const topic = db.prepare('SELECT lifecycle FROM topics WHERE topic_id = ?').get(row.topic_id);
        if (!topic || topic.lifecycle !== 'active') throw new CommandCenterMetadataError('conflict', 'Migration Topic binding is missing or already rebound.');
        const references = db.prepare('SELECT * FROM source_references WHERE topic_id = ? ORDER BY reference_id').all(row.topic_id);
        const folder = references.filter((reference) => reference.reference_id === row.note_folder_reference_id && reference.source_system === 'obsidian' && reference.source_kind === 'note_folder');
        const session = references.filter((reference) => reference.reference_id === row.session_reference_id && reference.source_system === 'openclaw' && reference.source_kind === 'session');
        const sessionState = db.prepare('SELECT * FROM session_state WHERE reference_id = ?').get(row.session_reference_id);
        if (folder.length !== 1 || session.length !== 1 || session[0].external_source_id !== `agent:main:command-center:legacy-discord:${row.source_channel_id}` || !sessionState || sessionState.session_id !== row.session_id || sessionState.status !== 'open' || sessionState.is_primary !== 1) throw new CommandCenterMetadataError('conflict', 'Migration completion requires exact authoritative Topic bindings.');
      }
      db.prepare('INSERT INTO migration_completion (completion_id, schema_version, config_digest, source_digest, verified_channel_count, verified_occurrence_count, completion_revision, verified_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run('legacy-discord-v1', 1, configDigest, sourceDigest, verifiedChannelCount, verifiedOccurrenceCount, completionRevision, verifiedAt);
      db.prepare('DELETE FROM migration_channels').run();
      db.prepare('DELETE FROM migration_state').run();
      return mapMigrationCompletion(db.prepare('SELECT * FROM migration_completion WHERE completion_id = ?').get('legacy-discord-v1'));
    });
  };

  service.recordActivity = input => mutate(null, db => writeActivity(db, input));
  function writeActivity(db, input) {
    const value = objectValue(input, 'Activity record');
    allowedKeys(value, ['activityId', 'topicId', 'logicalOperationId', 'transportRequestId', 'operationKind', 'outcome', 'observedRevision', 'createdAt', 'updatedAt'], 'Activity record');
    const activityId = requiredString(value.activityId, 'activityId');
    const logicalOperationId = requiredString(value.logicalOperationId, 'logicalOperationId');
    const transportRequestId = requiredString(value.transportRequestId, 'transportRequestId');
    const operationKind = requiredString(value.operationKind, 'operationKind');
    const outcome = enumValue(value.outcome, ['applied', 'failed', 'not-applied', 'conflict', 'unknown'], 'outcome');
    const topicId = value.topicId === undefined || value.topicId === null ? null : requiredString(value.topicId, 'topicId');
    const createdAt = timestamp(value.createdAt, 'createdAt');
    const updatedAt = timestamp(value.updatedAt, 'updatedAt', createdAt);
    if (topicId !== null && !db.prepare('SELECT 1 FROM topics WHERE topic_id = ?').get(topicId)) throw new CommandCenterMetadataError('not-found', 'Topic was not found.');
    const existing = db.prepare('SELECT * FROM activity_records WHERE logical_operation_id = ?').get(logicalOperationId);
    if (existing && (existing.topic_id !== topicId || existing.operation_kind !== operationKind)) throw new CommandCenterMetadataError('conflict', 'Activity logical operation identity cannot be rebound.');
    db.prepare(`INSERT INTO activity_records
      (activity_id, topic_id, logical_operation_id, transport_request_id, operation_kind, outcome, observed_revision, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(logical_operation_id) DO UPDATE SET
        transport_request_id = excluded.transport_request_id,
        outcome = CASE WHEN activity_records.outcome IN ('unknown', 'not-applied') THEN excluded.outcome ELSE activity_records.outcome END,
        observed_revision = CASE WHEN activity_records.outcome IN ('unknown', 'not-applied') THEN excluded.observed_revision ELSE activity_records.observed_revision END,
        updated_at = CASE WHEN activity_records.outcome IN ('unknown', 'not-applied') THEN excluded.updated_at ELSE activity_records.updated_at END`).run(activityId, topicId, logicalOperationId, transportRequestId, operationKind, outcome, value.observedRevision ?? null, createdAt, updatedAt);
    return mapActivity(db.prepare('SELECT * FROM activity_records WHERE logical_operation_id = ?').get(logicalOperationId));
  }
  service.getActivity = (activityId) => readOne('SELECT * FROM activity_records WHERE activity_id = ?', [requiredString(activityId, 'activityId')], mapActivity) || null;
  service.listActivity = (topicId = undefined) => topicId === undefined
    ? readMany('SELECT * FROM activity_records ORDER BY created_at, activity_id', [], mapActivity)
    : readMany('SELECT * FROM activity_records WHERE topic_id = ? ORDER BY created_at, activity_id', [requiredString(topicId, 'topicId')], mapActivity);

  // Topic Analysis and Review use their own closed, JSON-at-the-edge records.
  // The JSON columns are deliberately not a generic metadata escape hatch:
  // each public writer below has an explicit field allowlist and bounded data.
  service.getTopicAnalysisSettings = () => readOne('SELECT * FROM topic_analysis_settings WHERE settings_id = ?', ['global'], mapAnalysisSettings) || null;
  function writeAnalysisSettings(db, input) {
    allowedKeys(input, ['schemaVersion', 'settingsId', 'enabled', 'weekday', 'localTime', 'timeZone', 'revision', 'expectedRevision', 'nextDueAt', 'initialized', 'updatedAt'], 'Topic Analysis settings');
    if (input.schemaVersion !== 1 || (input.settingsId !== undefined && input.settingsId !== 'global')) throw new CommandCenterMetadataError('unsupported-version', 'Topic Analysis settings schemaVersion or identity is invalid.');
    const current = db.prepare('SELECT * FROM topic_analysis_settings WHERE settings_id = ?').get('global');
    if (current && input.expectedRevision !== undefined && input.expectedRevision !== current.revision) throw new CommandCenterMetadataError('conflict', 'Topic Analysis settings revision is stale.');
    const now = timestamp(input.updatedAt, 'updatedAt');
    const revision = input.revision ?? (current?.revision ?? 0) + 1;
    const nextDueAt = input.nextDueAt !== undefined ? input.nextDueAt : current?.next_due_at ?? null;
    const values = ['global', 1, input.enabled ?? (current ? current.enabled === 1 : true), input.weekday ?? (current?.weekday ?? 1), input.localTime ?? (current?.local_time ?? '07:00'), input.timeZone ?? (current?.time_zone ?? 'UTC'), revision, nextDueAt, input.initialized ?? (current?.initialized === 1 ? true : false), now];
    if (!Number.isInteger(values[3]) || values[3] < 1 || values[3] > 7 || typeof values[4] !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/u.test(values[4]) || typeof values[5] !== 'string' || !values[5].trim() || typeof values[2] !== 'boolean' || !Number.isInteger(values[6]) || values[6] < 1 || typeof values[8] !== 'boolean' || (values[7] !== null && (typeof values[7] !== 'string' || !Number.isFinite(Date.parse(values[7])))) ) throw new CommandCenterMetadataError('invalid-value', 'Topic Analysis settings are invalid.');
    try { new Intl.DateTimeFormat('en-US', { timeZone: values[5] }).format(); } catch { throw new CommandCenterMetadataError('invalid-value', 'Topic Analysis timeZone must be a valid IANA timezone.'); }
    db.prepare(`INSERT INTO topic_analysis_settings (settings_id, schema_version, enabled, weekday, local_time, time_zone, revision, next_due_at, initialized, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(settings_id) DO UPDATE SET enabled=excluded.enabled, weekday=excluded.weekday, local_time=excluded.local_time, time_zone=excluded.time_zone, revision=excluded.revision, next_due_at=excluded.next_due_at, initialized=excluded.initialized, updated_at=excluded.updated_at`).run(values[0], values[1], values[2] ? 1 : 0, values[3], values[4], values[5], values[6], values[7], values[8] ? 1 : 0, values[9]);
    return mapAnalysisSettings(db.prepare('SELECT * FROM topic_analysis_settings WHERE settings_id = ?').get('global'));
  }
  function pendingAnalysisSettingsUpdate(db) {
    const pending = db.prepare("SELECT * FROM operation_journal WHERE operation_kind = 'schedule.update' AND state <> 'applied' ORDER BY created_at, logical_operation_id LIMIT 2").all();
    if (pending.length > 1) throw new CommandCenterMetadataError('source-recovery', 'Multiple unresolved Topic Analysis Settings updates require recovery.');
    return pending[0] ?? null;
  }
  service.getPendingAnalysisSettingsUpdate = () => { assertOpen(); return mapOperation(pendingAnalysisSettingsUpdate(database)) ?? null; };
  service.setTopicAnalysisSettings = (input = {}) => mutate(null, (db) => {
    if (pendingAnalysisSettingsUpdate(db)) throw new CommandCenterMetadataError('conflict', 'An unresolved Topic Analysis Settings update owns the settings.');
    return writeAnalysisSettings(db, input);
  });
  service.beginAnalysisSettingsUpdate = (input = {}) => mutate(null, (db) => {
    allowedKeys(input, ['logicalOperationId', 'intentDigest', 'settings', 'declaration'], 'Topic Analysis Settings update');
    const id = requiredString(input.logicalOperationId, 'logicalOperationId');
    const intentDigest = requiredString(input.intentDigest, 'intentDigest');
    reconciliationClaims.assertChildClaim(db, { logicalOperationId: id }, true);
    const existing = db.prepare('SELECT * FROM operation_journal WHERE logical_operation_id = ?').get(id);
    if (existing) {
      if (existing.operation_kind !== 'schedule.update' || existing.intent_digest !== intentDigest) throw new CommandCenterMetadataError('intent-mismatch', 'Logical operation ID was reused with different Settings intent.');
      return mapOperation(existing);
    }
    if (pendingAnalysisSettingsUpdate(db)) throw new CommandCenterMetadataError('conflict', 'Another unresolved Topic Analysis Settings update owns the settings.');
    const current = db.prepare("SELECT * FROM topic_analysis_settings WHERE settings_id = 'global'").get();
    if (!current || input.settings?.expectedRevision !== current.revision || input.settings?.revision !== current.revision + 1) throw new CommandCenterMetadataError('conflict', 'Topic Analysis Settings revision is stale.');
    const settings = writeAnalysisSettings(db, input.settings);
    const declaration = objectValue(input.declaration, 'Topic Analysis Cron declaration');
    if (canonicalJson(declaration) !== canonicalJson(topicAnalysisCronDeclaration(settings))) throw new CommandCenterMetadataError('invalid-value', 'Topic Analysis Settings require their exact closed Cron declaration.');
    const envelope = JSON.stringify({ schemaVersion: 1, settings, declaration });
    if (Buffer.byteLength(envelope) > 16 * 1024) throw new CommandCenterMetadataError('invalid-value', 'Topic Analysis Settings intent exceeds its bound.');
    const now = timestamp(input.settings.updatedAt, 'updatedAt');
    db.prepare(`INSERT INTO operation_journal (logical_operation_id, transport_request_id, intent_digest, operation_kind, state, result_status, result_identity, observed_revision, created_at, updated_at)
      VALUES (?, ?, ?, 'schedule.update', 'pending', 'pending', ?, ?, ?, ?)`).run(id, id, intentDigest, envelope, String(settings.revision), now, now);
    return mapOperation(db.prepare('SELECT * FROM operation_journal WHERE logical_operation_id = ?').get(id));
  });
  service.completeAnalysisSettingsUpdate = (input = {}) => mutate(null, (db) => {
    allowedKeys(input, ['logicalOperationId', 'intentDigest', 'result'], 'Topic Analysis Settings completion');
    const id = requiredString(input.logicalOperationId, 'logicalOperationId');
    const existing = db.prepare('SELECT * FROM operation_journal WHERE logical_operation_id = ?').get(id);
    if (!existing || existing.operation_kind !== 'schedule.update' || existing.intent_digest !== input.intentDigest) throw new CommandCenterMetadataError('intent-mismatch', 'Topic Analysis Settings completion has no matching intent.');
    if (existing.state === 'applied') return mapOperation(existing);
    if (existing.state !== 'pending' || pendingAnalysisSettingsUpdate(db)?.logical_operation_id !== id) throw new CommandCenterMetadataError('source-recovery', 'Topic Analysis Settings completion lost its pending owner.');
    const envelope = jsonValue(existing.result_identity);
    const result = objectValue(input.result, 'Topic Analysis Settings result');
    allowedKeys(result, ['settings', 'declaration', 'job'], 'Topic Analysis Settings result');
    const current = mapAnalysisSettings(db.prepare("SELECT * FROM topic_analysis_settings WHERE settings_id = 'global'").get());
    if (envelope?.schemaVersion !== 1 || canonicalJson(envelope.settings) !== canonicalJson(current) || canonicalJson(result.settings) !== canonicalJson(envelope.settings) || canonicalJson(result.declaration) !== canonicalJson(envelope.declaration)) throw new CommandCenterMetadataError('conflict', 'Topic Analysis Settings completion does not match its frozen intent.');
    if (!isNonBlankString(result.job?.id) || !isNonBlankString(result.job?.configRevision) || Object.keys(envelope.declaration).some((field) => canonicalJson(result.job[field]) !== canonicalJson(envelope.declaration[field]))) throw new CommandCenterMetadataError('source-recovery', 'Topic Analysis Settings completion lacks exact Cron declaration proof.');
    const serialized = JSON.stringify(result);
    if (Buffer.byteLength(serialized) > 64 * 1024) throw new CommandCenterMetadataError('invalid-value', 'Topic Analysis Settings result exceeds its bound.');
    db.prepare("UPDATE operation_journal SET state = 'applied', result_status = 'applied', result_identity = ?, updated_at = ? WHERE logical_operation_id = ?").run(serialized, timestamp(undefined, 'updatedAt'), id);
    return mapOperation(db.prepare('SELECT * FROM operation_journal WHERE logical_operation_id = ?').get(id));
  });
  service.getTopicAnalysisRun = (runId) => readOne('SELECT * FROM topic_analysis_runs WHERE run_id = ?', [requiredString(runId, 'runId')], mapAnalysisRun) || null;
  service.listTopicAnalysisRuns = () => readMany('SELECT * FROM topic_analysis_runs ORDER BY started_at, run_id', [], mapAnalysisRun);
  service.recordTopicAnalysisRun = (input = {}) => mutate(null, db => writeAnalysisRun(db, input));
  function writeAnalysisRun(db, input) {
    allowedKeys(input, ['runId', 'schemaVersion', 'trigger', 'outcome', 'baselineCursor', 'successCursor', 'changedCount', 'evaluatedCount', 'proposalCount', 'retainedOverflowCount', 'startedAt', 'finishedAt', 'error'], 'Topic Analysis run');
    if (input.schemaVersion !== 1 || !['weekly', 'manual', 'catch-up'].includes(input.trigger) || !['running', 'success', 'failed'].includes(input.outcome)) throw new CommandCenterMetadataError('invalid-value', 'Topic Analysis run contract is invalid.');
    const runId = requiredString(input.runId, 'runId');
    const current = db.prepare('SELECT * FROM topic_analysis_runs WHERE run_id = ?').get(runId);
    const counts = [input.changedCount ?? 0, input.evaluatedCount ?? 0, input.proposalCount ?? 0, input.retainedOverflowCount ?? 0];
    if (counts.some((value) => !Number.isInteger(value) || value < 0) || (input.error !== undefined && (typeof input.error !== 'string' || input.error.length > 300))) throw new CommandCenterMetadataError('invalid-value', 'Topic Analysis run counts or error are invalid.');
    const values = [runId, 1, input.trigger, input.outcome, JSON.stringify(input.baselineCursor ?? {}), input.successCursor === undefined || input.successCursor === null ? null : JSON.stringify(input.successCursor), ...counts, strictInstant(input.startedAt, 'startedAt'), input.finishedAt === undefined || input.finishedAt === null ? null : strictInstant(input.finishedAt, 'finishedAt'), input.error ?? null];
    if (current && current.trigger !== input.trigger) throw new CommandCenterMetadataError('intent-mismatch', 'Analysis run identity cannot be rebound.');
    db.prepare(`INSERT INTO topic_analysis_runs (run_id, schema_version, trigger, outcome, baseline_cursor_json, success_cursor_json, changed_count, evaluated_count, proposal_count, retained_overflow_count, started_at, finished_at, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(run_id) DO UPDATE SET outcome=excluded.outcome, success_cursor_json=excluded.success_cursor_json, changed_count=excluded.changed_count, evaluated_count=excluded.evaluated_count, proposal_count=excluded.proposal_count, retained_overflow_count=excluded.retained_overflow_count, finished_at=excluded.finished_at, error=excluded.error`).run(...values);
    return mapAnalysisRun(db.prepare('SELECT * FROM topic_analysis_runs WHERE run_id = ?').get(runId));
  }
  service.getTopicAnalysisWatermark = (subjectId) => readOne('SELECT * FROM topic_analysis_watermarks WHERE subject_id = ?', [requiredString(subjectId, 'subjectId')], mapWatermark) || null;
  service.listTopicAnalysisWatermarks = () => readMany('SELECT * FROM topic_analysis_watermarks ORDER BY subject_type, subject_id', [], mapWatermark);
  service.setTopicAnalysisWatermarks = (items = []) => mutate(null, (db) => {
    if (!Array.isArray(items) || items.length > 5000) throw new CommandCenterMetadataError('invalid-value', 'Watermarks must be a bounded array.');
    for (const item of items) {
      allowedKeys(item, ['subjectId', 'subjectType', 'topicId', 'observedRevision', 'lastSuccessRunId', 'updatedAt'], 'watermark');
      if (!['topic', 'source'].includes(item.subjectType)) throw new CommandCenterMetadataError('invalid-value', 'Watermark subjectType is invalid.');
      if (typeof item.subjectId !== 'string' || !item.subjectId.trim() || (item.subjectType === 'topic' && item.subjectId !== `topic:${item.topicId}`) || (item.subjectType === 'source' && !item.subjectId.startsWith('source:'))) throw new CommandCenterMetadataError('invalid-value', 'Watermark subject identity is invalid.');
      if (item.lastSuccessRunId !== undefined && item.lastSuccessRunId !== null && !isNonBlankString(item.lastSuccessRunId)) throw new CommandCenterMetadataError('invalid-value', 'Watermark run identity is invalid.');
      db.prepare(`INSERT INTO topic_analysis_watermarks (subject_id, subject_type, topic_id, observed_revision, last_success_run_id, updated_at) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(subject_id) DO UPDATE SET subject_type=excluded.subject_type, topic_id=excluded.topic_id, observed_revision=excluded.observed_revision, last_success_run_id=excluded.last_success_run_id, updated_at=excluded.updated_at`).run(requiredString(item.subjectId, 'subjectId'), item.subjectType, requiredString(item.topicId, 'topicId'), requiredString(item.observedRevision, 'observedRevision'), item.lastSuccessRunId ?? null, timestamp(item.updatedAt, 'updatedAt'));
    }
    return service.listTopicAnalysisWatermarks();
  });
  service.getTopicAnalysisCursor = () => readOne('SELECT * FROM topic_analysis_cursors WHERE cursor_id = ?', ['global'], (row) => row && { cursorId: row.cursor_id, nextTopicId: row.next_topic_id, nextSourceId: row.next_source_id, updatedAt: row.updated_at }) || null;
  service.setTopicAnalysisCursor = (input = {}) => mutate(null, (db) => {
    allowedKeys(input, ['nextTopicId', 'nextSourceId', 'updatedAt'], 'analysis cursor');
    const now = timestamp(input.updatedAt, 'updatedAt');
    db.prepare(`INSERT INTO topic_analysis_cursors (cursor_id, next_topic_id, next_source_id, updated_at) VALUES ('global', ?, ?, ?)
      ON CONFLICT(cursor_id) DO UPDATE SET next_topic_id=excluded.next_topic_id, next_source_id=excluded.next_source_id, updated_at=excluded.updated_at`).run(input.nextTopicId ?? null, input.nextSourceId ?? null, now);
    return service.getTopicAnalysisCursor();
  });
  service.listTopicAnalysisEvidence = (proposalId, { currentOnly = false } = {}) => {
    const where = currentOnly ? ' AND current = 1' : '';
    return proposalId === undefined ? readMany(`SELECT * FROM topic_analysis_evidence WHERE 1 = 1${where} ORDER BY proposal_id, evidence_id`, [], mapEvidence) : readMany(`SELECT * FROM topic_analysis_evidence WHERE proposal_id = ?${where} ORDER BY evidence_id`, [requiredString(proposalId, 'proposalId')], mapEvidence);
  };
  service.setTopicAnalysisEvidence = (proposalId, items = []) => mutate(null, db => {
    writeAnalysisEvidence(db, proposalId, items);
    return service.listTopicAnalysisEvidence(proposalId);
  });
  function writeAnalysisEvidence(db, proposalId, items) {
    const id = requiredString(proposalId, 'proposalId');
    try { normalizeEvidenceFacts(items); } catch (error) { throw new CommandCenterMetadataError('invalid-value', error.message); }
    if (!db.prepare('SELECT 1 FROM topic_proposals WHERE proposal_id = ?').get(id)) throw new CommandCenterMetadataError('not-found', 'Topic proposal was not found.');
    if (new Set(items.map((item) => item?.evidenceId)).size !== items.length) throw new CommandCenterMetadataError('invalid-value', 'Evidence identities must be distinct.');
    db.prepare('UPDATE topic_analysis_evidence SET current = 0 WHERE proposal_id = ?').run(id);
    for (const item of items) {
      allowedKeys(item, ['evidenceId', 'sourceId', 'sourceRevision', 'fact', 'material', 'kind', 'observedAt'], 'evidence');
      const fact = requiredString(item.fact, 'fact').trim().replace(/\s+/gu, ' '); const sourceId = requiredString(item.sourceId, 'sourceId'); const sourceRevision = requiredString(item.sourceRevision, 'sourceRevision');
      if (!item.material || fact.length > 320 || (item.kind !== undefined && (typeof item.kind !== 'string' || !item.kind.trim() || item.kind.length > 80))) throw new CommandCenterMetadataError('invalid-value', 'Evidence must be material and bounded.');
      const reference = db.prepare('SELECT last_observed_revision FROM source_references WHERE reference_id = ?').get(sourceId);
      const locator = db.prepare('SELECT observed_revision FROM source_locators WHERE reference_id = ?').get(sourceId);
      if (!reference) throw new CommandCenterMetadataError('source-recovery', 'Evidence Source identity was not found.');
      const observed = locator?.observed_revision ?? reference.last_observed_revision ?? `unobserved:${sourceId}`;
      if (sourceRevision !== observed) throw new CommandCenterMetadataError('conflict', 'Evidence Source revision is stale.');
      const evidenceId = requiredString(item.evidenceId, 'evidenceId'); const existing = db.prepare('SELECT proposal_id, source_id, source_revision, fact, material, kind FROM topic_analysis_evidence WHERE evidence_id = ?').get(evidenceId);
      if (existing && (existing.proposal_id !== id || existing.source_id !== sourceId || existing.source_revision !== sourceRevision || existing.fact !== fact || existing.material !== 1 || existing.kind !== (item.kind ?? null))) throw new CommandCenterMetadataError('intent-mismatch', 'Evidence identity cannot be rebound.');
      db.prepare(`INSERT INTO topic_analysis_evidence (evidence_id, proposal_id, source_id, source_revision, fact, material, kind, observed_at, current) VALUES (?, ?, ?, ?, ?, 1, ?, ?, 1)
        ON CONFLICT(evidence_id) DO UPDATE SET proposal_id=excluded.proposal_id, source_id=excluded.source_id, source_revision=excluded.source_revision, fact=excluded.fact, material=excluded.material, kind=excluded.kind, observed_at=excluded.observed_at, current=1`).run(requiredString(item.evidenceId, 'evidenceId'), id, sourceId, sourceRevision, fact, item.kind ?? null, strictInstant(item.observedAt, 'observedAt'));
    }
  }
  service.getTopicProposal = (proposalId) => readOne('SELECT * FROM topic_proposals WHERE proposal_id = ?', [requiredString(proposalId, 'proposalId')], mapTopicProposal) || null;
  service.listTopicProposals = () => readMany('SELECT * FROM topic_proposals ORDER BY proposal_id', [], mapTopicProposal);
  service.saveTopicProposal = (input = {}) => mutate(null, db => writeTopicProposal(db, input));
  function writeTopicProposal(db, input) {
    const allowed = ['schemaVersion', 'proposalId', 'revision', 'predecessorId', 'successorId', 'operation', 'affectedTopicIds', 'affectedSourceIds', 'plannedSourceIds', 'before', 'after', 'rationale', 'provenance', 'searchRetrievalConsequences', 'dependencies', 'blockers', 'reversibility', 'materialEvidenceDigest', 'state', 'decisionRevision', 'suppressedDigest', 'createdAt', 'updatedAt'];
    allowedKeys(input, allowed, 'Topic proposal');
    if (input.schemaVersion !== 1 || !['create', 'archive', 'restore', 'recategorize'].includes(input.operation) || !['pending', 'approved', 'adjusted', 'kept', 'suppressed', 'superseded', 'applied', 'failed', 'blocked'].includes(input.state)) throw new CommandCenterMetadataError('invalid-value', 'Topic proposal contract is invalid.');
    const id = requiredString(input.proposalId, 'proposalId');
    const affectedTopicIds = sanitizedPublicValue(input.affectedTopicIds ?? [], 'affectedTopicIds', { maxString: 160 }); const affectedSourceIds = sanitizedPublicValue(input.affectedSourceIds ?? [], 'affectedSourceIds', { maxString: 160 }); const plannedSourceIds = sanitizedPublicValue(input.plannedSourceIds ?? [], 'plannedSourceIds', { maxString: 160 });
    const before = sanitizedPublicValue(input.before ?? {}, 'before'); const after = sanitizedPublicValue(input.after ?? {}, 'after'); const rationale = sanitizedPublicValue(input.rationale, 'rationale', { maxString: 2000 }); const provenance = sanitizedPublicValue(input.provenance ?? {}, 'provenance'); const consequences = sanitizedPublicValue(input.searchRetrievalConsequences ?? {}, 'searchRetrievalConsequences'); const dependencies = sanitizedPublicValue(input.dependencies ?? [], 'dependencies', { maxString: 160 }); const blockers = sanitizedPublicValue(input.blockers ?? [], 'blockers'); const reversibility = sanitizedPublicValue(input.reversibility ?? {}, 'reversibility');
    const identity = proposalIdentity({ operation: input.operation, affectedTopicIds, affectedSourceIds, plannedSourceIds, before, after });
    if (id !== identity) throw new CommandCenterMetadataError('identity-change', 'Topic proposal identity is not canonical.');
    const current = db.prepare('SELECT * FROM topic_proposals WHERE proposal_id = ?').get(id);
    if (current && input.revision < current.revision) throw new CommandCenterMetadataError('conflict', 'Topic proposal revision is stale.');
    const createdAt = current?.created_at ?? timestamp(input.createdAt, 'createdAt'); const updatedAt = timestamp(input.updatedAt, 'updatedAt', createdAt);
    db.prepare(`INSERT INTO topic_proposals (proposal_id, schema_version, revision, predecessor_id, successor_id, operation, affected_topic_ids_json, affected_source_ids_json, planned_source_ids_json, before_json, after_json, rationale, provenance_json, consequences_json, dependencies_json, blockers_json, reversibility_json, material_digest, state, decision_revision, suppressed_digest, created_at, updated_at) VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(proposal_id) DO UPDATE SET revision=excluded.revision, predecessor_id=excluded.predecessor_id, successor_id=excluded.successor_id, operation=excluded.operation, affected_topic_ids_json=excluded.affected_topic_ids_json, affected_source_ids_json=excluded.affected_source_ids_json, planned_source_ids_json=excluded.planned_source_ids_json, before_json=excluded.before_json, after_json=excluded.after_json, rationale=excluded.rationale, provenance_json=excluded.provenance_json, consequences_json=excluded.consequences_json, dependencies_json=excluded.dependencies_json, blockers_json=excluded.blockers_json, reversibility_json=excluded.reversibility_json, material_digest=excluded.material_digest, state=excluded.state, decision_revision=excluded.decision_revision, suppressed_digest=excluded.suppressed_digest, updated_at=excluded.updated_at`).run(id, input.revision ?? (current?.revision ?? 0) + 1, input.predecessorId ?? current?.predecessor_id ?? null, input.successorId ?? current?.successor_id ?? null, input.operation, JSON.stringify(affectedTopicIds), JSON.stringify(affectedSourceIds), JSON.stringify(plannedSourceIds), JSON.stringify(before), JSON.stringify(after), rationale, JSON.stringify(provenance), JSON.stringify(consequences), JSON.stringify(dependencies), JSON.stringify(blockers), JSON.stringify(reversibility), requiredString(input.materialEvidenceDigest, 'materialEvidenceDigest'), input.state, input.decisionRevision ?? null, input.suppressedDigest ?? null, createdAt, updatedAt);
    return mapTopicProposal(db.prepare('SELECT * FROM topic_proposals WHERE proposal_id = ?').get(id));
  }
  // A manual check only needs the authoritative Topic and its single verified
  // Folder binding. Neither the locator path nor any Note content is input.
  service.getManualAnalysisBasis = topicId => {
    const topic = service.getTopic(topicId);
    const [source, other] = readMany(`SELECT r.reference_id AS referenceId, l.observed_revision AS observedRevision, l.locator_version AS locatorVersion
      FROM source_references r LEFT JOIN source_locators l ON l.reference_id=r.reference_id
      WHERE r.topic_id=? AND r.source_system='obsidian' AND r.source_kind='note_folder' LIMIT 2`, [topicId], row => row);
    if (!topic || topic.lifecycle !== 'active' || other || !isNoteFolderIdentity(source?.observedRevision) ||
      readOne("SELECT 1 FROM source_recovery WHERE topic_id=? AND source_kind='note_folder' AND state='required' LIMIT 1", [topicId], Boolean)) return null;
    return { topic, source };
  };
  service.getLatestManualAnalysis = topicId => readOne(`SELECT r.* FROM activity_records a
    JOIN topic_analysis_runs r ON r.run_id=a.transport_request_id
    WHERE a.topic_id=? AND a.operation_kind='topic-analysis.run' AND r.trigger='manual'
    ORDER BY a.rowid DESC LIMIT 1`, [requiredString(topicId, 'topicId')], mapAnalysisRun) || null;

  // Completion consumes the coordinator's exact pending receipt, including
  // the Topic-bound intent. A crash cannot leave a proposal without a run.
  service.commitManualTopicAnalysis = ({ logicalOperationId, basis, runId, startedAt, finishedAt, publication, error }, assertCurrent) => mutate('analysis', db => {
    const { topic, source } = basis;
    const topicId = topic.topicId;
    const intent = sha256({ action: 'analysis.run', topicId, referenceId: null, input: { input: {} } });
    if (canonicalJson(service.getManualAnalysisBasis(topicId)) !== canonicalJson(basis) || topic.paraCategory === 'archive') throw new CommandCenterMetadataError('conflict', 'The manual Topic Analysis basis changed.');
    if (service.getTopicAnalysisRun(runId) || service.getActivity(`activity:topic-analysis:${runId}`)) throw new CommandCenterMetadataError('conflict', 'This Topic Analysis already completed.');
    const receipt = db.prepare(`UPDATE operation_journal SET state='applied', result_status='applied', result_identity=?, observed_revision=?, updated_at=?
      WHERE logical_operation_id=? AND operation_kind='analysis.run' AND state='pending' AND intent_digest=?`).run(runId, runId, finishedAt, logicalOperationId, intent);
    if (receipt.changes !== 1) throw new CommandCenterMetadataError('intent-mismatch', 'Topic Analysis requires its exact pending receipt.');
    const baselineCursor = { topicId, basisDigest: sha256(basis) };
    const changedCount = service.getLatestManualAnalysis(topicId)?.baselineCursor?.basisDigest === baselineCursor.basisDigest ? 0 : 1;
    const successCursor = error ? null : {};
    if (!error) {
      // Only retire the previous pending directive for this exact Topic.
      // Decisions, unrelated proposals and their provenance stay untouched.
      const [prior, other] = db.prepare(`SELECT proposal_id FROM topic_proposals
        WHERE state='pending' AND affected_topic_ids_json=? AND json_extract(provenance_json,'$.provider')='command-center-explicit-topic-directive'
        LIMIT 2`).all(JSON.stringify([topicId]));
      if (other) throw new CommandCenterMetadataError('conflict', 'Topic Analysis found ambiguous pending directives.');
      if (prior && prior.proposal_id !== publication?.next.proposalId) {
        db.prepare("UPDATE topic_proposals SET state='superseded', updated_at=? WHERE proposal_id=?").run(finishedAt, prior.proposal_id);
      }
    }
    if (publication) {
      const { next, existing, evidenceFacts } = publication;
      if (error || next.state !== 'pending' || next.affectedTopicIds.length !== 1 || next.affectedTopicIds[0] !== topicId ||
          next.affectedSourceIds.length !== 1 || next.affectedSourceIds[0] !== source.referenceId || next.plannedSourceIds.length ||
          evidenceFacts.length !== 1 || evidenceFacts[0].sourceId !== source.referenceId || evidenceFacts[0].sourceRevision !== source.observedRevision ||
          canonicalJson(service.getTopicProposal(next.proposalId)) !== canonicalJson(existing)) throw new CommandCenterMetadataError('conflict', 'The manual Topic Analysis proposal changed.');
      const proposal = writeTopicProposal(db, { ...next, createdAt: finishedAt, updatedAt: finishedAt });
      writeAnalysisEvidence(db, proposal.proposalId, evidenceFacts);
      successCursor.proposalId = proposal.proposalId;
      successCursor.proposalDigest = sha256({ proposal, evidenceFacts });
    }
    const run = writeAnalysisRun(db, { schemaVersion: 1, trigger: 'manual', runId, startedAt, finishedAt, baselineCursor, successCursor,
      outcome: error ? 'failed' : 'success', changedCount, evaluatedCount: error ? 0 : 1, proposalCount: publication ? 1 : 0, error });
    writeActivity(db, { activityId: `activity:topic-analysis:${runId}`, topicId, logicalOperationId: `topic-analysis:${runId}`,
      transportRequestId: runId, operationKind: 'topic-analysis.run', outcome: error ? 'failed' : 'applied',
      observedRevision: JSON.stringify({ sourceReferenceId: source.referenceId, sourceRevision: source.observedRevision }), createdAt: finishedAt, updatedAt: finishedAt });
    if (typeof assertCurrent !== 'function' || assertCurrent()?.then) throw new CommandCenterMetadataError('unauthenticated', 'Topic Analysis requires synchronous current authority.');
    return run;
  });
  service.getTopicReview = () => readOne('SELECT * FROM topic_reviews WHERE review_id = ?', ['topic-review:global'], mapTopicReview) || null;
  service.saveTopicReview = (input = {}) => mutate(null, (db) => {
    allowedKeys(input, ['schemaVersion', 'episodeRevision', 'state', 'snoozedUntil', 'groups', 'retainedBlockers', 'applicationSummary', 'updatedAt'], 'Topic Review');
    if (input.schemaVersion !== 1 || !['Active', 'Snoozed', 'Resolved'].includes(input.state)) throw new CommandCenterMetadataError('invalid-value', 'Topic Review contract is invalid.');
    const current = db.prepare('SELECT * FROM topic_reviews WHERE review_id = ?').get('topic-review:global');
    const revision = input.episodeRevision ?? (current?.episode_revision ?? 0) + 1; const now = timestamp(input.updatedAt, 'updatedAt');
    db.prepare(`INSERT INTO topic_reviews (review_id, schema_version, episode_revision, state, snoozed_until, groups_json, retained_blockers_json, application_summary_json, updated_at) VALUES ('topic-review:global', 1, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(review_id) DO UPDATE SET episode_revision=excluded.episode_revision, state=excluded.state, snoozed_until=excluded.snoozed_until, groups_json=excluded.groups_json, retained_blockers_json=excluded.retained_blockers_json, application_summary_json=excluded.application_summary_json, updated_at=excluded.updated_at`).run(revision, input.state, input.snoozedUntil ?? current?.snoozed_until ?? null, JSON.stringify(input.groups ?? []), JSON.stringify(input.retainedBlockers ?? []), JSON.stringify(input.applicationSummary ?? {}), now);
    return mapTopicReview(db.prepare('SELECT * FROM topic_reviews WHERE review_id = ?').get('topic-review:global'));
  });
  service.getTopicApplicationPlan = (applicationId) => readOne('SELECT * FROM topic_application_plans WHERE application_id = ?', [requiredString(applicationId, 'applicationId')], mapApplicationPlan) || null;
  service.listTopicApplicationPlans = () => readMany('SELECT * FROM topic_application_plans ORDER BY created_at, application_id', [], mapApplicationPlan);
  service.saveTopicApplicationPlan = (input = {}) => mutate(null, (db) => {
    allowedKeys(input, ['applicationId', 'schemaVersion', 'planRevision', 'reviewRevision', 'currentProposalRevisions', 'approvedProposalRevisions', 'dependencies', 'status', 'outcomes', 'createdAt', 'updatedAt'], 'Application plan');
    if (input.schemaVersion !== 1 || !Number.isInteger(input.reviewRevision) || input.reviewRevision < 0 || !Array.isArray(input.currentProposalRevisions) || !['preview', 'running', 'complete', 'failed'].includes(input.status)) throw new CommandCenterMetadataError('invalid-value', 'Application plan contract is invalid.');
    const id = requiredString(input.applicationId, 'applicationId'); const current = db.prepare('SELECT * FROM topic_application_plans WHERE application_id = ?').get(id); const now = timestamp(input.updatedAt, 'updatedAt');
    if (current && (current.plan_revision !== input.planRevision || current.review_revision !== input.reviewRevision || current.current_proposals_json !== JSON.stringify(input.currentProposalRevisions) || current.approved_proposals_json !== JSON.stringify(input.approvedProposalRevisions ?? []) || current.dependencies_json !== JSON.stringify(input.dependencies ?? {}))) throw new CommandCenterMetadataError('conflict', 'Application plans are immutable once created.');
    db.prepare(`INSERT INTO topic_application_plans (application_id, schema_version, plan_revision, review_revision, current_proposals_json, approved_proposals_json, dependencies_json, status, outcomes_json, created_at, updated_at) VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(application_id) DO UPDATE SET plan_revision=excluded.plan_revision, review_revision=excluded.review_revision, current_proposals_json=excluded.current_proposals_json, approved_proposals_json=excluded.approved_proposals_json, dependencies_json=excluded.dependencies_json, status=excluded.status, outcomes_json=excluded.outcomes_json, updated_at=excluded.updated_at`).run(id, requiredString(input.planRevision, 'planRevision'), input.reviewRevision, JSON.stringify(input.currentProposalRevisions), JSON.stringify(input.approvedProposalRevisions ?? []), JSON.stringify(input.dependencies ?? {}), input.status, JSON.stringify(input.outcomes ?? {}), current?.created_at ?? now, now);
    return mapApplicationPlan(db.prepare('SELECT * FROM topic_application_plans WHERE application_id = ?').get(id));
  });
  service.listTopicApplicationSteps = (applicationId) => readMany('SELECT * FROM topic_application_steps WHERE application_id = ? ORDER BY step_id', [requiredString(applicationId, 'applicationId')], mapApplicationStep);
  service.saveTopicApplicationStep = (input = {}) => mutate(null, (db) => {
    allowedKeys(input, ['applicationId', 'stepId', 'proposalId', 'logicalOperationId', 'operationKind', 'intent', 'preconditions', 'compensation', 'state', 'outcome', 'updatedAt'], 'Application step');
    if (!['pending', 'running', 'applied', 'failed', 'blocked', 'compensated', 'source-recovery', 'ambiguous'].includes(input.state)) throw new CommandCenterMetadataError('invalid-value', 'Application step state is invalid.');
    const existing = db.prepare('SELECT * FROM topic_application_steps WHERE application_id = ? AND step_id = ?').get(requiredString(input.applicationId, 'applicationId'), requiredString(input.stepId, 'stepId'));
    if (existing && (existing.proposal_id !== input.proposalId || existing.logical_operation_id !== input.logicalOperationId || existing.intent_json !== JSON.stringify(input.intent ?? {}) || existing.preconditions_json !== JSON.stringify(input.preconditions ?? {}) || existing.compensation_json !== JSON.stringify(input.compensation ?? {}))) throw new CommandCenterMetadataError('intent-mismatch', 'Application step intent is immutable.');
    db.prepare(`INSERT INTO topic_application_steps (application_id, step_id, proposal_id, logical_operation_id, operation_kind, intent_json, preconditions_json, compensation_json, state, outcome_json, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(application_id, step_id) DO UPDATE SET state=excluded.state, outcome_json=excluded.outcome_json, updated_at=excluded.updated_at`).run(requiredString(input.applicationId, 'applicationId'), requiredString(input.stepId, 'stepId'), requiredString(input.proposalId, 'proposalId'), requiredString(input.logicalOperationId, 'logicalOperationId'), requiredString(input.operationKind, 'operationKind'), JSON.stringify(input.intent ?? {}), JSON.stringify(input.preconditions ?? {}), JSON.stringify(input.compensation ?? {}), input.state, input.outcome === undefined ? null : JSON.stringify(input.outcome), timestamp(input.updatedAt, 'updatedAt'));
    return mapApplicationStep(db.prepare('SELECT * FROM topic_application_steps WHERE application_id = ? AND step_id = ?').get(input.applicationId, input.stepId));
  });

  service.setSourceLocator = (input = {}) => mutate(null, (db) => {
    const referenceId = requiredString(input.referenceId, 'referenceId');
    if (!db.prepare('SELECT 1 FROM source_references WHERE reference_id = ?').get(referenceId)) throw new CommandCenterMetadataError('not-found', 'Source Reference was not found.');
    const existing = db.prepare('SELECT * FROM source_locators WHERE reference_id = ?').get(referenceId);
    const locatorVersion = input.locatorVersion ?? (existing ? existing.locator_version + (existing.locator === input.locator && existing.observed_revision === (input.observedRevision ?? null) ? 0 : 1) : 1);
    if (existing && input.locatorVersion !== undefined && input.locatorVersion < existing.locator_version) throw new CommandCenterMetadataError('conflict', 'Source locator revision is stale.');
    db.prepare(`INSERT INTO source_locators (reference_id, locator, locator_version, ownership, observed_revision, updated_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(reference_id) DO UPDATE SET locator = excluded.locator, locator_version = excluded.locator_version, ownership = excluded.ownership, observed_revision = excluded.observed_revision, updated_at = excluded.updated_at`).run(referenceId, requiredString(input.locator, 'locator'), integerValue(locatorVersion, 'locatorVersion', { minimum: 1 }), input.ownership ?? existing?.ownership ?? 'external', input.observedRevision ?? null, timestamp(input.updatedAt, 'updatedAt'));
    return mapLocator(db.prepare('SELECT * FROM source_locators WHERE reference_id = ?').get(referenceId));
  });
  service.bindProvisioningNoteFolder = (input = {}, assertCurrent) => mutate('notes', (db) => {
    const check = () => { if (assertCurrent !== undefined && (typeof assertCurrent !== 'function' || assertCurrent()?.then)) throw new CommandCenterMetadataError('provisioning-authority-unavailable', 'Folder binding requires synchronous current authority.'); };
    check();
    const topicId = requiredString(input.topicId, 'topicId');
    const referenceId = `note-folder:${topicId}`;
    const topic = db.prepare('SELECT * FROM topics WHERE topic_id = ?').get(topicId);
    if (!topic || topic.lifecycle !== 'provisioning' || topic.activated_at !== null || topic.revision !== input.expectedRevision || topic.name !== input.name || topic.para_category !== input.paraCategory) throw new CommandCenterMetadataError('conflict', 'The original provisioning Topic basis changed.');
    const locator = requiredString(input.locator, 'locator');
    const observedRevision = requiredString(input.observedRevision, 'observedRevision');
    if (!path.isAbsolute(locator) || path.resolve(locator) !== locator || !isNoteFolderIdentity(observedRevision)) throw new CommandCenterMetadataError('invalid-value', 'Folder binding requires a verified canonical marker-backed locator.');
    const conditional = db.prepare("SELECT logical_operation_id,intent_json FROM topic_operations WHERE topic_id=? AND operation_kind='topics.create'").all(topicId)
      .map(row => ({ id: row.logical_operation_id, intent: JSON.parse(row.intent_json) })).filter(row => row.intent.primaryMode === CONDITIONAL_PRIMARY_MODE);
    if (conditional.length) {
      if (typeof assertCurrent !== 'function') throw new CommandCenterMetadataError('provisioning-authority-unavailable', 'Conditional Folder binding requires current authority.');
      const original = conditional[0].intent;
      if (conditional.length !== 1 || original.topicId !== topicId || original.name !== input.name || original.paraCategory !== input.paraCategory || original.folderPath !== locator || input.expectedRevision !== 0) throw new CommandCenterMetadataError('provisioning-primary-conflict', 'Conditional Folder binding must retain its original intent.');
    }
    assertConditionalFolderClaims(db, locator, conditional[0]?.id, CommandCenterMetadataError);
    const overlapsFolder = other => [path.relative(other, locator), path.relative(locator, other)].some(relative => relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)));
    if (service.listTopicBootstraps().some(row => overlapsFolder(row.intent.folder.path))) throw new CommandCenterMetadataError('preparation-folder-conflict', 'A bootstrap owns this Note Folder.');
    const current = db.prepare('SELECT * FROM source_locators WHERE reference_id = ?').get(referenceId);
    if ((current?.locator_version ?? 0) !== input.expectedLocatorVersion || (current?.observed_revision ?? null) !== input.expectedSourceRevision || (current && (current.locator !== locator || current.observed_revision !== observedRevision))) throw new CommandCenterMetadataError('conflict', 'The original provisioning Folder binding changed.');
    const reference = db.prepare('SELECT * FROM source_references WHERE reference_id = ?').get(referenceId);
    if (reference && (reference.topic_id !== topicId || reference.source_system !== 'obsidian' || reference.source_kind !== 'note_folder' || reference.external_source_id !== referenceId)) throw new CommandCenterMetadataError('conflict', 'The provisioning Source Reference has a different owner.');
    const other = db.prepare(`SELECT reference.reference_id FROM source_references AS reference LEFT JOIN source_locators AS locator ON locator.reference_id = reference.reference_id
      WHERE reference.source_system = 'obsidian' AND reference.source_kind = 'note_folder' AND reference.reference_id <> ?
      AND (reference.topic_id = ? OR COALESCE(locator.locator, reference.external_source_id) = ?) LIMIT 1`).get(referenceId, topicId, locator);
    if (other) throw new CommandCenterMetadataError('conflict', 'The Topic or Note Folder already has another binding owner.');
    const now = timestamp(input.updatedAt, 'updatedAt');
    if (!reference) insertSourceReference(db, referenceInput({ version: 1, referenceId, topicId, sourceSystem: 'obsidian', sourceKind: 'note_folder', externalSourceId: referenceId }), now);
    if (!current) db.prepare('INSERT INTO source_locators (reference_id, locator, locator_version, ownership, observed_revision, updated_at) VALUES (?, ?, 1, ?, ?, ?)').run(referenceId, locator, input.ownership ?? 'external', observedRevision, now);
    // Retried binding may fill a legacy partial record, but never reset a
    // convention explicitly customized since the original enrollment.
    const convention = db.prepare('INSERT INTO source_convention_state (reference_id, aspect, state, expected_value, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(reference_id, aspect) DO NOTHING');
    const conventionState = input.managedConvention === false ? 'customized' : 'managed';
    convention.run(referenceId, 'name', conventionState, input.managedConvention === false ? path.basename(locator) : input.name, now);
    convention.run(referenceId, 'location', conventionState, locator, now);
    check();
    return mapLocator(db.prepare('SELECT * FROM source_locators WHERE reference_id = ?').get(referenceId));
  });
  function relocateNoteFolder(db, input = {}) {
    const folder = db.prepare('SELECT * FROM source_references WHERE reference_id = ?').get(requiredString(input.referenceId, 'referenceId'));
    const current = db.prepare('SELECT * FROM source_locators WHERE reference_id = ?').get(input.referenceId);
    if (!folder || folder.source_system !== 'obsidian' || folder.source_kind !== 'note_folder' || !current) throw new CommandCenterMetadataError('not-found', 'The exact Note Folder binding was not found.');
    const from = requiredString(input.from, 'from');
    const to = requiredString(input.to, 'to');
    if (!path.isAbsolute(from) || !path.isAbsolute(to) || from === to) throw new CommandCenterMetadataError('invalid-value', 'Note Folder relocation requires distinct absolute locators.');
    if (current.locator !== from || current.locator_version !== input.expectedLocatorVersion || current.observed_revision !== input.expectedSourceRevision) throw new CommandCenterMetadataError('conflict', 'Note Folder locator revision is stale.');
    const notes = db.prepare(`SELECT reference.*, locator.locator, locator.locator_version, locator.ownership, locator.observed_revision AS locator_revision
      FROM source_references AS reference LEFT JOIN source_locators AS locator ON locator.reference_id = reference.reference_id
      WHERE reference.source_system = 'obsidian' AND reference.source_kind = 'note'`).all();
    const moves = [];
    for (const note of notes) {
      if (note.topic_id !== folder.topic_id) continue;
      const effective = note.locator ?? note.external_source_id;
      if (!path.isAbsolute(effective)) continue;
      const relative = path.relative(from, effective);
      if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) continue;
      moves.push({ note, destination: `${to.replace(/[\\/]+$/u, '')}/${relative.split(path.sep).join('/')}` });
    }
    const destinations = new Set();
    const movingIds = new Set(moves.map(({ note }) => note.reference_id));
    const stationary = new Set(notes.filter((note) => !movingIds.has(note.reference_id)).map((note) => path.resolve(note.locator ?? note.external_source_id)));
    for (const { destination } of moves) {
      const exact = path.resolve(destination);
      if (destinations.has(exact) || stationary.has(exact)) throw new CommandCenterMetadataError('conflict', 'A relocated Note destination is already owned or ambiguous.');
      destinations.add(exact);
    }
    const now = timestamp(input.updatedAt, 'updatedAt');
    const save = db.prepare(`INSERT INTO source_locators (reference_id, locator, locator_version, ownership, observed_revision, updated_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(reference_id) DO UPDATE SET locator=excluded.locator, locator_version=excluded.locator_version, ownership=excluded.ownership, observed_revision=excluded.observed_revision, updated_at=excluded.updated_at`);
    for (const { note, destination } of moves) save.run(note.reference_id, destination, (note.locator_version ?? 0) + 1, note.ownership ?? 'external', note.locator_revision ?? note.last_observed_revision, now);
    save.run(folder.reference_id, to, current.locator_version + 1, current.ownership, current.observed_revision, now);
    return mapLocator(db.prepare('SELECT * FROM source_locators WHERE reference_id = ?').get(folder.reference_id));
  }
  service.relocateNoteFolder = (input = {}) => mutate('notes', db => relocateNoteFolder(db, input));
  // One SQLite statement sees both the immutable identity and the current path.
  // Return every match so the Note owner can still reject ambiguous bindings.
  service.listTopicFileBindings = (topicId, locator) => readMany(`
    SELECT reference.*, COALESCE(current.locator, reference.external_source_id) AS effective_locator
    FROM source_references AS reference
    LEFT JOIN source_locators AS current ON current.reference_id = reference.reference_id
    WHERE reference.topic_id = ? AND reference.source_system = 'obsidian'
      AND reference.source_kind IN ('note', 'document')
      AND (? IS NULL OR COALESCE(current.locator, reference.external_source_id) = ?)
    ORDER BY reference.reference_id`,
    [requiredString(topicId, 'topicId'), locator ?? null, locator ?? null],
    row => ({ reference: mapSourceReference(row), locator: row.effective_locator }));
  service.getSourceLocator = referenceReader('SELECT * FROM source_locators WHERE reference_id = ?', mapLocator);
  service.listSourceLocators = (topicId = undefined) => topicId === undefined
    ? readMany('SELECT * FROM source_locators ORDER BY reference_id', [], mapLocator)
    : readMany('SELECT locator.* FROM source_locators AS locator JOIN source_references AS reference ON reference.reference_id = locator.reference_id WHERE reference.topic_id = ? ORDER BY locator.reference_id', [requiredString(topicId, 'topicId')], mapLocator);

  function recordTopicOperation(db, input = {}, structural = false, filing = false) {
    const logicalOperationId = requiredString(input.logicalOperationId, 'logicalOperationId');
    const existing = db.prepare('SELECT * FROM topic_operations WHERE logical_operation_id = ?').get(logicalOperationId);
    if (input.operationKind === NOTE_PROPOSAL_KIND || existing?.operation_kind === NOTE_PROPOSAL_KIND) throw new CommandCenterMetadataError('note-proposal-owner-required', 'Note proposals require their dedicated owner.');
    if (!filing && (input.operationKind === 'documents.file.v2' || existing?.operation_kind === 'documents.file.v2')) throw new CommandCenterMetadataError('filing-owner-required', 'Original filing transitions require their dedicated owner.');
    if (input.intent?.primaryMode === CONDITIONAL_PRIMARY_MODE || (existing && jsonValue(existing.intent_json, {}).primaryMode === CONDITIONAL_PRIMARY_MODE)) throw new CommandCenterMetadataError('provisioning-owner-required', 'Conditional provisioning progress requires its dedicated owner.');
    reconciliationClaims.assertChildClaim(db, { logicalOperationId }, true);
    const intentJson = JSON.stringify(input.intent ?? {});
    if (existing && (existing.operation_kind !== input.operationKind || existing.intent_json !== intentJson)) throw new CommandCenterMetadataError('intent-mismatch', 'Logical operation ID was reused with a different intent.');
    if (structural && existing?.state === 'applied') return mapTopicOperation(existing);
    const createdAt = existing?.created_at ?? timestamp(input.createdAt, 'createdAt');
    const updatedAt = timestamp(input.updatedAt, 'updatedAt');
    db.prepare(`INSERT INTO topic_operations (logical_operation_id, topic_id, operation_kind, state, current_step, intent_json, result_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(logical_operation_id) DO UPDATE SET topic_id = excluded.topic_id, state = excluded.state, current_step = excluded.current_step, result_json = excluded.result_json, updated_at = excluded.updated_at`).run(logicalOperationId, input.topicId ?? existing?.topic_id ?? null, requiredString(input.operationKind, 'operationKind'), input.state ?? 'pending', input.currentStep ?? 'pending', intentJson, input.result === undefined ? existing?.result_json ?? null : JSON.stringify(input.result), createdAt, updatedAt);
    return mapTopicOperation(db.prepare('SELECT * FROM topic_operations WHERE logical_operation_id = ?').get(logicalOperationId));
  }
  service.recordTopicOperation = (input = {}) => mutate(null, db => recordTopicOperation(db, input));

  service.prepareDocumentFiling = (input, assertCurrent) => mutate('notes', db => {
    if (typeof assertCurrent !== 'function' || assertCurrent()?.then) throw new CommandCenterMetadataError('unauthenticated', 'Synchronous preparation authority is required.');
    if (input.operationKind !== 'documents.file.v2' || input.intent?.version !== 2 || input.state !== 'pending' || input.currentStep !== 'prepared') throw new CommandCenterMetadataError('invalid-value', 'One original prepared filing is required.');
    const existing = service.getTopicOperation(input.logicalOperationId);
    if (existing && (existing.operationKind !== input.operationKind || JSON.stringify(existing.intent) !== JSON.stringify(input.intent))) throw new CommandCenterMetadataError('intent-mismatch', 'The original filing intent changed.');
    const record = existing ?? recordTopicOperation(db, input, false, true);
    if (assertCurrent()?.then) throw new CommandCenterMetadataError('unauthenticated', 'Synchronous preparation authority is required.');
    return record;
  });
  service.claimDocumentFiling = ({ logicalOperationId }, assertCurrent) => mutate('notes', db => {
    if (typeof assertCurrent !== 'function' || assertCurrent()?.then) throw new CommandCenterMetadataError('unauthenticated', 'Synchronous dispatch authority is required.');
    const existing = service.getTopicOperation(logicalOperationId);
    if (existing?.operationKind !== 'documents.file.v2') throw new CommandCenterMetadataError('filing-owner-required', 'Original filing is required.');
    if (existing.currentStep !== 'prepared' || existing.state !== 'pending') return { dispatch: false, operation: existing };
    const operation = recordTopicOperation(db, { ...existing, state: 'unknown', currentStep: 'dispatch-claimed' }, false, true);
    if (assertCurrent()?.then) throw new CommandCenterMetadataError('unauthenticated', 'Synchronous dispatch authority is required.');
    return { dispatch: true, operation };
  });

  // Complete only the original filing whose existing Note owner has already
  // recorded causal publication. Binding and retained public receipt share the
  // same SQLite transaction; callers retain the Note filesystem exclusion.
  service.completeDocumentFiling = ({ logicalOperationId }, assertCurrent) => mutate('notes', db => {
    if (typeof assertCurrent !== 'function' || assertCurrent()?.then) throw new CommandCenterMetadataError('unauthenticated', 'Synchronous filing completion authority is required.');
    const parent = service.getTopicOperation(logicalOperationId);
    if (parent?.operationKind !== 'documents.file.v2' || parent.intent?.version !== 2) throw new CommandCenterMetadataError('source-recovery', 'The original filing intent is unavailable.');
    const intent = parent.intent;
    const child = service.getTopicOperation(`notes.fs:${intent.noteLogicalOperationId}`);
    const note = child?.result?.sourceReference;
    if (child?.operationKind !== 'notes.filesystem-effect' || child.state !== 'applied' || child.topicId !== parent.topicId || child.intent.operation !== 'create' || child.intent.destinationPath !== intent.documentPath || child.intent.desiredRevision !== intent.sourceDigest || child.intent.sourceKind !== 'document' || !child.result.publishedIdentity || child.result.noteFolderReferenceId !== intent.folderReferenceId || note?.topicId !== parent.topicId || note.sourceKind !== 'document' || note.observedRevision !== intent.sourceDigest) throw new CommandCenterMetadataError('conflict', 'The causal Note publication does not match the original filing.');
    const document = db.prepare('SELECT * FROM source_references WHERE reference_id=?').get(note.referenceId);
    if (!document || document.topic_id !== parent.topicId || document.source_system !== 'obsidian' || document.source_kind !== 'document' || document.external_source_id !== note.externalSourceId || document.last_observed_revision !== intent.sourceDigest) throw new CommandCenterMetadataError('conflict', 'The exact document binding changed before completion.');
    const referenceId = `attachment:${createHash('sha256').update(intent.mediaRef).digest('hex')}`;
    const existing = db.prepare('SELECT * FROM source_references WHERE reference_id=? OR (source_system=? AND source_kind=? AND external_source_id=?)').all(referenceId, 'openclaw', 'attachment', intent.mediaRef);
    if (existing.some(row => row.reference_id !== referenceId || row.topic_id !== parent.topicId || row.source_system !== 'openclaw' || row.source_kind !== 'attachment' || row.external_source_id !== intent.mediaRef || row.last_observed_revision !== intent.sourceDigest)) throw new CommandCenterMetadataError('cross-topic', 'The original attachment binding is foreign or changed.');
    const now = timestamp(undefined, 'updatedAt');
    if (!existing.length) insertSourceReference(db, { referenceId, topicId: parent.topicId, sourceSystem: 'openclaw', sourceKind: 'attachment', externalSourceId: intent.mediaRef, observedRevision: intent.sourceDigest }, now);
    const receipt = { schemaVersion: 2, status: 'filed', logicalOperationId, topicId: parent.topicId, topicName: intent.topicName,
      source: { referenceId: intent.sessionReferenceId, attachmentReferenceId: referenceId, sessionKey: intent.request.sessionKey, sessionId: intent.request.sessionId, entryId: intent.request.selection.entryId, mediaIndex: intent.request.selection.mediaIndex, generation: intent.request.selection.generation, createdAt: intent.sourceCreatedAt },
      document: { referenceId: note.referenceId, path: intent.documentPath, revision: intent.sourceDigest, contentType: intent.contentType, sizeBytes: intent.sizeBytes } };
    if (parent.state === 'applied' && JSON.stringify(parent.result?.value) !== JSON.stringify(receipt)) throw new CommandCenterMetadataError('conflict', 'The retained original filing receipt changed.');
    recordTopicOperation(db, { ...parent, state: 'applied', currentStep: 'complete', result: { value: receipt }, updatedAt: now }, false, true);
    if (assertCurrent()?.then) throw new CommandCenterMetadataError('unauthenticated', 'Asynchronous completion authority is unsupported.');
    return receipt;
  });

  // Retained Conversation creation has no executable replay. Its local claim,
  // native result evidence, and atomic attachment use the existing two ledgers.
  const conversationKind = 'sessions.create.once';
  function conversationBasis(db, topicId) {
    const topic = db.prepare('SELECT * FROM topics WHERE topic_id = ?').get(topicId);
    if (!topic || topic.lifecycle !== 'active' || topic.para_category === 'archive') throw new CommandCenterMetadataError('source-recovery', 'Conversation creation requires an active writable Topic.');
    if (db.prepare("SELECT 1 FROM source_recovery WHERE topic_id = ? AND source_kind = 'session' AND state = 'required'").get(topicId)) throw new CommandCenterMetadataError('source-recovery', 'Conversation creation requires resolved Session sources.');
    const references = db.prepare("SELECT reference.* FROM source_references AS reference JOIN session_state AS state ON state.reference_id = reference.reference_id WHERE reference.topic_id = ? AND reference.source_system = 'openclaw' AND reference.source_kind = 'session' AND state.is_primary = 1").all(topicId);
    if (references.length !== 1) throw new CommandCenterMetadataError('source-recovery', 'Conversation creation requires exactly one Primary.');
    const reference = references[0];
    const state = db.prepare('SELECT * FROM session_state WHERE reference_id = ?').get(reference.reference_id);
    if (state.status !== 'open' || !isNonBlankString(state.session_id)) throw new CommandCenterMetadataError('source-recovery', 'Conversation creation requires its exact open Primary identity.');
    return {
      topic: { topicId, revision: topic.revision, lifecycle: topic.lifecycle, paraCategory: topic.para_category },
      primary: { reference: mapSourceReference(reference), state: mapSessionState(state), locator: mapLocator(db.prepare('SELECT * FROM source_locators WHERE reference_id = ?').get(reference.reference_id)) ?? null }
    };
  }
  function conversationRequest(input) {
    const request = objectValue(input.request, 'Conversation request');
    allowedKeys(request, ['topicId', 'expectedTopicRevision', 'principalId', 'label'], 'Conversation request');
    if (!Number.isInteger(request.expectedTopicRevision) || request.expectedTopicRevision < 0) throw new CommandCenterMetadataError('invalid-value', 'Conversation creation requires its original Topic revision.');
    const value = { topicId: requiredString(request.topicId, 'topicId'), expectedTopicRevision: request.expectedTopicRevision, principalId: requiredString(request.principalId, 'principalId'), label: requiredString(request.label, 'label') };
    if (value.label.length > 300) throw new CommandCenterMetadataError('invalid-value', 'Conversation label is too long.');
    return value;
  }
  function ownedConversation(db, input) {
    const request = conversationRequest(input);
    const operation = mapTopicOperation(db.prepare('SELECT * FROM topic_operations WHERE logical_operation_id = ?').get(input.logicalOperationId));
    if (!operation || operation.operationKind !== conversationKind || operation.topicId !== request.topicId || canonicalJson(operation.intent.request) !== canonicalJson(request)) throw new CommandCenterMetadataError('intent-mismatch', 'This operator and original intent do not own the Conversation operation.');
    const journal = db.prepare('SELECT * FROM operation_journal WHERE logical_operation_id = ?').get(input.logicalOperationId);
    const digest = `sha256:${createHash('sha256').update(canonicalJson(operation.intent)).digest('hex')}`;
    if (!journal || journal.operation_kind !== conversationKind || journal.intent_digest !== digest) throw new CommandCenterMetadataError('source-recovery', 'Conversation ownership evidence is incomplete.');
    return operation;
  }
  function assertConversationBasis(db, operation) {
    const current = conversationBasis(db, operation.topicId);
    if (canonicalJson(current) !== canonicalJson({ topic: operation.intent.topic, primary: operation.intent.primary })) throw new CommandCenterMetadataError('conflict', 'The original Topic or Primary changed before Conversation attachment.');
  }
  function recoveryConversation(db, input) {
    const operation = mapTopicOperation(db.prepare('SELECT * FROM topic_operations WHERE logical_operation_id = ?').get(requiredString(input.logicalOperationId, 'logicalOperationId')));
    if (!operation || operation.operationKind !== conversationKind || operation.topicId !== requiredString(input.topicId, 'topicId') || operation.intent?.request?.principalId !== requiredString(input.principalId, 'principalId')) throw new CommandCenterMetadataError('source-recovery', 'The owned Conversation recovery record is unavailable.');
    return ownedConversation(db, { logicalOperationId: input.logicalOperationId, request: operation.intent.request });
  }
  service.readTopicConversationCreation = (input, assertCurrent) => mutate('sessions', db => {
    allowedKeys(input, ['topicId', 'principalId', 'logicalOperationId'], 'Conversation recovery lookup');
    if (typeof assertCurrent !== 'function') throw new CommandCenterMetadataError('invalid-value', 'Current Conversation authority is required.');
    assertCurrent();
    const operation = recoveryConversation(db, input);
    assertCurrent();
    return operation;
  });
  service.inspectTopicConversationCreation = (input, assertCurrent) => mutate('sessions', db => {
    allowedKeys(input, ['topicId', 'principalId'], 'Conversation recovery inspection');
    if (typeof assertCurrent !== 'function') throw new CommandCenterMetadataError('invalid-value', 'Current Conversation authority is required.');
    assertCurrent();
    const rows = db.prepare("SELECT * FROM topic_operations WHERE topic_id = ? AND operation_kind = ? AND NOT (state = 'applied' AND current_step = 'acknowledged') LIMIT 2").all(requiredString(input.topicId, 'topicId'), conversationKind);
    const principalId = requiredString(input.principalId, 'principalId');
    let result = { schemaVersion: 1, status: rows.length ? 'blocked' : 'clear' };
    if (rows.length === 1 && mapTopicOperation(rows[0]).intent?.request?.principalId === principalId) {
      const operation = recoveryConversation(db, { ...input, logicalOperationId: rows[0].logical_operation_id });
      const applied = operation.state === 'applied';
      if (applied && !operation.result?.value?.sourceReference?.referenceId) throw new CommandCenterMetadataError('source-recovery', 'Conversation completion receipt is unavailable.');
      result = { schemaVersion: 1, status: applied ? 'applied' : 'unknown', logicalOperationId: operation.logicalOperationId,
        expectedTopicRevision: operation.intent.request.expectedTopicRevision, label: operation.intent.request.label,
        ...(applied ? { referenceId: operation.result.value.sourceReference.referenceId, sessionId: operation.result.nativeResult.sessionId } : {}) };
    }
    assertCurrent();
    return result;
  });
  service.acknowledgeTopicConversationCreation = (input, assertCurrent) => mutate('sessions', db => {
    allowedKeys(input, ['topicId', 'principalId', 'logicalOperationId', 'referenceId'], 'Conversation acknowledgement');
    if (typeof assertCurrent !== 'function') throw new CommandCenterMetadataError('invalid-value', 'Current Conversation authority is required.');
    assertCurrent();
    const operation = recoveryConversation(db, input);
    if (operation.state !== 'applied' || !operation.result?.nativeResult || !operation.result?.value) throw new CommandCenterMetadataError('unknown', 'The Conversation outcome has not been proven applied.');
    const referenceId = requiredString(input.referenceId, 'referenceId');
    if (operation.result.value.sourceReference?.referenceId !== referenceId) throw new CommandCenterMetadataError('conflict', 'Acknowledgement must identify the exact Conversation receipt.');
    const reference = db.prepare('SELECT * FROM source_references WHERE reference_id = ?').get(referenceId);
    const state = db.prepare('SELECT * FROM session_state WHERE reference_id = ?').get(referenceId);
    const locator = db.prepare('SELECT * FROM source_locators WHERE reference_id = ?').get(referenceId);
    const native = operation.result.nativeResult;
    if (!reference || reference.topic_id !== operation.topicId || reference.source_system !== 'openclaw' || reference.source_kind !== 'session' || (locator?.locator ?? reference.external_source_id) !== native.key || state?.session_id !== native.sessionId) throw new CommandCenterMetadataError('source-recovery', 'The exact attached Conversation is unavailable.');
    if (operation.currentStep !== 'acknowledged') db.prepare("UPDATE topic_operations SET current_step = 'acknowledged', updated_at = ? WHERE logical_operation_id = ?").run(timestamp(undefined, 'updatedAt'), input.logicalOperationId);
    assertCurrent();
    return { schemaVersion: 1, status: 'acknowledged', logicalOperationId: input.logicalOperationId, referenceId };
  });
  service.claimTopicConversationCreation = (input, assertCurrent) => mutate('sessions', db => {
    if (typeof assertCurrent !== 'function') throw new CommandCenterMetadataError('invalid-value', 'Current Conversation authority is required.');
    assertCurrent();
    const request = conversationRequest(input);
    const logicalOperationId = requiredString(input.logicalOperationId, 'logicalOperationId');
    if (db.prepare('SELECT 1 FROM topic_operations WHERE logical_operation_id = ?').get(logicalOperationId)) return { dispatch: false, operation: ownedConversation(db, input) };
    reconciliationClaims.assertChildClaim(db, { logicalOperationId }, true);
    if (db.prepare('SELECT 1 FROM operation_journal WHERE logical_operation_id = ?').get(logicalOperationId)) throw new CommandCenterMetadataError('intent-mismatch', 'Logical operation ID already belongs to another command.');
    if (db.prepare("SELECT 1 FROM topic_operations WHERE topic_id = ? AND operation_kind = ? AND NOT (state = 'applied' AND current_step = 'acknowledged')").get(request.topicId, conversationKind)) throw new CommandCenterMetadataError('source-recovery', 'An earlier Conversation outcome requires recovery or acknowledgement before another creation.');
    const basis = conversationBasis(db, request.topicId);
    if (basis.topic.revision !== request.expectedTopicRevision) throw new CommandCenterMetadataError('conflict', 'The original Topic revision is stale.');
    const intent = { version: 1, request, ...basis };
    const now = timestamp(undefined, 'createdAt');
    const digest = `sha256:${createHash('sha256').update(canonicalJson(intent)).digest('hex')}`;
    const operation = recordTopicOperation(db, { logicalOperationId, topicId: request.topicId, operationKind: conversationKind, intent, state: 'unknown', currentStep: 'dispatch-claimed', createdAt: now, updatedAt: now });
    db.prepare('INSERT INTO operation_journal (logical_operation_id, transport_request_id, intent_digest, operation_kind, state, result_status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(logicalOperationId, logicalOperationId, digest, conversationKind, 'unknown', 'unknown', now, now);
    assertCurrent();
    return { dispatch: true, operation };
  });
  service.assertTopicConversationCreation = (input, assertCurrent) => mutate('sessions', db => {
    if (typeof assertCurrent !== 'function') throw new CommandCenterMetadataError('invalid-value', 'Current Conversation authority is required.');
    assertCurrent();
    assertConversationBasis(db, ownedConversation(db, input));
  });
  service.observeTopicConversationCreation = (input) => mutate('sessions', db => {
    const operation = ownedConversation(db, input);
    const value = objectValue(input.result, 'native Conversation result');
    allowedKeys(value, ['key', 'sessionId', 'creationRevision'], 'native Conversation result');
    const nativeResult = { key: requiredString(value.key, 'key'), sessionId: requiredString(value.sessionId, 'sessionId'), creationRevision: requiredString(value.creationRevision, 'creationRevision') };
    if (operation.result?.nativeResult) {
      if (canonicalJson(operation.result.nativeResult) !== canonicalJson(nativeResult)) throw new CommandCenterMetadataError('conflict', 'Conversation creation cannot acquire another native result.');
      return operation;
    }
    if (operation.state !== 'unknown' || operation.currentStep !== 'dispatch-claimed') throw new CommandCenterMetadataError('source-recovery', 'Conversation dispatch ownership is unavailable.');
    const now = timestamp(undefined, 'updatedAt');
    db.prepare("UPDATE topic_operations SET current_step = 'native-result', result_json = ?, updated_at = ? WHERE logical_operation_id = ?").run(JSON.stringify({ nativeResult }), now, input.logicalOperationId);
    db.prepare('UPDATE operation_journal SET result_identity = ?, observed_revision = ?, updated_at = ? WHERE logical_operation_id = ?').run(nativeResult.key, nativeResult.creationRevision, now, input.logicalOperationId);
    return ownedConversation(db, input);
  });
  service.completeTopicConversationCreation = (input, assertCurrent) => mutate('sessions', db => {
    if (typeof assertCurrent !== 'function') throw new CommandCenterMetadataError('invalid-value', 'Current Conversation authority is required.');
    assertCurrent();
    const operation = ownedConversation(db, input);
    if (operation.state === 'applied') {
      if (!operation.result?.value) throw new CommandCenterMetadataError('source-recovery', 'Conversation completion receipt is unavailable.');
      return operation.result.value;
    }
    const nativeResult = operation.result?.nativeResult;
    if (!nativeResult) throw new CommandCenterMetadataError('unknown', 'Conversation creation has no known native result.');
    assertConversationBasis(db, operation);
    const owner = db.prepare("SELECT reference.reference_id FROM source_references AS reference LEFT JOIN source_locators AS locator ON locator.reference_id = reference.reference_id WHERE reference.source_system = 'openclaw' AND reference.source_kind = 'session' AND (reference.external_source_id = ? OR locator.locator = ?)").get(nativeResult.key, nativeResult.key);
    if (owner) throw new CommandCenterMetadataError('conflict', 'The created Conversation is already linked.');
    const now = timestamp(undefined, 'updatedAt');
    const referenceId = `conversation:${input.logicalOperationId}`;
    const reference = insertSourceReference(db, { referenceId, topicId: operation.topicId, sourceSystem: 'openclaw', sourceKind: 'session', externalSourceId: nativeResult.key, observedRevision: nativeResult.creationRevision }, now);
    db.prepare('INSERT INTO session_state (reference_id, session_id, status, is_primary, was_primary, display_name, updated_at) VALUES (?, ?, ?, 0, 0, ?, ?)').run(referenceId, nativeResult.sessionId, 'open', operation.intent.request.label, now);
    const value = { ...nativeResult, sourceReference: reference };
    db.prepare("UPDATE topic_operations SET state = 'applied', current_step = 'complete', result_json = ?, updated_at = ? WHERE logical_operation_id = ?").run(JSON.stringify({ nativeResult, value }), now, input.logicalOperationId);
    db.prepare("UPDATE operation_journal SET state = 'applied', result_status = 'applied', updated_at = ? WHERE logical_operation_id = ?").run(now, input.logicalOperationId);
    assertCurrent();
    return value;
  });
  // Assignment is a local, all-or-nothing ownership publication. It never
  // invokes native APIs while the SQLite transaction is open: callers verify
  // the exact native incarnation immediately before and after this commit.
  service.assignTopicConversation = (input, assertCurrent) => mutate('sessions', db => {
    if (typeof assertCurrent !== 'function') throw new CommandCenterMetadataError('invalid-value', 'Current assignment authority is required.');
    const request = objectValue(input.request, 'Conversation assignment request');
    allowedKeys(request, ['topicId', 'expectedTopicRevision', 'principalId', 'sessionKey', 'expectedSessionId', 'expectedSessionRevision'], 'Conversation assignment request');
    const logicalOperationId = requiredString(input.logicalOperationId, 'logicalOperationId');
    const value = {
      topicId: requiredString(request.topicId, 'topicId'),
      expectedTopicRevision: integerValue(request.expectedTopicRevision, 'expectedTopicRevision', { minimum: 0 }),
      principalId: requiredString(request.principalId, 'principalId'),
      sessionKey: requiredString(request.sessionKey, 'sessionKey'),
      expectedSessionId: requiredString(request.expectedSessionId, 'expectedSessionId'),
      expectedSessionRevision: requiredString(request.expectedSessionRevision, 'expectedSessionRevision')
    };
    const kind = 'sessions.assign-topic.once';
    const existing = db.prepare('SELECT * FROM topic_operations WHERE logical_operation_id = ?').get(logicalOperationId);
    const existingJournal = db.prepare('SELECT * FROM operation_journal WHERE logical_operation_id = ?').get(logicalOperationId);
    const digest = `sha256:${createHash('sha256').update(canonicalJson(value)).digest('hex')}`;
    if (existing) {
      const operation = mapTopicOperation(existing);
      const journal = db.prepare('SELECT * FROM operation_journal WHERE logical_operation_id = ?').get(logicalOperationId);
      if (operation.operationKind !== kind || operation.topicId !== value.topicId || canonicalJson(operation.intent?.request) !== canonicalJson(value) || journal?.operation_kind !== kind || journal?.intent_digest !== digest) throw new CommandCenterMetadataError('intent-mismatch', 'Logical operation ID was reused with a different Conversation assignment.');
      if (operation.state !== 'applied' || !operation.result?.value) throw new CommandCenterMetadataError('source-recovery', 'The prior Conversation assignment has no complete receipt.');
      assertCurrent();
      return { ...operation.result.value, replayed: true };
    }
    // A journal record without this owner's operation is not a replay. Never
    // overwrite another operation's idempotency identity or turn an uncertain
    // completion into a fresh assignment.
    if (existingJournal) throw new CommandCenterMetadataError('intent-mismatch', 'Logical operation ID is already owned by another operation.');
    assertCurrent();
    const topic = db.prepare('SELECT * FROM topics WHERE topic_id = ?').get(value.topicId);
    if (!topic || topic.lifecycle !== 'active' || topic.para_category === 'archive' || topic.revision !== value.expectedTopicRevision) throw new CommandCenterMetadataError('conflict', 'The target Topic is no longer an active matching assignment target.');
    if (db.prepare("SELECT 1 FROM source_recovery WHERE topic_id = ? AND state = 'required' LIMIT 1").get(value.topicId)) throw new CommandCenterMetadataError('source-recovery', 'The target Topic requires Source Recovery before assignment.');
    const owner = db.prepare("SELECT reference_id FROM source_references WHERE source_system = 'openclaw' AND source_kind = 'session' AND external_source_id = ? LIMIT 1").get(value.sessionKey);
    if (owner) throw new CommandCenterMetadataError('conflict', 'The Conversation is already owned by a Topic.');
    const now = timestamp(undefined, 'updatedAt');
    const referenceId = `conversation-assignment:${logicalOperationId}`;
    const reference = insertSourceReference(db, { version: 1, referenceId, topicId: value.topicId, sourceSystem: 'openclaw', sourceKind: 'session', externalSourceId: value.sessionKey, observedRevision: value.expectedSessionRevision }, now);
    db.prepare('INSERT INTO session_state (reference_id, session_id, status, is_primary, was_primary, display_name, updated_at) VALUES (?, ?, ?, 0, 0, ?, ?)').run(referenceId, value.expectedSessionId, 'open', value.sessionKey, now);
    db.prepare('UPDATE topics SET revision = revision + 1, updated_at = ? WHERE topic_id = ?').run(now, value.topicId);
    const topicRevision = db.prepare('SELECT revision FROM topics WHERE topic_id = ?').get(value.topicId).revision;
    const receipt = { topicId: value.topicId, referenceId, sessionKey: value.sessionKey, sessionId: value.expectedSessionId, topicRevision };
    recordTopicOperation(db, { logicalOperationId, topicId: value.topicId, operationKind: kind, intent: { version: 1, request: value }, state: 'applied', currentStep: 'complete', result: { value: receipt }, createdAt: now, updatedAt: now });
    db.prepare('INSERT INTO operation_journal (logical_operation_id, transport_request_id, intent_digest, operation_kind, state, result_status, result_identity, observed_revision, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(logicalOperationId, logicalOperationId, digest, kind, 'applied', 'applied', referenceId, String(topicRevision), now, now);
    assertCurrent();
    return receipt;
  });
  service.recordStructuralChange = (input = {}) => mutate(null, db => {
    if (!['topics.rename', 'topics.recategorize', 'topics.archive', 'topics.restore', 'topics.replace-primary-session'].includes(input.operationKind)) throw new CommandCenterMetadataError('invalid-value', 'Unsupported Structural Change command.');
    if (input.topicId !== input.intent?.topicId || !['pending', 'unknown', 'conflict'].includes(input.state ?? 'pending')) throw new CommandCenterMetadataError('invalid-value', 'Structural Change progress must retain its Topic and cannot publish completion.');
    return recordTopicOperation(db, input, true);
  });

  // Closed Structural Change completion. Source effects are verified by the
  // lifecycle owner; local bindings, classification and its receipt share one CAS.
  service.completeStructuralChange = (input = {}) => mutate(null, (db) => {
    const operation = db.prepare('SELECT * FROM topic_operations WHERE logical_operation_id = ?').get(input.logicalOperationId);
    const allowed = ['topics.rename', 'topics.recategorize', 'topics.archive', 'topics.restore', 'topics.replace-primary-session'];
    if (!operation || !allowed.includes(operation.operation_kind) || operation.operation_kind !== input.operationKind || operation.topic_id !== input.intent?.topicId || operation.intent_json !== JSON.stringify(input.intent)) throw new CommandCenterMetadataError('intent-mismatch', 'Structural Change completion does not own this intent.');
    if (operation.state === 'applied') {
      const previous = JSON.parse(operation.result_json ?? '{}');
      if (!previous.snapshot) throw new CommandCenterMetadataError('source-recovery', 'Legacy completion has no immutable Structural Change receipt.');
      return previous.snapshot;
    }
    const basis = input.intent.completion;
    const topic = db.prepare('SELECT * FROM topics WHERE topic_id = ?').get(operation.topic_id);
    const originalRevision = input.intent.expectedRevision ?? input.intent.preview?.expectedRevisions.find(item => item.source === 'topic' && item.id === operation.topic_id)?.revision;
    if (!basis || basis.expectedRevision !== originalRevision || !Number.isInteger(basis.expectedRevision) || topic?.revision !== basis.expectedRevision || topic.lifecycle !== 'active') throw new CommandCenterMetadataError('conflict', 'Structural Change original Topic revision is stale.');
    if (service.listSourceRecovery(topic.topic_id).some(item => item.state === 'required')) throw new CommandCenterMetadataError('source-recovery', 'Structural Change cannot complete while Source Recovery is required.');
    const currentConventions = service.listSourceReferences(topic.topic_id).flatMap(reference => service.getSourceConventionState(reference.referenceId));
    if (JSON.stringify(currentConventions) !== JSON.stringify(basis.conventions)) throw new CommandCenterMetadataError('conflict', 'Structural Change source conventions changed.');
    if (basis.folder) {
      const current = service.getSourceLocator(basis.folder.referenceId);
      const reference = service.getSourceReference(basis.folder.referenceId);
      if (reference?.topicId !== topic.topic_id || reference.sourceKind !== 'note_folder' || JSON.stringify(current) !== JSON.stringify(basis.folder)) throw new CommandCenterMetadataError('conflict', 'Structural Change original folder binding changed.');
    }
    if (basis.primary) {
      const primary = service.getSessionState(basis.primary.referenceId);
      if (JSON.stringify(primary) !== JSON.stringify(basis.primary)) throw new CommandCenterMetadataError('conflict', 'Structural Change original Primary Session changed.');
    }
    const now = timestamp(input.updatedAt, 'updatedAt');
    if (operation.operation_kind === 'topics.replace-primary-session') {
      mutateCapabilityInsideTransaction('openclaw');
      const replacement = JSON.parse(operation.result_json ?? '{}').replacement;
      const reference = replacement ? service.getSourceReference(replacement.referenceId) : null;
      const current = replacement ? service.getSessionState(replacement.referenceId) : null;
      const target = input.intent.target;
      if (target && input.intent.oldKey !== (service.getSourceLocator(basis.primary.referenceId)?.locator ?? service.getSourceReference(basis.primary.referenceId)?.externalSourceId)) {
        throw new CommandCenterMetadataError('conflict', 'The original Main link changed.');
      }
      if (target && (target.referenceId !== reference?.referenceId || reference?.sourceSystem !== 'openclaw' ||
          target.sessionId !== current?.sessionId || target.sessionKey !== (service.getSourceLocator(reference.referenceId)?.locator ?? reference.externalSourceId))) {
        throw new CommandCenterMetadataError('conflict', 'The selected conversation link changed.');
      }
      if (!basis.primary || reference?.topicId !== topic.topic_id || reference.sourceKind !== 'session' || !replacement?.sessionId || replacement.status !== 'open' || replacement.isPrimary || JSON.stringify(current) !== JSON.stringify(replacement)) throw new CommandCenterMetadataError('conflict', 'Replacement Primary Session proof is stale.');
      db.prepare('UPDATE session_state SET is_primary = 0, was_primary = 1, updated_at = ? WHERE reference_id = ?').run(now, basis.primary.referenceId);
      db.prepare('UPDATE session_state SET is_primary = 1, updated_at = ? WHERE reference_id = ?').run(now, replacement.referenceId);
      if (!input.intent.target) db.prepare("INSERT INTO source_convention_state (reference_id, aspect, state, expected_value, updated_at) VALUES (?, 'display_label', 'managed', NULL, ?)").run(replacement.referenceId, now);
    }
    const relocation = input.intent.relocation ?? input.intent.preview?.changes.find(change => change.aspect === 'note-folder-location');
    if (relocation) {
      mutateCapabilityInsideTransaction('obsidian');
      const proof = JSON.parse(operation.result_json ?? '{}').moveProof;
      if (!basis.folder || !proof || proof.identity !== basis.folder.observedRevision || proof.sourcePath !== relocation.from || proof.destinationPath !== relocation.to || input.verifiedFolderIdentity !== proof.identity) throw new CommandCenterMetadataError('conflict', 'Structural Change folder effect has no owned identity proof.');
      relocateNoteFolder(db, { referenceId: basis.folder.referenceId, from: relocation.from, to: relocation.to, expectedLocatorVersion: basis.folder.locatorVersion, expectedSourceRevision: basis.folder.observedRevision, updatedAt: now });
      db.prepare("UPDATE source_convention_state SET expected_value = ?, updated_at = ? WHERE reference_id = ? AND aspect = 'location' AND state = 'managed'").run(relocation.to, now, basis.folder.referenceId);
    }
    for (const change of input.conventionChanges ?? []) {
      const reference = service.getSourceReference(change.referenceId);
      const ownAspect = change.referenceId === basis.folder?.referenceId && change.aspect === 'name' || change.referenceId === basis.primary?.referenceId && change.aspect === 'display_label';
      if (operation.operation_kind !== 'topics.rename' || !ownAspect || reference?.topicId !== topic.topic_id) throw new CommandCenterMetadataError('conflict', 'Structural Change cannot change an unrelated convention.');
      enumValue(change.state, conventionStates, 'state');
      mutateCapabilityInsideTransaction(reference.sourceSystem);
      if (!basis.conventions.some(item => item.referenceId === change.referenceId && item.aspect === change.aspect)) throw new CommandCenterMetadataError('conflict', 'Structural Change cannot introduce an unrelated convention.');
      db.prepare('UPDATE source_convention_state SET state = ?, expected_value = ?, updated_at = ? WHERE reference_id = ? AND aspect = ?').run(change.state, change.expectedValue ?? null, now, change.referenceId, change.aspect);
    }
    const name = operation.operation_kind === 'topics.rename' ? requiredString(input.intent.name, 'name') : topic.name;
    const category = operation.operation_kind === 'topics.archive' ? 'archive' : ['topics.recategorize', 'topics.restore'].includes(operation.operation_kind) ? input.intent.paraCategory : topic.para_category;
    db.prepare('UPDATE topics SET name = ?, para_category = ?, revision = revision + 1, updated_at = ? WHERE topic_id = ?').run(name, category, now, topic.topic_id);
    const updated = service.getTopic(topic.topic_id);
    const references = service.listSourceReferences(topic.topic_id);
    const snapshot = { ...updated, name: updated.name, revision: updated.revision, sourceReferences: references, locators: service.listSourceLocators(topic.topic_id), convention: references.flatMap(reference => service.getSourceConventionState(reference.referenceId)), recovery: service.listSourceRecovery(topic.topic_id) };
    const result = { ...JSON.parse(operation.result_json ?? '{}'), snapshot };
    db.prepare("UPDATE topic_operations SET state = 'applied', current_step = 'complete', result_json = ?, updated_at = ? WHERE logical_operation_id = ?").run(JSON.stringify(result), now, input.logicalOperationId);
    return snapshot;
  });

  service.getTopicOperation = (logicalOperationId) => readOne('SELECT * FROM topic_operations WHERE logical_operation_id = ?', [requiredString(logicalOperationId, 'logicalOperationId')], mapTopicOperation) || null;
  service.listNotificationFocusEmissions = (episodeId, nowMs) => {
    if (!Number.isSafeInteger(nowMs)) throw new CommandCenterMetadataError('invalid-value', 'Notification focus time is invalid.');
    return readMany("SELECT emission_id FROM notification_emissions WHERE episode_id = ? AND expires_at_ms > ? AND status IN ('sent', 'partial', 'ambiguous') ORDER BY emitted_at_ms, emission_id", [requiredString(episodeId, 'episodeId'), nowMs], row => row.emission_id);
  };
  service.listTopicOperations = (topicId = undefined) => topicId === undefined ? readMany('SELECT * FROM topic_operations ORDER BY created_at, logical_operation_id', [], mapTopicOperation) : readMany('SELECT * FROM topic_operations WHERE topic_id = ? ORDER BY created_at, logical_operation_id', [requiredString(topicId, 'topicId')], mapTopicOperation);

  service.recordSourceRecovery = (input = {}) => mutate(null, (db) => {
    const recoveryId = requiredString(input.recoveryId, 'recoveryId');
    const existing = db.prepare('SELECT * FROM source_recovery WHERE recovery_id = ?').get(recoveryId);
    const revision = existing ? existing.revision + (existing.state === input.state && existing.last_locator === (input.lastLocator ?? null) && existing.last_identity === (input.lastIdentity ?? null) ? 0 : 1) : 1;
    const now = timestamp(input.updatedAt, 'updatedAt');
    db.prepare(`INSERT INTO source_recovery (recovery_id, topic_id, reference_id, source_kind, state, revision, last_locator, last_identity, failure, diagnostics_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(recovery_id) DO UPDATE SET state = excluded.state, revision = excluded.revision, last_locator = excluded.last_locator, last_identity = excluded.last_identity, failure = excluded.failure, diagnostics_json = excluded.diagnostics_json, updated_at = excluded.updated_at`).run(recoveryId, requiredString(input.topicId, 'topicId'), requiredString(input.referenceId, 'referenceId'), input.sourceKind, input.state ?? 'required', revision, input.lastLocator ?? null, input.lastIdentity ?? null, String(input.failure ?? 'source verification failed').slice(0, 300), JSON.stringify(input.diagnostics ?? []), existing?.created_at ?? now, now);
    return mapRecovery(db.prepare('SELECT * FROM source_recovery WHERE recovery_id = ?').get(recoveryId));
  });
  service.listSourceRecovery = (topicId = undefined) => topicId === undefined ? readMany('SELECT * FROM source_recovery ORDER BY recovery_id', [], mapRecovery) : readMany('SELECT * FROM source_recovery WHERE topic_id = ? ORDER BY recovery_id', [requiredString(topicId, 'topicId')], mapRecovery);

  service.completeTopicProvisioning = (input = {}) => mutate(null, (db) => {
    const parent = db.prepare('SELECT intent_json, operation_kind FROM topic_operations WHERE logical_operation_id=?').get(input.logicalOperationId);
    if (input.operationKind === NOTE_PROPOSAL_KIND || parent?.operation_kind === NOTE_PROPOSAL_KIND) throw new CommandCenterMetadataError('note-proposal-owner-required', 'Note proposals require their dedicated owner.');
    if (parent?.operation_kind === 'documents.file.v2') throw new CommandCenterMetadataError('filing-owner-required', 'Filing completion requires its dedicated owner.');
    if (parent && jsonValue(parent.intent_json, {}).primaryMode === CONDITIONAL_PRIMARY_MODE) throw new CommandCenterMetadataError('provisioning-owner-required', 'Conditional provisioning activation requires its dedicated owner.');
    const topic = db.prepare('SELECT * FROM topics WHERE topic_id = ?').get(input.topicId);
    if (topic?.lifecycle === 'active' && topic.activated_at) {
      db.prepare("UPDATE topic_operations SET state = 'applied', current_step = 'complete', result_json = ?, updated_at = ? WHERE logical_operation_id = ?").run(JSON.stringify(input.result ?? {}), timestamp(input.updatedAt, 'updatedAt'), input.logicalOperationId);
      return { topic: mapTopic(topic), operation: mapTopicOperation(db.prepare('SELECT * FROM topic_operations WHERE logical_operation_id = ?').get(input.logicalOperationId)) };
    }
    if (!topic || topic.lifecycle !== 'provisioning' || topic.revision !== input.expectedRevision) throw new CommandCenterMetadataError('conflict', 'Topic activation revision is stale.');
    const updatedAt = timestamp(input.updatedAt, 'updatedAt');
    db.prepare("UPDATE topics SET lifecycle = 'active', activated_at = COALESCE(activated_at, ?), revision = revision + 1, updated_at = ? WHERE topic_id = ?").run(updatedAt, updatedAt, input.topicId);
    const operation = db.prepare('SELECT * FROM topic_operations WHERE logical_operation_id = ?').get(input.logicalOperationId);
    db.prepare("UPDATE topic_operations SET state = 'applied', current_step = 'complete', result_json = ?, updated_at = ? WHERE logical_operation_id = ?").run(JSON.stringify(input.result ?? {}), updatedAt, input.logicalOperationId);
    return Object.freeze({ topic: mapTopic(db.prepare('SELECT * FROM topics WHERE topic_id = ?').get(input.topicId)), operation: mapTopicOperation(operation) });
  });

  function applyFolderRecoveryBinding(db, { topicId, referenceId, locator, observedRevision, expectedSourceRevision, expectedLocatorVersion, replacement, updatedAt }) {
    const reference = db.prepare('SELECT * FROM source_references WHERE reference_id = ?').get(referenceId);
    if (!reference || reference.topic_id !== topicId || reference.source_system !== 'obsidian' || reference.source_kind !== 'note_folder') throw new CommandCenterMetadataError('conflict', 'Folder recovery requires the exact Topic-owned Note Folder.');
    const current = db.prepare('SELECT * FROM source_locators WHERE reference_id = ?').get(referenceId);
    const recovery = db.prepare("SELECT * FROM source_recovery WHERE reference_id = ? AND state = 'required'").get(referenceId);
    const version = integerValue(expectedLocatorVersion, 'expectedLocatorVersion', { minimum: 0 });
    if ((current?.locator_version ?? 0) !== version) throw new CommandCenterMetadataError('conflict', 'Source locator generation is stale.');
    const unbound = reference.last_observed_revision ?? `unbound:${referenceId}`;
    const expected = current?.observed_revision ?? unbound;
    if (expected !== expectedSourceRevision && !(current?.observed_revision === null && recovery?.last_identity === expectedSourceRevision)) throw new CommandCenterMetadataError('conflict', 'Source locator revision is stale.');
    if (!path.isAbsolute(locator) || path.resolve(locator) !== locator || !isNoteFolderIdentity(observedRevision)) throw new CommandCenterMetadataError('invalid-value', 'Folder recovery requires a verified canonical marker-backed locator.');
    const owner = db.prepare(`SELECT reference.reference_id FROM source_references AS reference LEFT JOIN source_locators AS locator ON locator.reference_id = reference.reference_id
      WHERE reference.source_system = 'obsidian' AND reference.source_kind = 'note_folder' AND reference.reference_id <> ? AND COALESCE(locator.locator, reference.external_source_id) = ? LIMIT 1`).get(referenceId, locator);
    if (owner) throw new CommandCenterMetadataError('conflict', 'Note Folder authority is already owned by another Source Reference.');
    if (!replacement) {
      if (!current || current.locator !== locator || current.observed_revision !== observedRevision) throw new CommandCenterMetadataError('conflict', 'The verified Folder proof no longer matches its binding.');
      return;
    }
    const now = timestamp(updatedAt, 'updatedAt');
    db.prepare(`INSERT INTO source_locators (reference_id, locator, locator_version, ownership, observed_revision, updated_at) VALUES (?, ?, ?, 'external', ?, ?)
      ON CONFLICT(reference_id) DO UPDATE SET locator=excluded.locator, locator_version=excluded.locator_version, ownership=excluded.ownership, observed_revision=excluded.observed_revision, updated_at=excluded.updated_at`).run(referenceId, locator, version + 1, observedRevision, now);
    db.prepare(`INSERT INTO source_convention_state (reference_id, aspect, state, expected_value, updated_at) VALUES (?, 'location', 'customized', ?, ?)
      ON CONFLICT(reference_id, aspect) DO UPDATE SET state=excluded.state, expected_value=excluded.expected_value, updated_at=excluded.updated_at`).run(referenceId, locator, now);
  }
  function applySessionRecoveryRelink(db, { referenceId, sessionKey, sessionId, expectedSourceRevision, updatedAt }) {
    const current = db.prepare('SELECT * FROM source_locators WHERE reference_id = ?').get(referenceId);
    const state = db.prepare('SELECT * FROM session_state WHERE reference_id = ?').get(referenceId);
    if (!current || current.observed_revision !== expectedSourceRevision && state?.session_id !== expectedSourceRevision) throw new CommandCenterMetadataError('conflict', 'Session locator revision is stale.');
    const owner = db.prepare(`SELECT reference.reference_id FROM source_references AS reference LEFT JOIN source_locators AS locator ON locator.reference_id = reference.reference_id
      WHERE reference.source_system = 'openclaw' AND reference.source_kind = 'session' AND reference.reference_id <> ? AND (reference.external_source_id = ? OR locator.locator = ?) LIMIT 1`).get(referenceId, sessionKey, sessionKey);
    if (owner) throw new CommandCenterMetadataError('conflict', 'Session authority is already owned by another Source Reference.');
    db.prepare('UPDATE source_locators SET locator = ?, locator_version = locator_version + 1, observed_revision = ?, ownership = ?, updated_at = ? WHERE reference_id = ?').run(sessionKey, sessionId, 'external', timestamp(updatedAt, 'updatedAt'), referenceId);
    db.prepare('UPDATE session_state SET session_id = ?, updated_at = ? WHERE reference_id = ?').run(sessionId, timestamp(updatedAt, 'updatedAt'), referenceId);
    return mapLocator(db.prepare('SELECT * FROM source_locators WHERE reference_id = ?').get(referenceId));
  }
  service.applySessionRecoveryRelink = (input = {}) => mutate(null, db => applySessionRecoveryRelink(db, input));
  service.completeTopicRecoveryMutation = (input = {}) => mutate(null, (db) => {
    const reserved = db.prepare('SELECT operation_kind FROM topic_operations WHERE logical_operation_id=?').get(input.logicalOperationId);
    if (input.operationKind === NOTE_PROPOSAL_KIND || reserved?.operation_kind === NOTE_PROPOSAL_KIND) throw new CommandCenterMetadataError('note-proposal-owner-required', 'Note proposals require their dedicated owner.');
    if (service.getTopicOperation(input.logicalOperationId)?.operationKind === 'documents.file.v2') throw new CommandCenterMetadataError('filing-owner-required', 'Filing recovery requires its dedicated owner.');
    const topic = db.prepare('SELECT * FROM topics WHERE topic_id = ?').get(input.intent.topicId);
    if (!topic || topic.revision !== input.expectedRevision) throw new CommandCenterMetadataError('conflict', 'Topic revision is stale.');
    const recoveryReference = input.operationKind === 'topics.recovery.verify' ? db.prepare('SELECT * FROM source_references WHERE reference_id = ?').get(input.intent.referenceId) : null;
    if (input.folderBinding && (recoveryReference?.source_system !== 'obsidian' || recoveryReference.source_kind !== 'note_folder')) throw new CommandCenterMetadataError('conflict', 'Folder recovery proof has lost its exact Source Reference owner.');
    if (recoveryReference?.source_system === 'obsidian' && recoveryReference.source_kind === 'note_folder') {
      const operation = db.prepare('SELECT * FROM topic_operations WHERE logical_operation_id = ?').get(input.logicalOperationId);
      if (topic.lifecycle !== 'active' || input.expectedRevision !== input.intent.expectedRevision || !operation || operation.topic_id !== topic.topic_id || operation.operation_kind !== input.operationKind || operation.intent_json !== JSON.stringify(input.intent) || operation.state === 'applied') throw new CommandCenterMetadataError('conflict', 'Folder recovery operation authority is stale.');
      const binding = input.folderBinding;
      const replacement = input.intent.replacementLocator !== null && input.intent.replacementLocator !== undefined;
      if (!binding || (replacement && binding.locator !== path.resolve(input.intent.replacementLocator)) || binding.expectedLocatorVersion !== input.intent.expectedLocatorVersion) throw new CommandCenterMetadataError('conflict', 'Folder recovery proof does not match its approved intent.');
      if (input.recovery?.topicId !== topic.topic_id || input.recovery.referenceId !== input.intent.referenceId || input.recovery.sourceKind !== 'note_folder' || input.recovery.state !== (replacement ? 'replaced' : 'resolved') || input.recovery.lastLocator !== binding.locator) throw new CommandCenterMetadataError('conflict', 'Folder recovery receipt does not match its verified binding.');
      applyFolderRecoveryBinding(db, { topicId: topic.topic_id, referenceId: input.intent.referenceId, locator: binding.locator, observedRevision: binding.observedRevision, expectedSourceRevision: input.intent.expectedSourceRevision, expectedLocatorVersion: binding.expectedLocatorVersion, replacement, updatedAt: input.updatedAt });
    }
    // A Session relink changes only local metadata: binding, recovery and receipt
    // belong to this one transaction, never to independently committed steps.
    if (input.operationKind === 'topics.recovery.relink' && input.intent.addReference === false) {
      applySessionRecoveryRelink(db, { ...input.intent, updatedAt: input.updatedAt });
    }
    const recovery = input.recovery;
    const existing = db.prepare('SELECT * FROM source_recovery WHERE recovery_id = ?').get(recovery.recoveryId);
    const now = timestamp(input.updatedAt, 'updatedAt');
    db.prepare(`INSERT INTO source_recovery (recovery_id, topic_id, reference_id, source_kind, state, revision, last_locator, last_identity, failure, diagnostics_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(recovery_id) DO UPDATE SET state=excluded.state, revision=excluded.revision, last_locator=excluded.last_locator, last_identity=excluded.last_identity, failure=excluded.failure, diagnostics_json=excluded.diagnostics_json, updated_at=excluded.updated_at`).run(recovery.recoveryId, recovery.topicId, recovery.referenceId, recovery.sourceKind, recovery.state, (existing?.revision ?? 0) + 1, recovery.lastLocator ?? null, recovery.lastIdentity ?? null, recovery.failure, JSON.stringify(recovery.diagnostics ?? []), existing?.created_at ?? now, now);
    db.prepare('UPDATE topics SET revision = revision + 1, updated_at = ? WHERE topic_id = ?').run(now, input.intent.topicId);
    const updatedTopic = mapTopic(db.prepare('SELECT * FROM topics WHERE topic_id = ?').get(input.intent.topicId));
    const updatedRecovery = mapRecovery(db.prepare('SELECT * FROM source_recovery WHERE recovery_id = ?').get(recovery.recoveryId));
    const persistedResult = { ...(input.result ?? {}), recovery: updatedRecovery, topicRevision: updatedTopic.revision };
    db.prepare("UPDATE topic_operations SET state='applied', current_step='complete', result_json=?, updated_at=? WHERE logical_operation_id=?").run(JSON.stringify(persistedResult), now, input.logicalOperationId);
    return { topic: updatedTopic, recovery: updatedRecovery };
  });

  // Small aliases keep the public operation vocabulary unsurprising without
  // adding a second storage path or an untyped generic update mechanism.
  service.setConventionState = service.setSourceConventionState;
  service.getConventionState = service.getSourceConventionState;
  service.createAttentionActivityLink = service.linkAttentionActivity;
  service.upsertPolicyVersion = service.setPolicyVersion;
  service.upsertProjectionBookkeeping = service.setProjectionBookkeeping;

  function projections() {
    assertOpen();
    if (readOnly) throw new CommandCenterMetadataError('read-only', 'Read-only metadata cannot initialize derived storage.');
    if (!projectionService) projectionService = openCommandCenterProjectionService({ stateDir: resolvedStateDir, metadataService: service });
    return projectionService;
  }

  // Projection inputs are deliberately limited to authoritative sources.  The
  // metadata snapshot is always read from this validated owned database.
  service.deleteDerivedProjections = () => projections().delete();
  service.rebuildProjections = ({ authoritativeSources, onProgress } = {}) => projections().rebuild({ authoritativeSources, onProgress });
  service.getProjectionStatus = () => projections().getStatus();
  service.queryProjections = () => projections().queryProjections();

  const reconciliationClaims = installReconciliationMetadata(service, { mutate, readMany, assertMutation, ErrorType: CommandCenterMetadataError });
  installImportedHistoryMetadata(service, { mutate, inspect, readMany, ...reconciliationClaims, ErrorType: CommandCenterMetadataError });
  installTopicBootstrapMetadata(service, { mutate, inspect, readMany, assertMutation, ...reconciliationClaims, ErrorType: CommandCenterMetadataError });
  installProvisioningPrimaryMetadata(service, { mutate, inspect, readMany, assertMutation, ...reconciliationClaims, ErrorType: CommandCenterMetadataError });
  installOpenLoopMetadata(service, {
    mutate, inspect, ErrorType: CommandCenterMetadataError,
    recordAssignedIntakeOutcome: (db, result, topicId) => commitIntakeAccountingOperation(planIntakeOutcomeOperation(result), db, topicId)
  });
  installBillActionMetadata(service, { mutate, inspect, ErrorType: CommandCenterMetadataError });
  installConversationPlanMetadata(service, { mutate, inspect, ErrorType: CommandCenterMetadataError });
  installMessageIntake(service, { ErrorType: CommandCenterMetadataError });
  installOpenLoopActions(service, { ErrorType: CommandCenterMetadataError });
  installClarificationProposalMetadata(service, { mutate, inspect, ErrorType: CommandCenterMetadataError });
  installNoteProposalMetadata(service, { mutate, inspect, ErrorType: CommandCenterMetadataError });
  installTransactionIntake(service, { ErrorType: CommandCenterMetadataError });
  installDecisionMemory(service, { ErrorType: CommandCenterMetadataError });
  installEntityCorrections(service, { ErrorType: CommandCenterMetadataError });
  installSelectedSourceIntake(service, { ErrorType: CommandCenterMetadataError });
  installFinancePlan(service, { mutate, inspect, ErrorType: CommandCenterMetadataError });
  const renovation = createRenovationFollowThrough(service);
  service.recordRenovationRequirement = renovation.recordRequirement;
  service.reconcileRenovationPurchase = renovation.reconcilePurchasedItem;
  service.correctRenovationPurchase = renovation.correctPurchasedItem;
  service.recordRenovationReplacement = renovation.recordReplacementDisposition;
  service.recordRenovationFulfilment = renovation.recordFulfilment;
  service.recordRenovationStageActivation = renovation.recordStageActivation;
  service.projectRenovationStagePrerequisites = renovation.projectStagePrerequisites;
  service.projectActiveRenovationStagePrerequisites = renovation.projectActiveStagePrerequisites;
  service.recordRenovationDecisionConflict = renovation.recordDecisionConflict;
  service.reviseRenovationDecision = renovation.reviseDecision;
  if (!readOnly && operating.mode !== 'recovery-only') {
    // Historical upgrades copied source reference revisions into locators without
    // proving a marker-backed Note Folder. Quarantine those bindings once, in
    // the same SQLite transaction, before any Topic lifecycle call can use them.
    const unprovenFolders = readMany(`SELECT reference.reference_id AS referenceId, reference.topic_id AS topicId,
      reference.external_source_id AS externalSourceId, reference.last_observed_revision AS lastObservedRevision,
      locator.locator, locator.observed_revision AS observedRevision
      FROM source_references AS reference JOIN topics AS topic ON topic.topic_id = reference.topic_id
      LEFT JOIN source_locators AS locator ON locator.reference_id = reference.reference_id
      WHERE topic.lifecycle = 'active' AND reference.source_system = 'obsidian' AND reference.source_kind = 'note_folder'`, [], row => row)
      .filter(row => !isNoteFolderIdentity(row.observedRevision));
    if (unprovenFolders.length) mutate(null, db => {
      const now = new Date().toISOString();
      const insert = db.prepare(`INSERT OR IGNORE INTO source_recovery
        (recovery_id, topic_id, reference_id, source_kind, state, revision, last_locator, last_identity, failure, diagnostics_json, created_at, updated_at)
        VALUES (?, ?, ?, 'note_folder', 'required', 1, ?, ?, ?, ?, ?, ?)`);
      for (const folder of unprovenFolders) insert.run(`recovery:${folder.referenceId}`, folder.topicId, folder.referenceId,
        folder.locator ?? folder.externalSourceId, folder.observedRevision ?? folder.lastObservedRevision ?? null,
        'The historical Note Folder binding lacks a verified exact identity.',
        JSON.stringify([{ topicId: folder.topicId, referenceId: folder.referenceId, sourceKind: 'note_folder', check: 'exact-folder-identity', status: 'recovery-required', routes: ['verify-exact', 'authorized-replacement'] }]), now, now);
    });
  }
  return Object.freeze(service);
}

// Explicit local-operator initialization. Existing stores are inspected read-only:
// this command is neither a migration nor an import, and an existing compatible
// database is not claimed as an effect created by this invocation. The caller
// holds exclusive access to its approved offline state directory.
export function initializeCommandCenterMetadata({ stateDir, expectedSchemaVersion } = {}) {
  if (expectedSchemaVersion !== COMMAND_CENTER_SCHEMA_VERSION) throw new CommandCenterMetadataError('initialization-schema-mismatch', 'Initialization requires the explicitly approved current schema.');
  if (typeof stateDir !== 'string' || !path.isAbsolute(stateDir)) throw new CommandCenterMetadataError('initialization-state-invalid', 'Initialization requires an absolute approved state directory.');
  if (path.resolve(realpathSync(stateDir)) !== path.resolve(stateDir) || !lstatSync(stateDir).isDirectory()) throw new CommandCenterMetadataError('initialization-state-invalid', 'Initialization requires an existing canonical state directory.');
  const databasePath = resolveCommandCenterDatabasePath(stateDir);
  assertPluginDirectoryChain(databasePath);
  let disposition = 'existing';
  try { lstatSync(databasePath); }
  catch (error) {
    if (error?.code !== 'ENOENT') throw error;
    // The existing creation owner commits with a no-replace hard link. A
    // concurrently appearing database is a conflict, never an overwrite.
    createNewDatabase(databasePath);
    disposition = 'created';
  }
  const service = openCommandCenterMetadataService({ stateDir, readOnly: true });
  let schemaVersion;
  try {
    schemaVersion = service.getOperatingStatus().schemaVersion;
  } finally { service.close(); }
  // SQLite commit durability does not cover the later no-replace publication.
  // Also finish these flushes on execute retry after a lost response/sync error.
  // Unsupported directory-sync semantics fail explicitly; never report success
  // or delete a published database when its durability remains uncertain.
  for (const [filename, directory] of [[databasePath, false], [path.dirname(databasePath), true],
    [path.join(stateDir, 'plugins'), true], [stateDir, true]]) {
    const descriptor = openSync(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (directory ? (constants.O_DIRECTORY ?? 0) : 0));
    try { fsyncSync(descriptor); } finally { closeSync(descriptor); }
  }
  return { phase: 'verified', schemaVersion, disposition };
}

export function openCommandCenterMetadataService(options = {}) {
  const { stateDir, databasePath, capabilities, readOnly = false } = options;
  const migrationHooks = process.env.NODE_ENV === 'test' ? options[migrationTestHooksSymbol] : undefined;
  if (databasePath !== undefined && (typeof databasePath !== 'string' || databasePath.trim() === '')) throw new TypeError('databasePath must be a non-empty string');
  if (databasePath === undefined && (typeof stateDir !== 'string' || stateDir.trim() === '')) throw new TypeError('stateDir must be a non-empty string');
  if (typeof readOnly !== 'boolean') throw new TypeError('readOnly must be a boolean');
  return createService(stateDir, databasePath, capabilities, migrationHooks, readOnly);
}

export { metadataTableNames };
