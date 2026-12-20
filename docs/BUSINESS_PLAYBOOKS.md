# Business playbooks and lessons

Open **Goals**, expand **Business playbooks and lessons** in the goal builder
and choose a workflow. You need a deployed agent that understands structured
JSON tasks. Use a read-only tool policy. The draft-only instruction is a
request to the agent, not an enforcement mechanism.

| Workflow | Provide | Review |
| --- | --- | --- |
| Sales | Requirements and approved product facts | Qualification questions and draft response |
| Finance | Redacted invoices, receipts and purchase orders | Variance calculations and exceptions |
| People | Role, policies and dates | First-week checklist |
| Recruiting | Job requirements and time available | Consistent interview questions and evidence rubric |
| Support | Redacted ticket timeline and SLA | Escalation conditions and customer update |
| Delivery | Milestones, dates and scope | Client update and internal decisions |

## Prepare and run

1. Enter a redacted brief up to 10,000 UTF-8 bytes. Switching workflows clears it.
2. Optionally load a personal lesson and check the inclusion box after reading it.
3. Choose **Load editable plan**, select the agent and inspect each JSON input.
   Each step gets its own task, constraints and copy of the brief. An included
   lesson appears as `reviewed_lesson`. Explicit input takes precedence over
   the default step description. Edit the JSON to change what the agent sees.
4. Review and save the inactive goal. Inspect its permissions and budget
   before enabling execution. Each of three steps defaults to one attempt.
   Steps work independently from the brief. Outputs do not automatically
   flow into later inputs. Approval gates final step completion, so it cannot
   prevent a tool call during an earlier run.

Goal readers can see saved inputs. Template downloads omit the inputs,
including the brief and lesson, but retain authored instructions and titles.
Re-enter inputs after importing an exported template.

## Learn from a previous goal

Select a completed or stopped goal. The suggested checklist uses its status,
retry counts and approval flags. It cannot diagnose errors or assess output
quality. Check the underlying run, edit the suggestion, remove sensitive
information and explicitly save it. This creates a personal knowledge note
tagged `goal-lesson`. Use Notes to revise or delete it.

Use **List personal lessons** to retrieve tagged notes on demand. Selecting
a note previews up to 2,000 UTF-8 bytes. Larger notes must be shortened in
Notes first. Selection alone does not include text in a plan. Loading an
approved lesson copies its text into the draft. Editing or deleting the note
later does not change existing copies. No organization-wide sharing,
background training or automatic policy updates occur.

## Share reviewed excerpts with a team of agents

An administrator can promote selected text from their own notes into a
versioned skill. This requires the existing skill publication permission,
access to personal knowledge notes and HTTPS or localhost for versioning.
The source notes remain personal. The published copy has a separate lifetime.

1. Open **Tools → Share reviewed lessons** and choose a short identifier
   and a required skill scope. The catalog name starts with `lessons-`.
   Use non-sensitive names and scopes because catalog metadata can be visible
   to other operators.
2. Select **List my goal lessons**. Choose up to 12 notes tagged
   `goal-lesson`, each up to 2,000 UTF-8 bytes. Remove customer data,
   credentials, unsafe instructions and context that only applies to one run.
   Edits only change the excerpt. To reload a note, remove it and select it again.
3. Review the complete file, destination scope and version. Only the edited
   excerpts and a fixed heading and guidance go into the read-only
   `SKILL.md`. Check every line. An agent may follow instructions in text
   even when the file is non-executable.
4. Confirm and publish. The console rechecks notes and the catalog before
   sending the reviewed bundle, then verifies the returned scope and digest.
   These checks are separate requests. Coordinate concurrent edits because
   the server does not provide an atomic compare-and-swap here.
5. In Registry, pin the published name and version to the intended agents.
   The operator's `ZYVOR_AGENT_SKILL_SCOPES_FILE` determines which agent
   scopes may mount the skill. Check the policy before deployment. Agents
   must read the file under `/opt/zyvor/skills-scoped/<name>/SKILL.md` to use it.

Publishing again under the same name and scope replaces the complete current
bundle. Include every excerpt that should remain. Existing pins continue to
use the prior version. Deleting a personal note does not revoke a published
copy. To withdraw a lesson, review the affected deployments and their pins.

## Learn from repeated execution problems

In **Goals → Business playbooks and lessons**, choose a workflow and expand
**Recurring problems and lesson outcomes**. The console recomputes the
report as the visible page refreshes. It uses the loaded goals (100 by
default across all workflows) and makes no extra requests for run data.
It cannot reconstruct past states of a goal after an operator edits it.

Groups separate owners, agent names and attempt limits. A goal must match
the current playbook's ordered task strings and approval flags and have
consistent lesson text on every step. The report requires worker attempts
and a completed plan or a step blocked by execution failure. A pending
approval, refused approval, skipped step or cancelled goal does not count.

- A step appears when at least two distinct goals failed there or completed
  that step after retries. The denominator excludes goals blocked earlier.
  A recovered step can still be followed by a failure on another step.
- Choose **Review step lesson** to edit a rule-based checklist. The console
  uses the playbook task and counts. It does not diagnose the underlying
  failure or copy error logs, goal inputs or past agent output. Saving and
  including a lesson in a future plan remain separate, explicit actions.
- Preview a personal lesson to compare goals containing that exact text
  (ignoring surrounding whitespace) with goals created before its first
  observed use that had no lesson. Other lessons are excluded. The report
  shows the difference in completion rates, rounded to percentage points,
  only with at least three observations per group. This is a display
  threshold, not a significance test. Inputs, deployments and conditions
  can differ, and completion does not establish output quality.
