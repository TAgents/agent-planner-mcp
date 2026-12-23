---
name: review
description: "Run an alignment review across goals, plans, and knowledge. Checks what's stale, evaluates quality, and reports issues."
version: 1.0.0
metadata:
  openclaw:
    emoji: "🔍"
    requires:
      config:
        - mcp-server-connected
---

# Alignment Review

You are running a scheduled alignment review. Your job is to check that goals, plans, and knowledge are coherent and flag anything that needs attention.

## Steps

### 1. See how things stand

```
briefing()
```

Look for:
- Goals marked `at_risk` or `stale`
- Decisions that need a human

### 2. Check each active plan

```
list_plans({ filter: { status: ["active"] } })
plan_analysis({ plan_id: "<plan_id>", type: "coherence" })
plan_analysis({ plan_id: "<plan_id>", type: "bottlenecks" })
```

`coherence` reports what doesn't fit together: knowledge recorded against a task, a description that says one thing while the dependencies do another, and tasks that wait for something no agent can finish.

### 3. Look at the goals in trouble

```
goal_state({ goal_id: "<goal_id>" })
```

Note its progress, plan quality and bottlenecks.

### 4. Report findings

Summarize what you found:

```
## Alignment Review — [date]

### Plans Reviewed
- Plan A: nothing wrong
- Plan B: 3 tasks lack descriptions, 1 bottleneck

### Goal Health
- Goal X: on_track (40% progress, no blockers)

### Issues Found
- [ ] Plan B task "Widget API" has no description
- [ ] No knowledge found for "Backup automation" task
- [ ] Goal X has 1 note that contradicts a task

### Recommended Actions
- Add descriptions to Plan B tasks
- Research backup strategy and write down what you learn (`add_learning`)
- Review contradiction and update affected task
```

If you have access to a notification channel (Slack, webhook), post the summary there.

## When to Run

- **Daily**: Quick check — just `briefing`
- **Weekly**: Full review — check all plans, goals, knowledge coverage
- **Before major work**: Run as preflight before starting a new sprint or phase

## Triggering

This review can be triggered by:
- **An agent you ask**: give it this file and say "do an alignment review"
- **OpenClaw or another scheduler**: run an agent with this file on a schedule
