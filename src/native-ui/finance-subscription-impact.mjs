import { formatFinanceMoney as money } from './finance-dashboard.mjs';
import { parseFinanceDate } from './finance-csv.mjs';

const dayMillis = 86_400_000;

export function createFinanceSubscriptionImpact(doc, signal) {
  const node = (tag, text) => {
    const element = doc.createElement(tag);
    if (text !== undefined) element.textContent = text;
    return element;
  };
  const details = node('details');
  details.className = 'cc-finance-subscription-impact';
  const toggle = node('summary', 'Subscription impact on your savings goal');
  const content = node('div');
  details.append(toggle, content);
  let candidates = [];
  let forecast;

  function render() {
    content.replaceChildren();
    details.hidden = !candidates.length;
    if (!details.open || details.hidden) return;
    if (!forecast?.goal) {
      content.append(node('p', 'Enter your savings goal and Cash Plan assumptions to compare funding dates.'));
      return;
    }
    const { expected, project, start } = forecast;
    const table = node('table');
    table.append(node('caption', expected.fundedOn ? `Expected funding date ${expected.fundedOn}` : 'The expected plan has no funding date in five years.'));
    const head = table.createTHead().insertRow();
    for (const label of ['Subscription', 'First charge avoided', 'Estimated annual saving', 'Goal funding']) {
      const cell = node('th', label);
      cell.scope = 'col';
      head.append(cell);
    }
    const rows = candidates.map(charge => {
      const annual = charge.blocked ? null : charge.cents * (charge.annual ? 1 : 12);
      if (charge.blocked) return { charge, annual, note: 'Check the source charges' };
      if (!charge.date || charge.date < start) return { charge, annual, note: 'Enter a first avoidable charge on or after the projection start' };
      if (charge.date > expected.horizon) return { charge, annual, note: 'First charge falls beyond the five-year forecast' };
      const fundedOn = project(charge);
      if (!fundedOn) return { charge, annual, note: 'No funding date in five years', compared: true };
      const days = expected.fundedOn ? (parseFinanceDate(expected.fundedOn) - parseFinanceDate(fundedOn)) / dayMillis : null;
      const note = days === null ? 'Funds the goal within five years'
        : days > 0 ? `${days} ${days === 1 ? 'day' : 'days'} sooner` : 'Same date';
      return { charge, annual, fundedOn, note, compared: true };
    }).sort((left, right) => Boolean(right.compared) - Boolean(left.compared) ||
      (left.fundedOn ?? '\uffff').localeCompare(right.fundedOn ?? '\uffff') || (right.annual ?? 0) - (left.annual ?? 0) ||
      left.charge.name.localeCompare(right.charge.name));
    const body = table.createTBody();
    for (const { charge, annual, fundedOn, note } of rows) {
      const row = body.insertRow();
      const name = node('th', charge.name);
      name.scope = 'row';
      const result = node('td');
      if (fundedOn) {
        const time = node('time', fundedOn);
        time.dateTime = fundedOn;
        result.append(time);
      }
      result.append(node('div', note));
      row.append(name, node('td', charge.blocked ? '—' : charge.date || '—'), node('td', annual === null ? '—' : money(annual)), result);
    }
    content.append(node('p', 'Each row previews one cancellation at the expected bill amounts. Include only charges already in your regular costs.'), table);
  }

  details.addEventListener('toggle', render, { signal });
  return {
    details,
    focus() {
      if (details.hidden) return;
      details.open = true;
      toggle.focus();
    },
    update(nextForecast) { forecast = nextForecast; render(); },
    setCandidates(next) { candidates = next; }
  };
}
