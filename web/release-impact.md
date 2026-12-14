# Checking an agent release before promotion

Open Registry → Versions and select the release review for a candidate.
The review reads deployed records and does not move the live pointer.

## Inspect configuration in both directions

Use the category filter and search to find a skill, host, method or setting.
Show rollback reverses the configuration columns and the direction of
additions and removals. Performance and evaluation evidence always compares
the current live version with the selected candidate. The download also
keeps this original direction regardless of the display filters.

The deployment digest covers the bundle and serialized manifest. A digest
change alone cannot establish that executable code changed. Skill pins are
paired by name. Request rules are compared as sets, ignoring the order of
methods and path prefixes. A modified rule appears as a removal and addition.
Some nested conditions are hidden. Changes to other top-level runtime
settings are counted without displaying their values. Review the deployment
source for full details.

## Estimate capacity

The inventory includes visible non-terminal sessions for this agent across
all versions, including hibernated sessions and versions missing from history.
The session performance window does not narrow the inventory.

Enter a number of new starts and the additional starts to try after a
rollback. The planner first compares the same demand under the live and
candidate concurrency caps. It then models a return to the live cap while
retaining all existing and newly accepted candidate sessions.

For example, with one existing session, a live cap of two and a candidate
cap of five, four new starts fit after promotion. If all remain active,
rolling back leaves five active sessions against a cap of two. No further
starts fit until enough sessions end. The model never terminates sessions.

CPU, memory and GPU estimates describe only the additional starts in each
step and that version's replenished pool. They exclude existing allocations,
transition overlap and platform overhead. A missing CPU or memory override
means template sizing. Per-user limits and actual device availability still
apply. The planner cannot establish that a host has sufficient capacity.

## Verify skills

Verify skill pins checks both versions against the current catalog with at
most four concurrent reads and one lookup per distinct skill. Historical
versions can still be valid. Version absent means a successful lookup omitted
the pin. Unverified means no reliable catalog response was available.
A missing scope needs review. The runtime decides whether a configured
scope actually permits mounting the skill.

The release download excludes version IDs, configuration values, simulation
inputs and separate skill lookup results. Refresh the snapshot after any
change to the live version. Rerun skill verification after catalog updates.

## Local checks

From web, run npm test, npm run typecheck and npm run build. Set
PUPPETEER_EXECUTABLE_PATH to Chromium and run node release-review-smoke.mjs.
The browser checks use synthetic API responses on desktop and phone.
