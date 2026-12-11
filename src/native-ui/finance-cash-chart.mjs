import { formatFinanceMoney as money } from './finance-dashboard.mjs';
import { parseFinanceDate } from './finance-csv.mjs';

const plotInset = 8;

/** Chart end-of-day balances on the existing plan's projection dates. */
export function createFinanceCashChart(doc, signal) {
  const element = (tag, text) => {
    const node = doc.createElement(tag);
    node.textContent = text ?? '';
    return node;
  };
  const chart = element('section');
  chart.className = 'cc-finance-cash-chart';
  chart.setAttribute('aria-label', 'Cash and savings forecast chart');
  const canvas = element('canvas');
  canvas.width = 680;
  canvas.height = 220;
  canvas.setAttribute('aria-hidden', 'true');
  const scale = element('div');
  scale.className = 'cc-finance-chart-scale';
  scale.setAttribute('aria-hidden', 'true');
  const highest = element('span');
  const lowest = element('span');
  scale.append(highest, lowest);
  const plot = element('div');
  plot.className = 'cc-finance-chart-plot';
  plot.append(scale, canvas);
  const legend = element('div');
  legend.className = 'cc-finance-chart-legend';
  const savingsLegend = element('span', 'Saved toward goal');
  legend.append(element('span', 'Available cash'), savingsLegend);
  const scenarioLegend = element('p');
  scenarioLegend.className = 'cc-finance-chart-scenario-legend';
  const horizon = element('select');
  horizon.setAttribute('aria-label', 'Forecast period');
  const firstYear = element('option', 'First year');
  firstYear.value = 'firstYear';
  const fiveYears = element('option', 'Five years');
  fiveYears.value = 'horizon';
  horizon.append(firstYear, fiveYears);
  const horizonLabel = element('label', 'Forecast period');
  horizonLabel.append(horizon);
  const comparison = element('select');
  comparison.setAttribute('aria-label', 'Compare with');
  const comparisonLabel = element('label', 'Compare with');
  comparisonLabel.append(comparison);
  const controls = element('div');
  controls.className = 'cc-finance-chart-controls';
  controls.append(horizonLabel, comparisonLabel);
  const dateControl = element('input');
  dateControl.type = 'range';
  dateControl.min = '0';
  const dateLabel = element('label', 'Inspect projection date');
  dateLabel.append(dateControl);
  const values = element('output');
  const alternateValues = element('output');
  const activity = element('div');
  activity.className = 'cc-finance-chart-activity';
  chart.append(element('h3', 'Cash and savings forecast'), controls, legend, scenarioLegend, plot, dateLabel, values, alternateValues, activity);

  let expected;
  let alternatives = [];
  let alternate;
  let points = [];
  let includingGoal = false;
  let index = 0;
  function describeValues(point, label) {
    const details = [label, `Available cash ${money(point.cashCents)}`];
    if (includingGoal) details.push(`Saved toward goal ${money(point.goalCents)}`);
    return details.join(' · ');
  }
  function draw() {
    const point = points[index];
    values.value = describeValues(point.expected, alternate ? `${point.date} · Expected plan` : point.date);
    alternateValues.hidden = !alternate;
    if (alternate) alternateValues.value = describeValues(point.alternate, alternate.label);
    dateControl.setAttribute('aria-valuetext', point.date);
    activity.replaceChildren();
    showActivity('Expected plan activity', point.expected, point.date);
    if (alternate) showActivity(`${alternate.label} activity`, point.alternate, point.date);
    const amounts = points.flatMap(point => (alternate ? [point.expected, point.alternate] : [point.expected])
      .flatMap(value => includingGoal ? [value.cashCents, value.goalCents] : [value.cashCents]));
    const minimum = Math.min(0, ...amounts);
    const maximum = Math.max(0, ...amounts);
    highest.textContent = money(maximum);
    lowest.textContent = money(minimum);
    const context = canvas.getContext('2d');
    if (!context) return;
    const start = points[0].timestamp;
    const duration = Math.max(1, points.at(-1).timestamp - start);
    const x = ({ timestamp }) => plotInset + (timestamp - start) * (canvas.width - 2 * plotInset) / duration;
    const y = amount => canvas.height - 8 - (amount - minimum) * (canvas.height - 16) / Math.max(1, maximum - minimum);
    context.clearRect(0, 0, canvas.width, canvas.height);
    context.strokeStyle = '#818791';
    context.lineWidth = 1.5;
    context.beginPath();
    context.moveTo(x(points[0]), y(0));
    context.lineTo(x(points.at(-1)), y(0));
    context.moveTo(x(point), 3);
    context.lineTo(x(point), canvas.height - 3);
    context.stroke();
    const metrics = [['cashCents', '#387cbd']];
    if (includingGoal) metrics.push(['goalCents', '#9652a6']);
    for (const series of alternate ? ['expected', 'alternate'] : ['expected']) {
      context.setLineDash(series === 'alternate' ? [8, 6] : []);
      for (const [field, color] of metrics) {
        context.strokeStyle = context.fillStyle = color;
        context.lineWidth = 4;
        context.beginPath();
        context.moveTo(x(points[0]), y(points[0][series][field]));
        for (let position = 1; position < points.length; position += 1) {
          const value = points[position];
          context.lineTo(x(value), y(points[position - 1][series][field]));
          context.lineTo(x(value), y(value[series][field]));
        }
        context.stroke();
        const markerX = x(point);
        const markerY = y(point[series][field]);
        context.beginPath();
        if (field === 'goalCents') {
          context.moveTo(markerX, markerY - 7);
          context.lineTo(markerX + 7, markerY);
          context.lineTo(markerX, markerY + 7);
          context.lineTo(markerX - 7, markerY);
          context.closePath();
        } else {
          context.arc(markerX, markerY, 6, 0, Math.PI * 2);
        }
        context.fill();
      }
    }
    context.setLineDash([]);
  }

  function showActivity(label, balance, date) {
    activity.append(element('h4', label));
    if (balance.date !== date || !balance.activity.length) {
      activity.append(element('p', 'No projected cash movements on this date.'));
      return;
    }
    const list = element('ul');
    for (const entry of balance.activity) {
      list.append(element('li', `${entry.label} · ${entry.cents > 0 ? '+' : ''}${money(entry.cents)}`));
    }
    activity.append(list);
  }

  function updatePoints() {
    const date = points[index]?.date;
    alternate = alternatives.find(scenario => scenario.id === comparison.value);
    scenarioLegend.hidden = !alternate;
    if (alternate) scenarioLegend.textContent = `Solid lines · Expected plan. Dashed lines · ${alternate.label}.`;
    const planned = expected.timeline;
    const preview = alternate?.projection.timeline ?? planned;
    const last = expected[horizon.value];
    const dates = [...new Set([...planned, ...preview].map(point => point.date))].filter(day => day <= last).sort();
    let planPoint = 0;
    let previewPoint = 0;
    points = dates.map(day => {
      while (planned[planPoint + 1]?.date <= day) planPoint += 1;
      while (preview[previewPoint + 1]?.date <= day) previewPoint += 1;
      return { date: day, timestamp: parseFinanceDate(day).getTime(), expected: planned[planPoint], alternate: preview[previewPoint] };
    });
    index = Math.max(0, (date ? dates.filter(day => day <= date).length : 1) - 1);
    dateControl.max = String(points.length - 1);
    dateControl.value = String(index);
    draw();
  }

  dateControl.addEventListener('input', event => {
    event.stopPropagation();
    index = dateControl.valueAsNumber;
    draw();
  }, { signal });
  canvas.addEventListener('click', event => {
    const bounds = canvas.getBoundingClientRect();
    const offset = (event.clientX - bounds.left) * canvas.width / bounds.width;
    const fraction = (offset - plotInset) / (canvas.width - 2 * plotInset);
    const start = points[0].timestamp;
    const target = start + fraction * (points.at(-1).timestamp - start);
    index = points.reduce((nearest, point, position) =>
      Math.abs(point.timestamp - target) < Math.abs(points[nearest].timestamp - target) ? position : nearest, 0);
    dateControl.value = String(index);
    draw();
  }, { signal });
  controls.addEventListener('input', event => { event.stopPropagation(); updatePoints(); }, { signal });
  return {
    element: chart,
    update(projection, goal, scenarios = []) {
      chart.hidden = !projection;
      if (!projection) return;
      const selected = comparison.value;
      expected = projection;
      alternatives = scenarios;
      const expectedOnly = element('option', 'Expected plan only');
      expectedOnly.value = '';
      comparison.replaceChildren(expectedOnly, ...alternatives.map(({ id, label }) => {
        const option = element('option', label);
        option.value = id;
        return option;
      }));
      comparison.value = alternatives.some(scenario => scenario.id === selected) ? selected : '';
      comparisonLabel.hidden = alternatives.length === 0;
      includingGoal = Boolean(goal);
      savingsLegend.hidden = !includingGoal;
      updatePoints();
    }
  };
}
