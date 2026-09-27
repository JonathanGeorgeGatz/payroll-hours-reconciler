#!/usr/bin/env python3
"""INDEPENDENT REFERENCE — Payroll Hours Reconciler.

Deliberately a different algorithm from the Apps Script, not a translation:
  * the browser/Sheets version does arithmetic on hour totals;
  * this one puts every punch on an absolute minute timeline, walks the
    calendar day by day, and accrues overtime as the workweek progresses.

Written from PROMPT_1 only. Usage: reference.py <period.json> [overrides.json]
"""
import json, sys, datetime as dt
from collections import defaultdict
from decimal import Decimal, ROUND_HALF_UP


def money(x):
    """Payroll rounds half away from zero. Python's built-in round() is
    banker's rounding and disagreed with the sheet by a cent on every row."""
    return float(Decimal(repr(x)).quantize(Decimal('0.01'), rounding=ROUND_HALF_UP))

WEEKDAY = {"Monday": 0, "Tuesday": 1, "Wednesday": 2, "Thursday": 3,
           "Friday": 4, "Saturday": 5, "Sunday": 6}


def parse_hm(s):
    if s is None:
        return None
    s = str(s).strip()
    if not s:
        return None
    parts = s.split(":")
    if len(parts) != 2 or not all(p.isdigit() for p in parts):
        return None
    h, m = int(parts[0]), int(parts[1])
    if h > 23 or m > 59 or len(parts[1]) != 2:
        return None
    return h * 60 + m


def parse_date(s):
    try:
        return dt.date.fromisoformat(str(s).strip())
    except ValueError:
        return None


def workweek_start(d, start_day_name):
    """The fixed 7-day FLSA workweek containing d. Independent of the pay period."""
    target = WEEKDAY[start_day_name]
    back = (d.weekday() - target) % 7
    return d - dt.timedelta(days=back)


