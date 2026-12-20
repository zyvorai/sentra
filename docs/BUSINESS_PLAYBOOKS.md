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
