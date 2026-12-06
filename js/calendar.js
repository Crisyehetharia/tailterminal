// TailTerminal — compact month calendar widget (Terminal / Dashboard tab).
// No external dependencies. Hackathon dates are constants, not live data.
// The first day of the week follows the "Week begins on" setting, and the
// "today" highlight follows the Timezone setting.
import { getSettings, esc, fmt } from './api.js';

// Short labels shown under the day number; the full meaning is the title.
export const HACKATHON_DATES = {
  '2026-12-15': { label: 'Submit', title: 'Deadline submit hackathon' },
  '2026-12-22': { label: 'Hasil', title: 'Pengumuman hasil hackathon' },
  '2026-12-31': { label: 'Key habis', title: 'Kunci Analyst CoinGecko habis' },
};

// Pure: month grid — weeks of 7 cells { y, m, d, inMonth }.
// month is 0-based (0 = January). weekStartsOn: 'monday' | 'sunday'.
export function getMonthGrid(year, month, weekStartsOn = 'monday') {
  const firstDow = new Date(year, month, 1).getDay(); // 0 Sun .. 6 Sat
  const startOffset = weekStartsOn === 'sunday' ? firstDow : (firstDow + 6) % 7;
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const daysInPrevMonth = new Date(year, month, 0).getDate();
  const total = Math.ceil((startOffset + daysInMonth) / 7) * 7;
  const cells = [];
  for (let i = 0; i < total; i++) {
    const dayNum = i - startOffset + 1;
    if (dayNum < 1) {
      cells.push({ y: month === 0 ? year - 1 : year, m: (month + 11) % 12, d: daysInPrevMonth + dayNum, inMonth: false });
    } else if (dayNum > daysInMonth) {
      cells.push({ y: month === 11 ? year + 1 : year, m: (month + 1) % 12, d: dayNum - daysInMonth, inMonth: false });
    } else {
      cells.push({ y: year, m: month, d: dayNum, inMonth: true });
    }
  }
  const weeks = [];
  for (let w = 0; w < cells.length; w += 7) weeks.push(cells.slice(w, w + 7));
  return weeks;
}

export function weekdayLabels(weekStartsOn = 'monday') {
  return weekStartsOn === 'sunday'
    ? ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
    : ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
}

export function monthName(year, month) {
  return new Date(year, month, 1).toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
}

function dateKey(y, m, d) {
  return y + '-' + String(m + 1).padStart(2, '0') + '-' + String(d).padStart(2, '0');
}

// Today (year / 0-based month / day) in the given IANA timezone, so the
// highlight follows the Timezone setting, not the machine's local clock.
export function getTodayParts(timezone) {
  const tz = timezone || 'Asia/Jakarta';
  try {
    const dtf = new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' });
    const p = {};
    for (const part of dtf.formatToParts(new Date())) p[part.type] = part.value;
    return { y: Number(p.year), m: Number(p.month) - 1, d: Number(p.day) };
  } catch {
    const d = new Date();
    return { y: d.getFullYear(), m: d.getMonth(), d: d.getDate() };
  }
}

export function renderCalendar(container) {
  const s = getSettings();
  const today = getTodayParts(s.timezone);
  let viewY = today.y;
  let viewM = today.m;

  function draw() {
    const weeks = getMonthGrid(viewY, viewM, s.weekBeginsOn);
    const labels = weekdayLabels(s.weekBeginsOn);
    container.innerHTML = `
      <div class="cal-head">
        <button class="btn cal-nav" type="button" data-cal-nav="-1" aria-label="Previous month">‹</button>
        <b>${esc(monthName(viewY, viewM))}</b>
        <button class="btn cal-nav" type="button" data-cal-nav="1" aria-label="Next month">›</button>
      </div>
      <table class="cal-table"><thead><tr>${labels.map(l => `<th>${l}</th>`).join('')}</tr></thead>
      <tbody>${weeks.map(w => `<tr>${w.map(c => {
        const mark = HACKATHON_DATES[dateKey(c.y, c.m, c.d)];
        const isToday = c.inMonth && c.y === today.y && c.m === today.m && c.d === today.d;
        const cls = ['cal-day', c.inMonth ? '' : 'cal-out', isToday ? 'cal-today' : '', mark ? 'cal-marked' : '']
          .filter(Boolean).join(' ');
        return `<td class="${cls}"${mark ? ` title="${esc(mark.title)}"` : ''}>${c.d}${mark ? `<span class="cal-label">${esc(mark.label)}</span>` : ''}</td>`;
      }).join('')}</tr>`).join('')}</tbody></table>
      <p class="hint">Hackathon: 15 Dec submit deadline · 22 Dec results · 31 Dec Analyst key expires.</p>`;
    container.querySelectorAll('[data-cal-nav]').forEach(btn => {
      btn.addEventListener('click', () => {
        viewM += Number(btn.dataset.calNav);
        if (viewM < 0) { viewM = 11; viewY--; }
        if (viewM > 11) { viewM = 0; viewY++; }
        draw();
      });
    });
  }
  draw();
}

