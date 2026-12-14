# SCOPE-22: a running run's page no longer "refreshes" every 3 seconds

Owner report (2026-12-14), with a screenshot of a running project run: "when run happens it refreshes".

## Cause

While a run is queued or running, its page checks for news every 3 s and redraws itself (PR #8's quiet refresh).
Three things made that visible:

1. **The entrance animation played again.** A quiet render skips adding `.enter`, but `#app` still had `.enter`
   from the first render, so every new child matched `.enter > *` and rose and faded in again every 3 s.
   The PR #8 test only counted `.enter` being added, so it missed this.
2. **Everything was redrawn even when nothing had changed.** Most checks change nothing (a step can take a
   while), yet the whole page was rebuilt each time.
3. **The left menu was rebuilt** on every check, including the organisation drop-down.

## Fix

- A quiet render removes `.enter` from `#app` first and marks it `.settled`, so nothing rises again and
  meters and bars keep their width instead of growing again from zero.
- The run page remembers what it shows. An automatic check that returns the same run redraws nothing; it only
  schedules the next check. This applies only to the automatic checks: after an action (Accept, Reject, Cancel run)
  the page always redraws, because what changed may be stored outside the run itself (a visual decision is stored
  with the baseline). The existing a11y E2E test caught this during development.
- During a quiet refresh the menu is left alone.

## Test

`test/run-live-ui.test.ts`, in a real browser, on a project run that stays queued:
- **Nothing changes for 7 s:** at least two checks happen, with no DOM changes in the page or the menu, no
  animation (other than the spinner) and the same panel elements.
- **The run moves on (status, a new finding):** the finding and the new count appear within one check. No
  entrance animation plays and the menu is not rebuilt.

**Mutation check:** the test fails on today's code, and fails again with each of the three fix parts undone.

## Not changing

How often the page checks (3 s), the run API, and the other pages' quiet refresh.
