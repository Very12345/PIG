export const BYDAY_TO_DOW = { SU: 0, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6 };
export const DOW_TO_BYDAY = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];
const WEEKDAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

export function notConfiguredError(message, missing = []) {
  const err = new Error(message);
  err.code = 'PIG_PLUGIN_NOT_CONFIGURED';
  err.details = { configured: false, missing: Array.isArray(missing) ? missing : [missing] };
  return err;
}

export function unfoldIcsLines(text) {
  const raw = String(text ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const out = [];
  for (const line of raw) {
    if ((line.startsWith(' ') || line.startsWith('\t')) && out.length) {
      out[out.length - 1] += line.slice(1);
    } else if (line.trim()) {
      out.push(line);
    }
  }
  return out;
}

function splitOutsideQuotes(str, sep) {
  const parts = [];
  let cur = '';
  let inQ = false;
  for (const ch of str) {
    if (ch === '"') inQ = !inQ;
    if (ch === sep && !inQ) {
      parts.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  parts.push(cur);
  return parts;
}

export function parsePropLine(line) {
  let colonIdx = -1;
  let inQ = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') inQ = !inQ;
    else if (ch === ':' && !inQ) {
      colonIdx = i;
      break;
    }
  }
  if (colonIdx < 0) return null;
  const head = line.slice(0, colonIdx);
  const value = line.slice(colonIdx + 1);
  const segs = splitOutsideQuotes(head, ';');
  const name = (segs.shift() || '').trim().toUpperCase();
  const params = {};
  for (const s of segs) {
    const eq = s.indexOf('=');
    if (eq <= 0) continue;
    const k = s.slice(0, eq).trim().toUpperCase();
    let v = s.slice(eq + 1).trim();
    if (v.startsWith('"') && v.endsWith('"')) v = v.slice(1, -1);
    params[k] = v;
  }
  return { name, params, value };
}

export function unescapeIcsText(v) {
  return String(v ?? '')
    .replace(/\\n/gi, '\n')
    .replace(/\\,/g, ',')
    .replace(/\\;/g, ';')
    .replace(/\\\\/g, '\\')
    .trim();
}

/**
 * 通用墙上时间 -> UTC 毫秒换算（mo 为 1..12 日历月份），按目标 IANA 时区迭代求偏移，正确处理夏令时。
 * 不使用运行机器本机时区，因此 TZID=America/New_York 09:00 在北京机器上展开也不会漂移。
 */
export function wallTimeToUtcMs(y, mo, d, h, mi, s, timeZone) {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  const target = Date.UTC(y, mo - 1, d, h, mi, s);
  let utc = target;
  for (let i = 0; i < 4; i++) {
    const map = {};
    for (const p of dtf.formatToParts(new Date(utc))) {
      if (p.type !== 'literal') map[p.type] = Number(p.value);
    }
    const renderedAsUtc = Date.UTC(map.year, map.month - 1, map.day, map.hour % 24, map.minute, map.second);
    const diff = target - renderedAsUtc;
    utc += diff;
    if (diff === 0) break;
  }
  return utc;
}

function makeZonedFormatter(tzid) {
  return new Intl.DateTimeFormat('en-US', {
    timeZone: tzid,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    weekday: 'short',
    hourCycle: 'h23',
  });
}

export function getZonedParts(ms, timeZone) {
  const dtf = makeZonedFormatter(timeZone);
  const map = {};
  let weekday = 'Sun';
  for (const p of dtf.formatToParts(new Date(ms))) {
    if (p.type === 'weekday') weekday = p.value;
    else if (p.type !== 'literal') map[p.type] = Number(p.value);
  }
  return {
    y: map.year,
    mo: map.month,
    day: map.day,
    h: map.hour % 24,
    mi: map.minute,
    s: map.second,
    dow: WEEKDAY_NAMES.indexOf(weekday) >= 0 ? WEEKDAY_NAMES.indexOf(weekday) : 0,
  };
}

function safeWallToUtcMs(y, mo, d, h, mi, s, tzid) {
  try {
    return wallTimeToUtcMs(y, mo, d, h, mi, s, tzid);
  } catch {
    return new Date(y, mo - 1, d, h, mi, s, 0).getTime();
  }
}

export function parseIcsDateProp(prop) {
  const v = String(prop?.value || '').trim();
  const isDateOnly = String(prop?.params?.VALUE || '').toUpperCase() === 'DATE' || /^\d{8}$/.test(v);
  const tzid = prop?.params?.TZID || undefined;
  const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/.exec(v);
  if (!m) {
    const parsed = Date.parse(v);
    return { ms: Number.isFinite(parsed) ? parsed : Date.now(), allDay: isDateOnly, tzid, wall: null, isUtc: false, floating: false };
  }
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
  const h = Number(m[4] || 0), mi = Number(m[5] || 0), s = Number(m[6] || 0);
  const isZ = Boolean(m[7]);
  let ms;
  if (isDateOnly) {
    ms = new Date(y, mo - 1, d, 0, 0, 0, 0).getTime();
  } else if (isZ) {
    ms = Date.UTC(y, mo - 1, d, h, mi, s);
  } else if (tzid) {
    ms = safeWallToUtcMs(y, mo, d, h, mi, s, tzid);
  } else {
    ms = new Date(y, mo - 1, d, h, mi, s, 0).getTime();
  }
  return {
    ms,
    allDay: isDateOnly,
    tzid,
    wall: { y, mo, d, h, mi, s },
    isUtc: isZ,
    floating: !isDateOnly && !isZ && !tzid,
  };
}

export function parseRrule(str) {
  if (!str) return null;
  const obj = {
    raw: String(str).trim(),
    freq: '',
    interval: 1,
    byDay: [],
    byDaySpec: [],
    count: undefined,
    until: undefined,
    byMonthDay: [],
    byMonth: [],
  };
  for (const part of String(str).split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const k = part.slice(0, eq).trim().toUpperCase();
    const v = part.slice(eq + 1).trim();
    if (k === 'FREQ') obj.freq = v.toUpperCase();
    else if (k === 'INTERVAL') obj.interval = Math.max(1, parseInt(v, 10) || 1);
    else if (k === 'BYDAY') {
      for (const tok of v.split(',').map((x) => x.trim().toUpperCase()).filter(Boolean)) {
        const m = /^([+-]?\d+)?(SU|MO|TU|WE|TH|FR|SA)$/.exec(tok);
        if (!m) continue;
        const ordinal = m[1] ? Number(m[1]) : null;
        if (ordinal !== null && (!Number.isInteger(ordinal) || ordinal === 0)) continue;
        obj.byDay.push(m[2]);
        obj.byDaySpec.push({ raw: tok, ordinal, code: m[2], dow: BYDAY_TO_DOW[m[2]] });
      }
    } else if (k === 'COUNT') obj.count = Math.max(1, parseInt(v, 10) || 1);
    else if (k === 'UNTIL') {
      const p = parseIcsDateProp({ value: v, params: v.endsWith('Z') ? {} : { VALUE: /^\d{8}$/.test(v) ? 'DATE' : '' } });
      obj.until = p.ms;
    } else if (k === 'BYMONTHDAY') {
      obj.byMonthDay = v.split(',').map((n) => parseInt(n, 10)).filter((n) => Number.isInteger(n) && n !== 0 && Math.abs(n) <= 31);
    } else if (k === 'BYMONTH') {
      obj.byMonth = v.split(',').map((n) => parseInt(n, 10)).filter((n) => Number.isInteger(n) && n >= 1 && n <= 12);
    }
  }
  return obj;
}

function wallKeyFromParts(w) {
  return `${w.y}-${w.mo}-${w.d !== undefined ? w.d : w.day}T${w.h}:${w.mi}`;
}

export function parseVevents(icsText) {
  const lines = unfoldIcsLines(icsText);
  const events = [];
  let cur = null;
  for (const line of lines) {
    const upper = line.toUpperCase();
    if (upper === 'BEGIN:VEVENT') {
      cur = { exdateRaw: [] };
      continue;
    }
    if (upper === 'END:VEVENT') {
      if (cur) events.push(cur);
      cur = null;
      continue;
    }
    if (!cur) continue;
    const prop = parsePropLine(line);
    if (!prop) continue;
    if (prop.name === 'UID') cur.uid = prop.value.trim();
    else if (prop.name === 'SUMMARY') cur.summary = unescapeIcsText(prop.value);
    else if (prop.name === 'LOCATION') cur.location = unescapeIcsText(prop.value);
    else if (prop.name === 'DESCRIPTION') cur.description = unescapeIcsText(prop.value);
    else if (prop.name === 'DTSTART') {
      const d = parseIcsDateProp(prop);
      cur.startMs = d.ms;
      cur.allDay = d.allDay;
      cur.tzid = d.tzid;
      cur.floating = d.floating;
      cur.isUtc = d.isUtc;
      cur.wall = d.wall;
    } else if (prop.name === 'DTEND') {
      const d = parseIcsDateProp(prop);
      cur.endMs = d.ms;
      if (!cur.tzid && d.tzid) cur.tzid = d.tzid;
    } else if (prop.name === 'EXDATE') {
      for (const val of String(prop.value || '').split(',').map((s) => s.trim()).filter(Boolean)) {
        cur.exdateRaw.push({ value: val, params: { ...(prop.params || {}) } });
      }
    } else if (prop.name === 'RRULE') {
      cur.rrule = prop.value.trim();
    }
  }
  return events.map((ev, i) => {
    const startMs = Number.isFinite(ev.startMs) ? ev.startMs : Date.now();
    const endMs = Number.isFinite(ev.endMs) && ev.endMs > startMs
      ? ev.endMs
      : startMs + (ev.allDay ? 86_400_000 : 3_600_000);
    const exdates = [];
    const exWallKeys = [];
    for (const ex of ev.exdateRaw || []) {
      const params = { ...(ex.params || {}) };
      if (!params.TZID && ev.tzid && !/Z$/i.test(ex.value)) params.TZID = ev.tzid;
      const d = parseIcsDateProp({ value: ex.value, params });
      exdates.push(d.ms);
      if (d.wall) exWallKeys.push(wallKeyFromParts(d.wall));
    }
    return {
      uid: ev.uid || `pig-ics-${i}-${startMs}@local`,
      summary: ev.summary || '(无标题日程)',
      location: ev.location || '',
      description: ev.description || '',
      startMs,
      endMs,
      allDay: Boolean(ev.allDay),
      tzid: ev.tzid || undefined,
      floating: Boolean(ev.floating),
      isUtc: Boolean(ev.isUtc),
      wall: ev.wall || undefined,
      rrule: ev.rrule || undefined,
      rruleObj: parseRrule(ev.rrule),
      exdates,
      exWallKeys,
    };
  });
}

function localWallParts(ms) {
  const d = new Date(ms);
  return {
    y: d.getFullYear(),
    mo: d.getMonth() + 1,
    day: d.getDate(),
    h: d.getHours(),
    mi: d.getMinutes(),
    s: d.getSeconds(),
    dow: d.getDay(),
  };
}

function shiftCalendarDays(y, mo1, day, offsetDays) {
  const t = new Date(Date.UTC(y, mo1 - 1, day + offsetDays, 12, 0, 0));
  return { y: t.getUTCFullYear(), mo: t.getUTCMonth() + 1, day: t.getUTCDate() };
}

function daysInMonth(y, mo1) {
  // getUTCDate, not getDate: the instant is built in UTC, so reading it in local time is one day short west of UTC.
  return new Date(Date.UTC(y, mo1, 0)).getUTCDate();
}

function nthWeekdayOfMonth(y, mo1, dow, ordinal) {
  const dim = daysInMonth(y, mo1);
  if (ordinal > 0) {
    let count = 0;
    for (let d = 1; d <= dim; d++) {
      const wd = new Date(Date.UTC(y, mo1 - 1, d)).getUTCDay();
      if (wd === dow) {
        count++;
        if (count === ordinal) return d;
      }
    }
    return null;
  }
  if (ordinal < 0) {
    let count = 0;
    for (let d = dim; d >= 1; d--) {
      const wd = new Date(Date.UTC(y, mo1 - 1, d)).getUTCDay();
      if (wd === dow) {
        count++;
        if (count === Math.abs(ordinal)) return d;
      }
    }
    return null;
  }
  return null;
}

export function expandEvent(ev, { nowMs = Date.now(), fromMs, daysAhead = 90, maxInstances = 100 } = {}) {
  const dur = Math.max(0, ev.endMs - ev.startMs);
  const tzid = ev.tzid || undefined;
  const makeItem = (startMs) => {
    const item = {
      summary: ev.summary,
      location: ev.location,
      startMs,
      endMs: startMs + dur,
      uid: ev.uid,
    };
    if (ev.tzid) item.tzid = ev.tzid;
    if (ev.rrule) item.rrule = ev.rrule;
    return item;
  };

  if (!ev.rruleObj || !ev.rruleObj.freq) {
    return [makeItem(ev.startMs)];
  }
  const r = ev.rruleObj;
  const winStart = Number.isFinite(Number(fromMs)) ? Number(fromMs) : nowMs;
  const winEnd = winStart + daysAhead * 86_400_000;
  const windowItems = [];
  const firstItems = [];
  const maxSeriesCount = Number.isFinite(r.count) && r.count > 0 ? r.count : 2000;
  const maxScanSteps = 50000;
  let emittedInSeries = 0;

  const p0 = tzid
    ? (() => { const p = getZonedParts(ev.startMs, tzid); return { ...p, d: p.day }; })()
    : (() => { const p = localWallParts(ev.startMs); return { ...p, d: p.day }; })();

  const makeWallMs = (y, mo1, day, h, mi, s) => {
    if (tzid) return safeWallToUtcMs(y, mo1, day, h, mi, s, tzid);
    return new Date(y, mo1 - 1, day, h, mi, s, 0).getTime();
  };

  const exMsSet = new Set((ev.exdates || []).map(Number).filter(Number.isFinite));
  const exWallSet = new Set(ev.exWallKeys || []);

  const pushCandidate = (candMs, candWall) => {
    if (emittedInSeries >= maxSeriesCount) return false;
    if (r.until !== undefined && candMs > r.until) return false;
    if (candMs < ev.startMs) return true;
    emittedInSeries += 1;
    if (exMsSet.has(candMs) || (candWall && exWallSet.has(wallKeyFromParts({ ...candWall, d: candWall.day })))) {
      return true;
    }
    const item = makeItem(candMs);
    if (firstItems.length < maxInstances) firstItems.push(item);
    if (candMs >= winStart && candMs <= winEnd && windowItems.length < maxInstances) windowItems.push(item);
    return true;
  };

  const interval = Math.max(1, r.interval || 1);
  if (r.freq === 'DAILY') {
    const dowFilter = r.byDay.length ? new Set(r.byDay.map((c) => BYDAY_TO_DOW[c])) : null;
    const startOffsetDays = !r.count ? Math.max(0, Math.floor((winStart - ev.startMs) / (interval * 86_400_000)) - interval * 2) : 0;
    for (let step = 0, k = startOffsetDays; step < maxScanSteps; k++, step++) {
      const wd = shiftCalendarDays(p0.y, p0.mo, p0.day, k * interval);
      const cand = makeWallMs(wd.y, wd.mo, wd.day, p0.h, p0.mi, p0.s);
      if (cand > winEnd) break;
      if (dowFilter && !dowFilter.has(new Date(Date.UTC(wd.y, wd.mo - 1, wd.day)).getUTCDay())) continue;
      if (!pushCandidate(cand, { day: wd.day, y: wd.y, mo: wd.mo, h: p0.h, mi: p0.mi })) break;
    }
  } else if (r.freq === 'WEEKLY') {
    const dowTargets = (r.byDay.length ? r.byDay.map((d) => BYDAY_TO_DOW[d]) : [p0.dow]).sort((a, b) => a - b);
    const mondayOffset0 = (p0.dow + 6) % 7;
    const startWeek = !r.count ? Math.max(0, Math.floor((winStart - ev.startMs) / (7 * interval * 86_400_000)) - 1) : 0;
    for (let w = startWeek, guard = 0; guard < maxScanSteps / 7; w++, guard++) {
      const baseDayOffset = w * 7 * interval - mondayOffset0;
      let weekBroken = false;
      for (const dow of dowTargets) {
        const dayIndexInMonWeek = (dow + 6) % 7;
        const wd = shiftCalendarDays(p0.y, p0.mo, p0.day, baseDayOffset + dayIndexInMonWeek);
        const cand = makeWallMs(wd.y, wd.mo, wd.day, p0.h, p0.mi, p0.s);
        if (cand > winEnd) { weekBroken = true; break; }
        if (cand < ev.startMs) continue;
        if (!pushCandidate(cand, { day: wd.day, y: wd.y, mo: wd.mo, h: p0.h, mi: p0.mi })) { weekBroken = true; break; }
      }
      if (weekBroken) break;
    }
  } else if (r.freq === 'MONTHLY') {
    const startMonth = !r.count
      ? Math.max(0, (Math.floor((winStart - ev.startMs) / (30 * interval * 86_400_000)) - 1) * interval)
      : 0;
    for (let mIdx = startMonth, guard = 0; guard < 5000; mIdx += interval, guard++) {
      const targetMonthTotal = (p0.mo - 1) + mIdx;
      const y = p0.y + Math.floor(targetMonthTotal / 12);
      const mo1 = ((targetMonthTotal % 12) + 12) % 12 + 1;
      const dim = daysInMonth(y, mo1);
      const daySet = new Set();
      if (r.byMonthDay.length) {
        for (const rawDay of r.byMonthDay) {
          const d = rawDay > 0 ? rawDay : dim + rawDay + 1;
          if (d >= 1 && d <= dim) daySet.add(d);
        }
      }
      if (r.byDaySpec && r.byDaySpec.length) {
        const specDays = new Set();
        for (const spec of r.byDaySpec) {
          if (spec.ordinal !== null && spec.ordinal !== undefined) {
            const d = nthWeekdayOfMonth(y, mo1, spec.dow, spec.ordinal);
            if (d !== null) specDays.add(d);
          } else {
            for (let d = 1; d <= dim; d++) {
              if (new Date(Date.UTC(y, mo1 - 1, d)).getUTCDay() === spec.dow) specDays.add(d);
            }
          }
        }
        if (daySet.size) {
          for (const d of [...daySet]) if (!specDays.has(d)) daySet.delete(d);
        } else {
          for (const d of specDays) daySet.add(d);
        }
      }
      if (!daySet.size && !r.byMonthDay.length && !(r.byDaySpec && r.byDaySpec.length)) {
        if (p0.day <= dim) daySet.add(p0.day);
      }
      const days = [...daySet].sort((a, b) => a - b);
      let monthBroken = false;
      for (const day of days) {
        const cand = makeWallMs(y, mo1, day, p0.h, p0.mi, p0.s);
        if (cand > winEnd) { monthBroken = true; break; }
        if (mIdx > 0 && cand < ev.startMs) continue;
        if (!pushCandidate(cand, { day, y, mo: mo1, h: p0.h, mi: p0.mi })) { monthBroken = true; break; }
      }
      if (monthBroken) break;
    }
  } else if (r.freq === 'YEARLY') {
    const months = r.byMonth.length ? [...r.byMonth].sort((a, b) => a - b) : [p0.mo];
    const startYearStep = !r.count
      ? Math.max(0, Math.floor((winStart - ev.startMs) / (interval * 366 * 86_400_000)) - 1)
      : 0;
    for (let sIdx = startYearStep, guard = 0; guard < 2000; sIdx++, guard++) {
      const y = p0.y + sIdx * interval;
      let yearBroken = false;
      for (const mo1 of months) {
        if (mo1 < 1 || mo1 > 12) continue;
        const dim = daysInMonth(y, mo1);
        const days = r.byMonthDay.length
          ? r.byMonthDay.map((n) => (n > 0 ? n : dim + n + 1)).filter((d) => d >= 1 && d <= dim).sort((a, b) => a - b)
          : (p0.day <= dim ? [p0.day] : []); // 非闰年 2/29 等不存在日期按 RFC 忽略
        for (const day of days) {
          const cand = makeWallMs(y, mo1, day, p0.h, p0.mi, p0.s);
          if (cand > winEnd) { yearBroken = true; break; }
          if (cand < ev.startMs) continue;
          if (!pushCandidate(cand, { day, y, mo: mo1, h: p0.h, mi: p0.mi })) { yearBroken = true; break; }
        }
        if (yearBroken) break;
      }
      if (yearBroken) break;
    }
  } else {
    return [Object.assign(makeItem(ev.startMs), { rrule: ev.rrule })];
  }

  return windowItems.length ? windowItems : firstItems;
}

export function parseIcsToEventList(icsText, opts = {}) {
  const vevents = parseVevents(icsText);
  const out = [];
  for (const ev of vevents) {
    const expanded = expandEvent(ev, opts);
    for (const item of expanded) {
      if (ev.description) item.description = ev.description;
      out.push(item);
    }
  }
  out.sort((a, b) => a.startMs - b.startMs);
  return { events: out, sourceEvents: vevents };
}

export function escapeIcsText(s) {
  return String(s ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/\n/g, '\\n')
    .replace(/,/g, '\\,')
    .replace(/;/g, '\\;');
}

function formatIcsLocal(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}T${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function formatIcsUtc(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}T${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`;
}

export function buildIcsFromRules(rules = []) {
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//PIG Grid//official.ics-calendar 1.0//ZH-CN',
    'CALSCALE:GREGORIAN',
  ];
  const now = Date.now();
  for (const r of rules) {
    const id = String(r.ruleId || r.id || `rule-${now}-${Math.random().toString(36).slice(2, 8)}`);
    let startMs;
    if (r.runAt && Number.isFinite(Date.parse(r.runAt))) startMs = Date.parse(r.runAt);
    else if (r.nextRunAt && Number.isFinite(Date.parse(r.nextRunAt))) startMs = Date.parse(r.nextRunAt);
    else {
      const t = String(r.timeOfDay || '09:00').split(':');
      const d = new Date();
      d.setHours(Number(t[0]) || 9, Number(t[1]) || 0, 0, 0);
      startMs = d.getTime();
    }
    const dur = Number(r.durationMs) > 0 ? Number(r.durationMs) : 3_600_000;
    lines.push('BEGIN:VEVENT');
    lines.push(`UID:${escapeIcsText(id)}@pig.routine`);
    lines.push(`DTSTAMP:${formatIcsUtc(now)}`);
    lines.push(`DTSTART:${r.kind === 'once' ? formatIcsUtc(startMs) : formatIcsLocal(startMs)}`);
    lines.push(`DTEND:${r.kind === 'once' ? formatIcsUtc(startMs + dur) : formatIcsLocal(startMs + dur)}`);
    lines.push(`SUMMARY:${escapeIcsText(r.name || '日程')}`);
    if (r.location) lines.push(`LOCATION:${escapeIcsText(r.location)}`);
    if (r.action && typeof r.action.body === 'string' && r.action.body) {
      lines.push(`DESCRIPTION:${escapeIcsText(r.action.body)}`);
    }
    if (Array.isArray(r.daysOfWeek) && r.daysOfWeek.length) {
      const byday = [...new Set(r.daysOfWeek)].map((d) => DOW_TO_BYDAY[Number(d)]).filter(Boolean).join(',');
      if (byday) lines.push(`RRULE:FREQ=WEEKLY;BYDAY=${byday}`);
    }
    lines.push('END:VEVENT');
  }
  lines.push('END:VCALENDAR');
  return lines.join('\r\n') + '\r\n';
}