// ---- Daily realized P&L calendar (paper trading, spot) ----
// Paper state lives under the same localStorage key as paper.js
// ('tt_paper_v1'). Realized P&L is recorded on each SELL trade as
// `realizedPnl` (see applyPaperTrade / doTrade in paper.js): qty sold times
// (sell price − average cost held before the sell). SELL trades from before
// this recording started carry no realizedPnl and are deliberately NOT
// reconstructed — days before the start date show no data.
export const PNL_RECORDING_SINCE = '2026-12-06';
const PNL_PAPER_KEY = 'tt_paper_v1';
// A day net inside ±$0.005 counts as zero (float dust from average-cost
// math), so a break-even close shows as neither a profit nor a loss day.
const PNL_ZERO_EPS = 0.005;

// Pure: ms timestamp -> 'YYYY-MM-DD' in the given IANA timezone.
export function dateKeyInTimezone(ts, timezone) {
  const tz = timezone || 'Asia/Jakarta';
  try {
    const dtf = new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' });
    const p = {};
    for (const part of dtf.formatToParts(new Date(ts))) p[part.type] = part.value;
    return p.year + '-' + p.month + '-' + p.day;
  } catch {
    const d = new Date(ts);
    return d.getUTCFullYear() + '-' + String(d.getUTCMonth() + 1).padStart(2, '0') + '-' + String(d.getUTCDate()).padStart(2, '0');
  }
}

// Pure: paper trades -> { byDay: { 'YYYY-MM-DD': netRealizedPnl }, days: [keys] }.
// Only SELL trades with a finite recorded realizedPnl count. BUY trades and
// older SELL trades without realizedPnl are ignored (not reconstructed).
export function getDailyPnl(trades, timezone) {
  const byDay = {};
  for (const t of Array.isArray(trades) ? trades : []) {
    if (!t || t.side !== 'SELL' || !Number.isFinite(t.realizedPnl) || !Number.isFinite(t.ts)) continue;
    const k = dateKeyInTimezone(t.ts, timezone);
    byDay[k] = (byDay[k] || 0) + t.realizedPnl;
  }
  return { byDay, days: Object.keys(byDay).sort() };
}

// Load the paper journal from localStorage and aggregate realized P&L by day.
// Never throws: corrupt or missing state yields an empty calendar.
export function loadDailyPnl() {
  const s = getSettings();
  try {
    const raw = localStorage.getItem(PNL_PAPER_KEY);
    if (!raw) return { byDay: {}, days: [] };
    const parsed = JSON.parse(raw);
    return getDailyPnl(Array.isArray(parsed && parsed.trades) ? parsed.trades : [], s.timezone);
  } catch {
    return { byDay: {}, days: [] };
  }
}