def reconcile(data):
    st = data["settings"]
    start_day = str(st.get("workweek_start", "Sunday")).strip()
    daily_t = float(st.get("daily_ot_threshold", 0)) * 60
    weekly_t = float(st.get("weekly_ot_threshold", 40)) * 60
    grace = float(st.get("grace_minutes", 0))
    meal_after = float(st.get("meal_required_after_hours", 999)) * 60
    meal_min = float(st.get("meal_minimum_minutes", 0))
    rates = data["rates"]

    sched = {(r["employee"], r["date"]): r for r in data["schedule"]}
    clock = {(r["employee"], r["date"]): r for r in data["clock"]}
    keys = sorted(set(sched) | set(clock), key=lambda k: (k[0], k[1]))

    rows = []
    for emp, date_str in keys:
        s, c = sched.get((emp, date_str)), clock.get((emp, date_str))
        d = parse_date(date_str)
        flags = []

        # --- scheduled span, on an absolute timeline ---
        sched_min = None
        s_in = s_out = None
        if s:
            a, b = parse_hm(s.get("start")), parse_hm(s.get("end"))
            if a is None or b is None:
                flags.append("BAD_SCHEDULE_TIME")
            else:
                s_in = a
                s_out = b + (1440 if b <= a else 0)     # overnight wraps forward
                sched_min = (s_out - s_in) - float(s.get("unpaidBreak") or 0)

        # --- actual span ---
        actual_min = None                                # None = unresolved, NOT zero
        if c is None:
            flags.append("NO_PUNCH")
        else:
            a, b = parse_hm(c.get("in")), parse_hm(c.get("out"))
            if a is None:
                flags.append("MISSING_IN")
            elif b is None:
                flags.append("MISSING_OUT")
            else:
                c_in = a
                c_out = b + (1440 if b <= a else 0)
                actual_min = (c_out - c_in) - float(c.get("break") or 0)
                if actual_min > 16 * 60:
                    flags.append("LONG_SHIFT")
                if actual_min <= 0:
                    flags.append("ZERO_OR_NEGATIVE")
                if s and s_in is not None:
                    if (s_in - c_in) > grace:
                        flags.append("EARLY_IN")
                    if (c_out - s_out) > grace:
                        flags.append("LATE_OUT")
                if actual_min > meal_after and float(c.get("break") or 0) < meal_min:
                    flags.append("SHORT_MEAL")
        if s is None and c is not None:
            flags.append("UNSCHEDULED")

        rows.append({
            "employee": emp, "date": date_str, "d": d,
            "scheduledMin": sched_min,
            "actualMin": actual_min,
            "flags": sorted(flags),
            "rate": rates.get(emp),
        })

    # --- overtime: walk each employee's real workweeks in order ---
    by_week = defaultdict(list)
    for r in rows:
        r["week"] = workweek_start(r["d"], start_day).isoformat()
        by_week[(r["employee"], r["week"])].append(r)

    week_totals = {}
    for (emp, wk), group in by_week.items():
        group.sort(key=lambda r: r["d"])
        straight_so_far = 0.0
        tot = dot = wot = 0.0
        for r in group:
            worked = r["actualMin"]
            if worked is None:                 # unresolved shifts never enter the pay math
                r["dailyOtMin"] = r["weeklyOtMin"] = r["regularMin"] = None
                continue
            day_dot = worked - daily_t if (daily_t > 0 and worked > daily_t) else 0.0
            straight = worked - day_dot
            # accrue: straight-time minutes past the weekly threshold become weekly OT
            room = max(0.0, weekly_t - straight_so_far)
            day_wot = max(0.0, straight - room)
            straight_so_far += straight
            r["dailyOtMin"] = day_dot
            r["weeklyOtMin"] = day_wot
            r["regularMin"] = worked - day_dot - day_wot
            tot += worked
            dot += day_dot
            wot += day_wot
        week_totals[f"{emp}|{wk}"] = {
            "totalMin": round(tot, 6), "dailyOtMin": round(dot, 6),
            "weeklyOtMin": round(wot, 6), "regularMin": round(tot - dot - wot, 6),
        }

    # --- money ---
    for r in rows:
        if r["actualMin"] is None or r["rate"] is None:
            r["gross"] = None
            r["varianceMin"] = None
        else:
            rate = float(r["rate"])
            r["gross"] = money(
                (r["regularMin"] / 60) * rate
                + (r["dailyOtMin"] / 60) * rate * 1.5
                + (r["weeklyOtMin"] / 60) * rate * 1.5)
            r["varianceMin"] = (r["actualMin"] - r["scheduledMin"]) if r["scheduledMin"] is not None else None

    BLOCKING = {"MISSING_OUT", "MISSING_IN", "NO_PUNCH", "ZERO_OR_NEGATIVE",
                "BAD_SCHEDULE_TIME", "LONG_SHIFT"}
    exceptions = []
    for r in rows:
        for f in r["flags"]:
            exceptions.append({"employee": r["employee"], "date": r["date"],
                               "flag": f, "blocking": f in BLOCKING})

    totals = {
        "actualMin": round(sum(r["actualMin"] for r in rows if r["actualMin"] is not None), 6),
        "scheduledMin": round(sum(r["scheduledMin"] for r in rows if r["scheduledMin"] is not None), 6),
        "regularMin": round(sum(r["regularMin"] for r in rows if r.get("regularMin") is not None), 6),
        "dailyOtMin": round(sum(r["dailyOtMin"] for r in rows if r.get("dailyOtMin") is not None), 6),
        "weeklyOtMin": round(sum(r["weeklyOtMin"] for r in rows if r.get("weeklyOtMin") is not None), 6),
        "gross": money(sum(r["gross"] for r in rows if r["gross"] is not None)),
    }
    totals["varianceMin"] = round(sum(
        r["varianceMin"] for r in rows if r.get("varianceMin") is not None), 6)
    # a workweek is partial when part of it falls outside the data we were given
    days = [r["d"] for r in rows if r["d"] is not None]
    min_d, max_d = min(days), max(days)
    partial = sorted(k for k in week_totals
                     if (dt.date.fromisoformat(k.split("|")[1]) < min_d
                         or dt.date.fromisoformat(k.split("|")[1]) + dt.timedelta(days=6) > max_d))
    for k in partial:
        emp, wk = k.split("|")
        exceptions.append({"employee": emp, "date": wk, "flag": "PARTIAL_WEEK", "blocking": False})

    blocking = sum(1 for e in exceptions if e["blocking"])
    unresolved = sum(1 for r in rows if r["actualMin"] is None)

    per_day = {f"{r['employee']}|{r['date']}": {
        "scheduledMin": r["scheduledMin"], "actualMin": r["actualMin"],
        "varianceMin": r["varianceMin"], "flags": r["flags"], "gross": r["gross"],
    } for r in rows}
    per_emp = defaultdict(float)
    for r in rows:
        if r["gross"] is not None:
            per_emp[r["employee"]] += r["gross"]

    return {
        "perDay": per_day,
        "perWeek": week_totals,
        "perEmployeeGross": {k: money(v) for k, v in sorted(per_emp.items())},
        "totals": totals,
        "partialWeeks": partial,
        "unresolvedShifts": unresolved,
        "blockingCount": blocking,
        "status": "READY" if blocking == 0 else "BLOCKED",
    }


if __name__ == "__main__":
    data = json.load(open(sys.argv[1]))
    if len(sys.argv) > 2:
        data["settings"].update(json.load(open(sys.argv[2])))
    print(json.dumps(reconcile(data), indent=1, default=str))
