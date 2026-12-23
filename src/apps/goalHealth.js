/**
 * goal_health — the "Your goals" MCP Apps card.
 *
 * Without a goal_id: an overview of the person's active goals, the ones that
 * need a look first (at risk, then stale), each with its health and progress.
 * With a goal_id: one goal in detail (success criteria, plans, what is
 * holding it up). The card asks for the detail when a goal is clicked, and
 * each bottleneck can be handed to Claude as a chat message.
 */
const { asOf, safeArray, errorResponse, apiErrorMessage, webOrigin } = require('../tools/bdi/_shared');
const { versionedUri } = require('./needsAttention');

const GOAL_HEALTH_FILE = 'goal-health.html';
const GOAL_HEALTH_URI = versionedUri('ui://agentplanner/goal-health', GOAL_HEALTH_FILE);

// Needs a look first. Health comes from the API (goals dashboard rollup).
const HEALTH_ORDER = { at_risk: 0, stale: 1, new: 2, on_track: 3 };

const goalUrl = (origin, id) => (origin && id ? `${origin}/app/goals/${id}` : null);

/** One overview row from a GET /goals/dashboard goal. Pure. */
function overviewRow(g, origin) {
  const p = g.linked_plan_progress || {};
  return {
    id: g.id,
    title: g.title,
    health: g.health || 'on_track',
    percent: typeof p.percent_completed === 'number' ? p.percent_completed : 0,
    done: p.completed_nodes || 0,
    total: p.total_nodes || 0,
    blocked: p.blocked_nodes || 0,
    plans: p.linked_plan_count || 0,
    bottlenecks: safeArray(g.bottleneck_summary).length,
    pending_decisions: g.pending_decision_count || 0,
    last_activity: g.last_activity || null,
    url: goalUrl(origin, g.id),
  };
}

function buildOverview(goals, origin = null) {
  const rows = safeArray(goals)
    .filter((g) => !g.status || g.status === 'active')
    .map((g) => overviewRow(g, origin))
    .sort((a, b) => (HEALTH_ORDER[a.health] ?? 3) - (HEALTH_ORDER[b.health] ?? 3) || a.title.localeCompare(b.title));
  return {
    as_of: asOf(),
    mode: 'overview',
    counts: {
      total: rows.length,
      need_a_look: rows.filter((r) => r.health === 'at_risk' || r.health === 'stale').length,
    },
    goals: rows,
  };
}

/** A success criterion as text, whether stored as a plain string or an object. */
function criterionText(c) {
  if (typeof c === 'string') return c;
  if (!c || typeof c !== 'object') return '';
  const base = c.statement || c.metric || '';
  const target = c.target !== undefined ? ` (target ${c.target}${c.unit ? ` ${c.unit}` : ''})` : '';
  return `${base}${target}`;
}

/** One goal in detail, from the goal_state tool's result. Pure. */
function buildDetail(state, origin = null) {
  const goal = state.goal || {};
  const stats = state.progress?.stats || state.achiever_path?.stats || {};
  return {
    as_of: asOf(),
    mode: 'detail',
    goal: {
      id: goal.id,
      title: goal.title,
      description: goal.description || '',
      health: state.health || state.rollup?.health || 'on_track',
      percent: stats.completion_percentage ?? state.progress?.progress ?? 0,
      done: stats.completed || 0,
      total: stats.total || 0,
      blocked: stats.blocked || 0,
      in_progress: stats.in_progress || 0,
      criteria: safeArray(goal.success_criteria).map(criterionText).filter(Boolean),
      criteria_measurable: state.progress?.attainment?.measurable_count || 0,
      criteria_met: state.progress?.attainment?.met_count || 0,
      plans: safeArray(state.linked_plans).map((p) => ({
        id: p.id,
        title: p.title,
        status: p.status,
        url: origin && p.id ? `${origin}/app/plans/${p.id}` : null,
      })),
      bottlenecks: safeArray(state.bottlenecks).map((b) => ({ id: b.node_id, title: b.title, status: b.status })),
      pending_decisions: state.rollup?.pending_decision_count || 0,
      url: goalUrl(origin, goal.id),
    },
  };
}

function summarize(data) {
  if (data.mode === 'detail') {
    const g = data.goal;
    const lines = [`"${g.title}": ${g.health.replace('_', ' ')}, ${g.percent}% (${g.done} of ${g.total} tasks), ${g.plans.length} plan(s).`];
    if (g.criteria.length) lines.push(`Success criteria: ${g.criteria.map((c) => `"${c}"`).join('; ')}.`);
    if (g.bottlenecks.length) lines.push(`Holding it up: ${g.bottlenecks.map((b) => `"${b.title}" (${b.status.replace('_', ' ')})`).join(', ')}.`);
    return lines.join('\n');
  }
  if (data.counts.total === 0) return 'You have no active goals.';
  return [
    `${data.counts.total} active goal(s), ${data.counts.need_a_look} needing a look:`,
    ...data.goals.map((g) => `- "${g.title}": ${g.health.replace('_', ' ')}, ${g.percent}% (${g.done} of ${g.total} tasks), ${g.plans} plan(s)`),
  ].join('\n');
}

const definition = {
  name: 'goal_health',
  description:
    'Show how the person\'s goals are doing: health (on track, at risk, stale), progress and plans, the ones ' +
    'needing a look first. With goal_id, one goal in detail: success criteria, plans and what is holding it up. ' +
    'Use when the user asks how their goals or a goal are going. In clients that support MCP Apps this shows an ' +
    'interactive card; elsewhere it returns the same as text.',
  inputSchema: {
    type: 'object',
    properties: {
      goal_id: { type: 'string', description: 'Show this goal in detail instead of the overview.' },
    },
  },
  _meta: {
    ui: { resourceUri: GOAL_HEALTH_URI },
    'ui/resourceUri': GOAL_HEALTH_URI,
  },
};

async function handler(args, apiClient) {
  try {
    let data;
    if (args?.goal_id) {
      // Reuse goal_state: it already gathers the goal, plans, progress and bottlenecks.
      const { handlers } = require('../tools/bdi/beliefs');
      const res = await handlers.goal_state({ goal_id: args.goal_id }, apiClient);
      if (res?.isError) return res;
      data = buildDetail(JSON.parse(res.content[0].text), webOrigin());
    } else {
      const res = await apiClient.goals.getDashboard();
      data = buildOverview(res?.goals || res?.data?.goals || [], webOrigin());
    }
    return {
      content: [{ type: 'text', text: summarize(data) }],
      structuredContent: data,
    };
  } catch (err) {
    return errorResponse('upstream_unavailable', `goal_health failed: ${apiErrorMessage(err)}`);
  }
}

module.exports = {
  GOAL_HEALTH_URI,
  GOAL_HEALTH_FILE,
  buildOverview,
  buildDetail,
  criterionText,
  summarize,
  definition,
  handler,
};
