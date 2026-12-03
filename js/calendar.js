// TailTerminal — compact month calendar widget (Terminal / Dashboard tab).
// No external dependencies. Hackathon dates are constants, not live data.
// The first day of the week follows the "Week begins on" setting, and the
// "today" highlight follows the Timezone setting.
import { getSettings, esc } from './api.js';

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
