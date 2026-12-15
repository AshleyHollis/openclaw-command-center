const nonBlank = value => typeof value === 'string' && value.trim().length > 0;

const unknownCoverage = 'Coverage is unknown because this response contains no maintained processing receipts.';
const coverageNote = 'Gateway availability is not treated as proof that email or Notes were processed.';

export function intakeCoverageView(rows, formatInstant) {
  return {
    unknownCoverage,
    coverageNote,
    rows: rows.map(row => {
      const paragraphs = [
        `${row.status ?? 'unknown'}${row.lastObservedAt ? ` · Last attempt ${formatInstant(row.lastObservedAt)} (${row.receiptStatus ?? 'unknown'})` : ''}${row.lastSuccessfulAt ? ` · Last successful ${formatInstant(row.lastSuccessfulAt)}` : ''}`
      ];
      if (row.nextExpectedAt) paragraphs.push(`Next expected checkpoint ${formatInstant(row.nextExpectedAt)}.`);
      if (row.lastAdmittedRetry) paragraphs.push(`Admitted-work retry ${row.lastAdmittedRetry.status} at ${formatInstant(row.lastAdmittedRetry.observedAt)} · ${row.lastAdmittedRetry.processedCount} source${row.lastAdmittedRetry.processedCount === 1 ? '' : 's'} recorded in the retry receipt${row.lastAdmittedRetry.unadmittedSourceCount ? `; ${row.lastAdmittedRetry.unadmittedSourceCount} source${row.lastAdmittedRetry.unadmittedSourceCount === 1 ? ' was not admitted and remains' : 's were not admitted and remain'} for producer recovery` : ''}. This did not scan new mail; source and outcome accounting remains separate.`);
      if (row.readerLocations) paragraphs.push(`Original-email reader links: ${row.readerLocations.status} · ${row.readerLocations.available} location${row.readerLocations.available === 1 ? '' : 's'} recorded · ${row.readerLocations.unavailable} explicitly unavailable · ${row.readerLocations.missing} without a reader receipt${row.readerLocations.lookupFailed ? ` · ${row.readerLocations.lookupFailed} lookup${row.readerLocations.lookupFailed === 1 ? '' : 's'} failed` : ''} across ${row.readerLocations.total} latest admitted source${row.readerLocations.total === 1 ? '' : 's'}${row.readerLocations.lastObservedAt ? ` · Last reader observation ${formatInstant(row.readerLocations.lastObservedAt)}` : ''}. Capture can succeed while reader refresh is unconfirmed; a recorded link is not proof it opens.`);
      if (row.readerRefresh) paragraphs.push(row.readerRefresh.status === 'unknown' ? `Reader refresh run status is unknown for this accepted capture${row.readerRefresh.lastSuccessfulAt ? ` · Previous completed refresh ${formatInstant(row.readerRefresh.lastSuccessfulAt)}` : ''}.` : `Reader refresh run: ${row.readerRefresh.status} at ${formatInstant(row.readerRefresh.observedAt)}${row.readerRefresh.failureCode ? ` (${row.readerRefresh.failureCode})` : ''} · ${row.readerRefresh.linkedCount} confirmed linked · ${row.readerRefresh.unavailableCount} confirmed unavailable of ${row.readerRefresh.selectedCount} selected${row.readerRefresh.lastSuccessfulAt ? ` · Last completed ${formatInstant(row.readerRefresh.lastSuccessfulAt)}` : ''}. This status is separate from accepted email capture; pending or failed effects may still need verification.`);
      const scopeText = scope => `${scope.folders.join(', ')} · ${formatInstant(scope.sinceUtc)} to ${formatInstant(scope.beforeUtc)} · at most ${scope.maxMessages} scanned messages per ${scope.batchKind} batch`;
      if (row.attemptScope) paragraphs.push(`Latest attempt scope: ${scopeText(row.attemptScope)}.`);
      if (row.lastSuccessfulAt && (!row.lastSuccessfulScope || JSON.stringify(row.lastSuccessfulScope) !== JSON.stringify(row.attemptScope))) paragraphs.push(row.lastSuccessfulScope ? `Last successful scope: ${scopeText(row.lastSuccessfulScope)}.` : 'Last successful scope is unknown for an older receipt.');
      if (row.sourceKind === 'email') paragraphs.push(!row.discovery || row.discovery.scope === 'unknown' ? 'Upstream discovery scope is unknown for this receipt; accounted sources do not establish whole-mailbox coverage.' : `Upstream discovery in the recorded scope: ${row.discovery.scannedCount} scanned · ${row.discovery.remainingCount} remaining · ${row.discovery.failedReadCount} failed reads${row.discovery.scanCapReached ? ' · scan cap reached' : ''}${row.discovery.canResume ? ' · continuation retained' : ''}.`);
      if (row.explanation) paragraphs.push(row.explanation);
      if (row.monthlyAudit) {
        const { timeZone, periods, excluded } = row.monthlyAudit;
        paragraphs.push(`Monthly audit (${timeZone}) · Current outcomes for retained source versions by month observed, across all recorded scopes. Discovery outside these records is unverified.`);
        for (const period of periods) paragraphs.push(period.observed
          ? `${period.month} · ${period.resolved} of ${period.observed} versions resolved · ${period.expected} expected outcomes · ${period.missing} missing · ${period.failedOrUnknown} failed or unknown · ${period.pendingDecisions} pending decisions · ${period.unresolvedTopics} awaiting a Topic`
          : `${period.month} · No retained versions observed. Coverage is unknown.`);
        if (excluded) paragraphs.push(`${excluded} versions excluded from the audit because their observation times are invalid or in the future.`);
      }
      const hasCounts = row.sourceCounts || row.outcomeCounts;
      const counts = hasCounts
        ? `${row.sourceCounts?.accounted ?? 0} of ${row.sourceCounts?.observed ?? 0} admitted sources accounted for · ${row.sourceCounts?.resolved ?? 0} resolved · ${row.outcomeCounts?.accounted ?? 0} of ${row.outcomeCounts?.expected ?? 0} outcomes accounted for · ${row.outcomeCounts?.pendingDecisions ?? 0} decisions pending · ${row.outcomeCounts?.failed ?? 0} failed outcomes`
        : undefined;
      const recent = Array.isArray(row.recentSources) ? row.recentSources : [];
      return {
        heading: row.source ?? row.sourceKind ?? 'Source',
        paragraphs,
        counts,
        recentLabel: 'Inspect ' + recent.length + ' recent source' + (recent.length === 1 ? '' : 's'),
        sources: recent.map((source, index) => ({
          heading: `Source ${index + 1}${source.observedAt ? ` · observed ${formatInstant(source.observedAt)}` : ''}`,
          summary: `${source.accounted ? 'Accounted for' : 'Partially accounted for'} · ${source.resolved ? 'Resolved' : 'Still open'} · ${source.counts?.accounted ?? 0} of ${source.counts?.expected ?? 0} outcomes`,
          checkpoint: nonBlank(source.checkpoint) ? source.checkpoint : undefined,
          enumeration: source.enumeration?.failedReadCount || source.enumeration?.remainingCount || source.enumeration?.scanCapReached
            ? `${source.enumeration.failedReadCount ?? 0} failed reads · ${source.enumeration.remainingCount ?? 0} remaining${source.enumeration.scanCapReached ? ' · scan cap reached' : ''}`
            : undefined,
          outcomes: (source.outcomes ?? []).map(outcome => {
            const target = outcome.target;
            const actionLabel = target?.kind === 'open-loop' && nonBlank(target.loopId) ? 'Review item'
              : target?.kind === 'topic-note' && [target.topicId, target.sourceReferenceId, target.sourcePath, target.sourceVersion].every(nonBlank)
                ? 'Open retained Note' : undefined;
            const focusIdentity = actionLabel && JSON.stringify(target.kind === 'open-loop'
              ? ['coverage', target.kind, target.loopId]
              : ['coverage', target.kind, target.topicId, target.sourceReferenceId, target.sourceVersion]);
            return { focusIdentity, summary: `${outcome.summary ?? 'Recorded outcome'}: ${outcome.status}`, actionLabel, target };
          })
        }))
      };
    })
  };
}

