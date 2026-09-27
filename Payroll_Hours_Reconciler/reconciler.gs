/**
 * PAYROLL HOURS RECONCILER
 * Google Sheets + Apps Script. No add-ons, no external services, no API keys.
 *
 * Checks a clock export against the published schedule, flags every
 * disagreement, computes overtime on the employer's designated FLSA workweek,
 * and refuses to report READY while anything is unresolved.
 *
 * Built on camera for "Build It With AI". The three prompts that produced it
 * are in CLAUDE_PROMPT.txt, word for word.
 */

var SHEETS = {
  schedule: 'Schedule',
  clock: 'Clock',
  rates: 'Rates',
  settings: 'Settings',
  recon: 'Reconciliation',
  exceptions: 'Exceptions',
  summary: 'Summary'
};

var DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/** Flags that stop payroll. Everything else is "review". */
var BLOCKING = {
  MISSING_OUT: 1, MISSING_IN: 1, NO_PUNCH: 1,
  ZERO_OR_NEGATIVE: 1, BAD_SCHEDULE_TIME: 1, BAD_DATE: 1, LONG_SHIFT: 1
};

/* ---------------- parsing ---------------- */

function parseHM(s) {
  if (s === null || s === undefined) return null;
  s = String(s).trim();
  if (!s) return null;
  var m = s.match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  var h = +m[1], mi = +m[2];
  if (h > 23 || mi > 59) return null;
  return h * 60 + mi;
}

function parseDate(s) {
  if (s === null || s === undefined) return null;
  s = String(s).trim();
  var m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  var d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  // reject dates that do not exist, e.g. 2026-09-31
  if (d.getUTCFullYear() !== +m[1] || d.getUTCMonth() !== +m[2] - 1 || d.getUTCDate() !== +m[3]) return null;
  return d;
}

function dayNumber(d) { return Math.round(d.getTime() / 86400000); }
function dayToISO(n) { return new Date(n * 86400000).toISOString().slice(0, 10); }

/**
 * The fixed seven-day FLSA workweek containing this date.
 * Derived from the DATE and the configured start weekday — never from the
 * position of the row in the file, and never from the pay period.
 */
function workweekStartDay(dayNum, startDayName) {
  var target = DAYS.indexOf(startDayName);
  if (target < 0) target = 0;
  // 1970-01-01 (day 0) was a Thursday = index 4
  var weekday = (((dayNum + 4) % 7) + 7) % 7;
  var back = (((weekday - target) % 7) + 7) % 7;
  return dayNum - back;
}

/**
 * Worked minutes for one punch pair. An end at or before the start means the
 * shift ran past midnight; it still belongs to the day it started.
 */
function spanMinutes(inMin, outMin, breakMin) {
  var out = outMin + (outMin <= inMin ? 1440 : 0);
  return (out - inMin) - (breakMin || 0);
}

/* ---------------- the engine ---------------- */