// Two separate views over ONE month grid. "Profit" shows only days whose net
// realized P&L is positive (green); "Loss" only days whose net is negative
// (red). Each day cell shows its net P&L for that day; days with no recorded
// closes show nothing — never zero. The hackathon-dates calendar above is
// untouched and separate.
export function renderPnlCalendar(container) {
  const s = getSettings();
  const today = getTodayParts(s.timezone);
  let view = 'profit'; // 'profit' | 'loss'
  let viewY = today.y;
  let viewM = today.m;

  function monthStats(byDay) {
    let profitDays = 0, lossDays = 0, profitTotal = 0, lossTotal = 0;
    for (const k of Object.keys(byDay)) {
      const parts = k.split('-');
      const y = Number(parts[0]);
      const m = Number(parts[1]);
      if (y !== viewY || m !== viewM + 1) continue;
      const net = byDay[k];
      if (net > PNL_ZERO_EPS) { profitDays++; profitTotal += net; }
      else if (net < -PNL_ZERO_EPS) { lossDays++; lossTotal += net; }
    }
    return { profitDays, lossDays, profitTotal, lossTotal };
  }

  function draw() {
    const { byDay } = loadDailyPnl();
    const stats = monthStats(byDay);
    const weeks = getMonthGrid(viewY, viewM, s.weekBeginsOn);
    const labels = weekdayLabels(s.weekBeginsOn);
    const isProfit = view === 'profit';
    const summary = isProfit
      ? (stats.profitDays > 0
        ? stats.profitDays + ' profit day' + (stats.profitDays > 1 ? 's' : '') + ' · +' + fmt.usd(stats.profitTotal) + ' this month'
        : 'No profit days this month yet.')
      : (stats.lossDays > 0
        ? stats.lossDays + ' loss day' + (stats.lossDays > 1 ? 's' : '') + ' · ' + fmt.usd(stats.lossTotal) + ' this month'
        : 'No loss days this month yet.');
    container.innerHTML = `
      <div class="seg pnl-tabs">
        <button class="btn seg-btn${isProfit ? ' btn-primary' : ''}" type="button" data-pnl-view="profit">Profit</button>
        <button class="btn seg-btn${isProfit ? '' : ' btn-primary'}" type="button" data-pnl-view="loss">Loss</button>
      </div>
      <div class="cal-head">
        <button class="btn cal-nav" type="button" data-pnl-nav="-1" aria-label="Previous month">‹</button>
        <b>${esc(monthName(viewY, viewM))}</b>
        <button class="btn cal-nav" type="button" data-pnl-nav="1" aria-label="Next month">›</button>
      </div>
      <table class="cal-table"><thead><tr>${labels.map(l => `<th>${l}</th>`).join('')}</tr></thead>
      <tbody>${weeks.map(w => `<tr>${w.map(c => {
        const net = byDay[dateKey(c.y, c.m, c.d)];
        const show = Number.isFinite(net) && ((isProfit && net > PNL_ZERO_EPS) || (!isProfit && net < -PNL_ZERO_EPS));
        const isToday = c.inMonth && c.y === today.y && c.m === today.m && c.d === today.d;
        const cls = ['cal-day', c.inMonth ? '' : 'cal-out', isToday ? 'pnl-today' : '', show ? (isProfit ? 'pnl-day-profit' : 'pnl-day-loss') : '']
          .filter(Boolean).join(' ');
        const amt = show ? `<span class="pnl-amt ${isProfit ? 'profit' : 'loss'}">${esc((net > 0 ? '+' : '') + fmt.usd(net))}</span>` : '';
        const title = show ? `Net realized P&L ${fmt.usd(net)} on ${dateKey(c.y, c.m, c.d)}` : '';
        return `<td class="${cls}"${title ? ` title="${esc(title)}"` : ''}>${c.d}${amt}</td>`;
      }).join('')}</tr>`).join('')}</tbody></table>
      <p class="pnl-summary">${esc(summary)}</p>
      <p class="hint">Realized P&amp;L from spot paper sells, recorded from 6 Dec 2026. Days before that have no data — past P&amp;L was not recorded and is not shown. Paper trading only — simulated, no real funds.</p>`;
    container.querySelectorAll('[data-pnl-view]').forEach(btn => {
      btn.addEventListener('click', () => { view = btn.dataset.pnlView; draw(); });
    });
    container.querySelectorAll('[data-pnl-nav]').forEach(btn => {
      btn.addEventListener('click', () => {
        viewM += Number(btn.dataset.pnlNav);
        if (viewM < 0) { viewM = 11; viewY--; }
        if (viewM > 11) { viewM = 0; viewY++; }
        draw();
      });
    });
  }
  draw();
  // Refresh when any paper trade happens elsewhere (Terminal ticket, Paper tab).
  document.addEventListener('tt:paper-changed', draw);
}
