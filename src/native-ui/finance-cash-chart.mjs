import { formatFinanceMoney as money } from './finance-dashboard.mjs';
import { parseFinanceDate } from './finance-csv.mjs';

/** Chart end-of-day balances on the existing plan's projection dates. */
export function createFinanceCashChart(doc, signal) {
  const element = (tag, text) => {
    const node = doc.createElement(tag);
    node.textContent = text ?? '';
    return node;
  };
  const chart = element('section');
  chart.className = 'cc-finance-cash-chart';
  chart.setAttribute('aria-label', 'First-year cash and savings chart');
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
  const dateControl = element('input');
  dateControl.type = 'range';
  dateControl.min = '0';
  const dateLabel = element('label', 'Inspect projection date');
  dateLabel.append(dateControl);
  const values = element('output');
  chart.append(element('h3', 'First-year forecast'), legend, plot, dateLabel, values);

  let points = [];
  let includingGoal = false;
  let index = 0;
  function draw() {
    const point = points[index];
    const details = [point.date, `Available cash ${money(point.cashCents)}`];
    if (includingGoal) details.push(`Saved toward goal ${money(point.goalCents)}`);
    values.value = details.join(' · ');
    dateControl.setAttribute('aria-valuetext', point.date);
    const amounts = points.flatMap(value => includingGoal ? [value.cashCents, value.goalCents] : [value.cashCents]);
    const minimum = Math.min(0, ...amounts);
    const maximum = Math.max(0, ...amounts);
    highest.textContent = money(maximum);
    lowest.textContent = money(minimum);
    const context = canvas.getContext('2d');
    if (!context) return;
    const start = parseFinanceDate(points[0].date).getTime();
    const duration = Math.max(1, parseFinanceDate(points.at(-1).date) - start);
    const x = date => 8 + (parseFinanceDate(date) - start) * (canvas.width - 16) / duration;
    const y = amount => canvas.height - 8 - (amount - minimum) * (canvas.height - 16) / Math.max(1, maximum - minimum);
    context.clearRect(0, 0, canvas.width, canvas.height);
    context.strokeStyle = '#818791';
    context.lineWidth = 1.5;
    context.beginPath();
    context.moveTo(x(points[0].date), y(0));
    context.lineTo(x(points.at(-1).date), y(0));
    context.moveTo(x(point.date), 3);
    context.lineTo(x(point.date), canvas.height - 3);
    context.stroke();
    const series = [['cashCents', '#387cbd']];
    if (includingGoal) series.push(['goalCents', '#9652a6']);
    for (const [field, color] of series) {
      context.strokeStyle = context.fillStyle = color;
      context.lineWidth = 4;
      context.beginPath();
      context.moveTo(x(points[0].date), y(points[0][field]));
      for (let position = 1; position < points.length; position += 1) {
        const value = points[position];
        context.lineTo(x(value.date), y(points[position - 1][field]));
        context.lineTo(x(value.date), y(value[field]));
      }
      context.stroke();
      context.beginPath();
      context.arc(x(point.date), y(point[field]), 5, 0, Math.PI * 2);
      context.fill();
    }
  }

  dateControl.addEventListener('input', event => {
    event.stopPropagation();
    index = dateControl.valueAsNumber;
    draw();
  }, { signal });
  return {
    element: chart,
    update(projection, goal) {
      chart.hidden = !projection;
      if (!projection) return;
      const date = points[index]?.date;
      points = projection.timeline.filter(point => point.date <= projection.firstYear);
      includingGoal = Boolean(goal);
      savingsLegend.hidden = !includingGoal;
      index = Math.max(0, points.findIndex(point => point.date === date));
      dateControl.max = String(points.length - 1);
      dateControl.value = String(index);
      draw();
    }
  };
}