function buildReconciliation(input) {
  var set = input.settings;
  var rates = input.rates;
  var dailyT = set.dailyOtThreshold * 60;
  var weeklyT = set.weeklyOtThreshold * 60;

  var sched = {}, clock = {}, keys = {};
  input.schedule.forEach(function (r) { var k = r.employee + '|' + r.date; sched[k] = r; keys[k] = 1; });
  input.clock.forEach(function (r) { var k = r.employee + '|' + r.date; clock[k] = r; keys[k] = 1; });

  var rows = [];
  Object.keys(keys).forEach(function (k) {
    var i = k.indexOf('|');
    var emp = k.slice(0, i), dateStr = k.slice(i + 1);
    var s = sched[k] || null, c = clock[k] || null;
    var d = parseDate(dateStr);
    var flags = [];

    /* scheduled span */
    var scheduledMin = null, sIn = null, sOut = null;
    if (s) {
      var a = parseHM(s.start), b = parseHM(s.end);
      if (a === null || b === null) flags.push('BAD_SCHEDULE_TIME');
      else { sIn = a; sOut = b + (b <= a ? 1440 : 0); scheduledMin = (sOut - sIn) - (Number(s.unpaidBreak) || 0); }
    }

    /* actual span — null means unresolved, which is NOT the same as zero */
    var actualMin = null;
    if (!c) {
      flags.push('NO_PUNCH');
    } else {
      var ci = parseHM(c.in), co = parseHM(c.out);
      if (ci === null) flags.push('MISSING_IN');
      else if (co === null) flags.push('MISSING_OUT');
      else {
        var cIn = ci, cOut = co + (co <= ci ? 1440 : 0);
        actualMin = (cOut - cIn) - (Number(c.break) || 0);
        if (actualMin > 16 * 60) flags.push('LONG_SHIFT');
        if (actualMin <= 0) flags.push('ZERO_OR_NEGATIVE');
        if (s && sIn !== null) {
          if ((sIn - cIn) > set.graceMinutes) flags.push('EARLY_IN');
          if ((cOut - sOut) > set.graceMinutes) flags.push('LATE_OUT');
        }
        if (actualMin > set.mealRequiredAfterHours * 60 && (Number(c.break) || 0) < set.mealMinimumMinutes) {
          flags.push('SHORT_MEAL');
        }
      }
    }
    if (!s && c) flags.push('UNSCHEDULED');
    if (d === null) flags.push('BAD_DATE');

    flags.sort();
    rows.push({
      employee: emp, date: dateStr, day: d === null ? null : dayNumber(d),
      scheduledMin: scheduledMin, actualMin: actualMin,
      flags: flags, rate: rates[emp] === undefined ? null : Number(rates[emp])
    });
  });

  rows.sort(function (a, b) {
    if (a.employee !== b.employee) return a.employee < b.employee ? -1 : 1;
    return a.date < b.date ? -1 : a.date > b.date ? 1 : 0;
  });

  /* ---- overtime, on the real workweek, accruing in date order ---- */
  var groups = {};
  rows.forEach(function (r) {
    r.week = r.day === null ? null : dayToISO(workweekStartDay(r.day, set.workweekStart));
    if (r.week === null) return;
    var key = r.employee + '|' + r.week;
    (groups[key] = groups[key] || []).push(r);
  });

  var weekTotals = {};
  Object.keys(groups).forEach(function (key) {
    var group = groups[key].slice().sort(function (a, b) { return a.day - b.day; });
    var straightSoFar = 0, tot = 0, dot = 0, wot = 0;
    group.forEach(function (r) {
      if (r.actualMin === null) {          // unresolved shifts never enter the pay math
        r.dailyOtMin = r.weeklyOtMin = r.regularMin = null;
        return;
      }
      var dayOt = (dailyT > 0 && r.actualMin > dailyT) ? r.actualMin - dailyT : 0;
      var straight = r.actualMin - dayOt;
      var room = Math.max(0, weeklyT - straightSoFar);
      var weekOt = Math.max(0, straight - room);
      straightSoFar += straight;
      r.dailyOtMin = dayOt;
      r.weeklyOtMin = weekOt;
      r.regularMin = r.actualMin - dayOt - weekOt;
      tot += r.actualMin; dot += dayOt; wot += weekOt;
    });
    weekTotals[key] = { totalMin: tot, dailyOtMin: dot, weeklyOtMin: wot, regularMin: tot - dot - wot };
  });

  /* a workweek is partial when part of it falls outside the data we were given */
  var minDay = null, maxDay = null;
  rows.forEach(function (r) {
    if (r.day === null) return;
    if (minDay === null || r.day < minDay) minDay = r.day;
    if (maxDay === null || r.day > maxDay) maxDay = r.day;
  });
  var partialWeeks = [];
  Object.keys(groups).forEach(function (key) {
    var wkStart = dayNumber(parseDate(key.slice(key.indexOf('|') + 1)));
    if (wkStart < minDay || wkStart + 6 > maxDay) partialWeeks.push(key);
  });
  partialWeeks.sort();

  /* ---- money ---- */
  rows.forEach(function (r) {
    if (r.actualMin === null || r.rate === null) {
      r.gross = null;
    } else {
      r.gross = money(
        (r.regularMin / 60) * r.rate +
        (r.dailyOtMin / 60) * r.rate * 1.5 +
        (r.weeklyOtMin / 60) * r.rate * 1.5
      );
    }
    r.varianceMin = (r.actualMin === null || r.scheduledMin === null) ? null : r.actualMin - r.scheduledMin;
  });

  /* ---- exceptions ---- */
  var exceptions = [];
  rows.forEach(function (r) {
    r.flags.forEach(function (f) {
      exceptions.push({ employee: r.employee, date: r.date, flag: f, blocking: !!BLOCKING[f] });
    });
  });
  partialWeeks.forEach(function (key) {
    var i = key.indexOf('|');
    exceptions.push({
      employee: key.slice(0, i), date: key.slice(i + 1), flag: 'PARTIAL_WEEK', blocking: false
    });
  });
  var RANK = { NO_PUNCH: 0, MISSING_OUT: 0, MISSING_IN: 0, ZERO_OR_NEGATIVE: 1, BAD_DATE: 1, BAD_SCHEDULE_TIME: 1, LONG_SHIFT: 2 };
  exceptions.sort(function (a, b) {
    if (a.blocking !== b.blocking) return a.blocking ? -1 : 1;
    var ra = RANK[a.flag] === undefined ? 9 : RANK[a.flag];
    var rb = RANK[b.flag] === undefined ? 9 : RANK[b.flag];
    if (ra !== rb) return ra - rb;
    if (a.employee !== b.employee) return a.employee < b.employee ? -1 : 1;
    return a.date < b.date ? -1 : a.date > b.date ? 1 : 0;
  });

  /* ---- summary: totals carry only resolved shifts, and say so ---- */
  var t = { actualMin: 0, scheduledMin: 0, regularMin: 0, dailyOtMin: 0, weeklyOtMin: 0, gross: 0, varianceMin: 0 };
  var unresolved = 0;
  rows.forEach(function (r) {
    if (r.actualMin === null) unresolved++;
    if (r.actualMin !== null) t.actualMin += r.actualMin;
    if (r.scheduledMin !== null) t.scheduledMin += r.scheduledMin;
    if (r.regularMin !== null && r.regularMin !== undefined) t.regularMin += r.regularMin;
    if (r.dailyOtMin !== null && r.dailyOtMin !== undefined) t.dailyOtMin += r.dailyOtMin;
    if (r.weeklyOtMin !== null && r.weeklyOtMin !== undefined) t.weeklyOtMin += r.weeklyOtMin;
    if (r.gross !== null) t.gross += r.gross;
    if (r.varianceMin !== null) t.varianceMin += r.varianceMin;
  });
  t.gross = money(t.gross);

  var blockingCount = exceptions.filter(function (e) { return e.blocking; }).length;

  return {
    rows: rows,
    exceptions: exceptions,
    weekTotals: weekTotals,
    partialWeeks: partialWeeks,
    summary: {
      totals: t,
      unresolvedShifts: unresolved,
      blockingCount: blockingCount,
      status: blockingCount === 0 ? 'READY' : 'BLOCKED'
    }
  };
}

