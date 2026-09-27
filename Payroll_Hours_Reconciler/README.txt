THE PAYROLL HOURS RECONCILER — reference
From "Build It With AI" — Episode 5.

Setup is in START_HERE.txt. This file is what everything means.

==============================================================================
THE SETTINGS TAB
==============================================================================

key                        example    what it does
--------------------------------------------------------------------------
workweek_start             Monday     The day your FLSA workweek begins. This
                                      is a fixed seven-day period you declare
                                      once and keep. It is NOT the calendar
                                      week and NOT your pay period. If you do
                                      not know yours, it is whatever you have
                                      been using — find out before you trust
                                      any overtime number, including this one.

daily_ot_threshold         0          Hours in one shift before daily overtime
                                      starts. 0 turns daily overtime off, which
                                      is right under federal rules. Set it to 8
                                      if you are in a state that requires daily
                                      overtime.

weekly_ot_threshold        40         Hours in one workweek before weekly
                                      overtime starts.

grace_minutes              7          How far a punch may drift from the
                                      schedule before it is worth flagging.

meal_required_after_hours  6          Shifts longer than this are expected to
                                      carry a meal break.

meal_minimum_minutes       30         How long that break has to be.

Overtime is paid at 1.5x. An hour counted as daily overtime is never counted
again as weekly overtime.

==============================================================================
THE FLAGS
==============================================================================

BLOCKING — payroll should not run until these are resolved:

  MISSING_OUT        Clocked in, never clocked out.
  MISSING_IN         Clocked out with no clock-in.
  NO_PUNCH           Scheduled, never punched at all.
  ZERO_OR_NEGATIVE   The punch pair works out to no time or less.
  LONG_SHIFT         Over 16 hours. Usually a forgotten punch, occasionally
                     real, always worth a look.
  BAD_DATE           A date that does not exist, e.g. 2026-09-31.
  BAD_SCHEDULE_TIME  A start or end that will not parse.

REVIEW — worth knowing, will not stop payroll:

  UNSCHEDULED        Worked a shift that was never on the schedule.
  EARLY_IN           Started more than grace_minutes early.
  LATE_OUT           Finished more than grace_minutes late.
  SHORT_MEAL         Long enough shift, break too short or missing. This is
                     the one that turns into a wage claim.
  PARTIAL_WEEK       This workweek is only partly inside the data you pasted,
                     so its overtime cannot be final until the rest arrives.
                     Normal at the edges of any pay period.

==============================================================================
THE THREE RULES THIS TOOL WILL NOT BEND
==============================================================================

1. A hole is not a zero. A shift with a missing punch has no hours, no dollars
   and no variance. It is left empty, flagged, and kept out of every total. The
   Summary says how many are missing right next to the numbers, so nobody reads
   a total without knowing what is not in it.

2. Overtime belongs to the workweek, worked out from the date. Not the calendar
   week, not the pay period, not the order of rows in the file. A pay period
   can straddle three workweeks; the sample data does.

3. The clock decides what gets paid. The schedule is only the expectation. The
   gap between the two is the entire point.

==============================================================================
CHECKING MY WORK
==============================================================================

independent_checker.py is a second implementation of the same rules, written
in a different language using a deliberately different method: the sheet does
arithmetic on hour totals, the checker walks the calendar day by day and
accrues overtime as the week progresses. Two implementations that agree are
evidence. One implementation agreeing with itself is not.

    python3 independent_checker.py period.json

It takes the same data as JSON. Both were compared across 30 settings
combinations and 11,700 individual fields before this shipped, and both
mistakes the video shows were found this way and no other.

If you change the tool, run the checker again. That habit is worth more than
this spreadsheet is.

==============================================================================
WHAT THIS DOES NOT DO
==============================================================================

It does not file anything, pay anyone, or talk to your payroll provider. It
does not know your state's rules. It does not handle salaried exempt staff,
tipped minimum wage, shift differentials, double time, piece rate, or union
overtime schedules, and it will not tell you whether a break was legally
compliant — only whether one was recorded.

It is the check you run before you press submit, and it is the thing that says
out loud that two shifts are unaccounted for. Everything after that is a
conversation with a person.