export function renderIntakeCoverage(container, view, open) {
  const document = container.ownerDocument;
  const element = (tag, text) => {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    return node;
  };
  container.append(element('h3', 'Intake coverage'));
  if (!view.rows.length) container.append(element('p', view.unknownCoverage));
  for (const row of view.rows) {
    const card = element('article'); card.className = 'cc-coverage-card';
    card.append(element('h4', row.heading), ...row.paragraphs.map(text => element('p', text)));
    if (row.counts) {
      const counts = element('p', row.counts); counts.className = 'cc-coverage-note';
      card.append(counts);
    }
    if (row.sources.length) {
      const recent = element('details'); recent.append(element('summary', row.recentLabel));
      for (const source of row.sources) {
        const entry = element('div'); entry.className = 'cc-coverage-source';
        entry.append(element('strong', source.heading), element('p', source.summary));
        if (source.checkpoint) {
          const technical = element('details');
          technical.append(element('summary', 'Technical source checkpoint'), element('code', source.checkpoint));
          entry.append(technical);
        }
        if (source.enumeration) entry.append(element('p', source.enumeration));
        const outcomes = element('ul');
        for (const outcome of source.outcomes) {
          const item = element('li'); item.append(element('span', outcome.summary));
          if (outcome.actionLabel) {
            const button = element('button', outcome.actionLabel); button.type = 'button';
            button.dataset.focusIdentity = outcome.focusIdentity;
            button.onclick = () => void open(outcome.target, button);
            item.append(button);
          }
          outcomes.append(item);
        }
        entry.append(outcomes); recent.append(entry);
      }
      card.append(recent);
    }
    container.append(card);
  }
  const note = element('p', view.coverageNote); note.className = 'cc-coverage-note';
  container.append(note);
}