/** Payroll rounds half away from zero. */
function money(n) {
  var sign = n < 0 ? -1 : 1;
  return sign * Math.round(Math.abs(n) * 100 + 1e-9) / 100;
}

/* ---------------- sheet I/O ---------------- */

function readSheet_(ss, name) {
  var sh = ss.getSheetByName(name);
  if (!sh) throw new Error('Missing tab: "' + name + '". Run Payroll Check > Set up tabs first.');
  var v = sh.getDataRange().getValues();
  return v.slice(1).filter(function (r) { return String(r[0]).trim() !== ''; });
}

function cellText_(v) {
  if (v instanceof Date) {
    return ('0' + v.getHours()).slice(-2) + ':' + ('0' + v.getMinutes()).slice(-2);
  }
  return String(v === null || v === undefined ? '' : v).trim();
}

function cellDate_(v) {
  if (v instanceof Date) {
    return v.getFullYear() + '-' + ('0' + (v.getMonth() + 1)).slice(-2) + '-' + ('0' + v.getDate()).slice(-2);
  }
  return String(v === null || v === undefined ? '' : v).trim();
}

function readInput_(ss) {
  var raw = {};
  readSheet_(ss, SHEETS.settings).forEach(function (r) { raw[String(r[0]).trim()] = r[1]; });
  var rates = {};
  readSheet_(ss, SHEETS.rates).forEach(function (r) { rates[String(r[0]).trim()] = Number(r[1]); });
  return {
    schedule: readSheet_(ss, SHEETS.schedule).map(function (r) {
      return { employee: String(r[0]).trim(), date: cellDate_(r[1]), start: cellText_(r[2]), end: cellText_(r[3]), unpaidBreak: Number(r[4]) || 0 };
    }),
    clock: readSheet_(ss, SHEETS.clock).map(function (r) {
      return { employee: String(r[0]).trim(), date: cellDate_(r[1]), in: cellText_(r[2]), out: cellText_(r[3]), break: Number(r[4]) || 0 };
    }),
    rates: rates,
    settings: {
      workweekStart: String(raw['workweek_start'] || 'Sunday').trim(),
      dailyOtThreshold: Number(raw['daily_ot_threshold'] || 0),
      weeklyOtThreshold: Number(raw['weekly_ot_threshold'] || 40),
      graceMinutes: Number(raw['grace_minutes'] || 0),
      mealRequiredAfterHours: Number(raw['meal_required_after_hours'] || 999),
      mealMinimumMinutes: Number(raw['meal_minimum_minutes'] || 0)
    }
  };
}

function h(min) { return (min === null || min === undefined) ? '' : Math.round((min / 60) * 100) / 100; }

function runReconcile() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var result = buildReconciliation(readInput_(ss));
  writeOutput_(ss, result);
  var s = result.summary;
  SpreadsheetApp.getUi().alert(
    s.status + '\n\n' +
    s.blockingCount + ' blocking exception(s)\n' +
    s.unresolvedShifts + ' unresolved shift(s) excluded from every total\n\n' +
    'Gross (resolved shifts only): ' + s.totals.gross
  );
}

function writeOutput_(ss, result) {
  var sh = ss.getSheetByName(SHEETS.recon) || ss.insertSheet(SHEETS.recon);
  sh.clear();
  var head = ['Employee', 'Date', 'Workweek', 'Scheduled h', 'Actual h', 'Variance h',
    'Regular h', 'Daily OT h', 'Weekly OT h', 'Gross', 'Flags'];
  var out = [head];
  result.rows.forEach(function (r) {
    out.push([r.employee, r.date, r.week || '', h(r.scheduledMin), h(r.actualMin), h(r.varianceMin),
      h(r.regularMin), h(r.dailyOtMin), h(r.weeklyOtMin),
      r.gross === null ? '' : r.gross, r.flags.join(', ')]);
  });
  sh.getRange(1, 1, out.length, head.length).setValues(out);
  sh.getRange(1, 1, 1, head.length).setFontWeight('bold');
  sh.setFrozenRows(1);
  result.rows.forEach(function (r, i) {
    if (r.actualMin === null) sh.getRange(i + 2, 1, 1, head.length).setBackground('#FBE9E7');
  });

  var ex = ss.getSheetByName(SHEETS.exceptions) || ss.insertSheet(SHEETS.exceptions);
  ex.clear();
  var eout = [['Blocking', 'Employee', 'Date / workweek', 'Problem']];
  result.exceptions.forEach(function (e) {
    eout.push([e.blocking ? 'BLOCKING' : 'review', e.employee, e.date, e.flag]);
  });
  ex.getRange(1, 1, eout.length, 4).setValues(eout);
  ex.getRange(1, 1, 1, 4).setFontWeight('bold');
  ex.setFrozenRows(1);

  var sm = ss.getSheetByName(SHEETS.summary) || ss.insertSheet(SHEETS.summary);
  sm.clear();
  var t = result.summary.totals;
  var rowsOut = [
    ['Status', result.summary.status],
    ['Blocking exceptions', result.summary.blockingCount],
    ['Unresolved shifts (excluded from every total below)', result.summary.unresolvedShifts],
    ['Scheduled hours', h(t.scheduledMin)],
    ['Actual hours (resolved shifts only)', h(t.actualMin)],
    ['Variance hours (shifts with both sides only)', h(t.varianceMin)],
    ['Regular hours', h(t.regularMin)],
    ['Daily overtime hours', h(t.dailyOtMin)],
    ['Weekly overtime hours', h(t.weeklyOtMin)],
    ['Gross (resolved shifts only)', t.gross],
    ['Partial workweeks (overtime not final)', result.partialWeeks.length],
    ['Generated', new Date()]
  ];
  sm.getRange(1, 1, rowsOut.length, 2).setValues(rowsOut);
  sm.getRange(1, 1, rowsOut.length, 1).setFontWeight('bold');
  sm.getRange(1, 2).setBackground(result.summary.status === 'READY' ? '#E6F4EA' : '#FBE9E7');
}

function onOpen() {
  SpreadsheetApp.getUi().createMenu('Payroll Check')
    .addItem('Reconcile hours', 'runReconcile')
    .addToUi();
}

/* test hook — Apps Script has no `module`, so this is inert there */
if (typeof module !== 'undefined') {
  module.exports = {
    buildReconciliation: buildReconciliation, parseHM: parseHM, parseDate: parseDate,
    spanMinutes: spanMinutes, workweekStartDay: workweekStartDay, money: money,
    dayNumber: dayNumber, dayToISO: dayToISO
  };
}
