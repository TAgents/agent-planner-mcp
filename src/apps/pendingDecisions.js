/**
 * pending_decisions — the "Decisions waiting for you" MCP Apps card.
 *
 * Lists the decisions agents queued for a person (queue_decision), most
 * urgent first, so the person can decide in the conversation: pick an option
 * (approve), put it off (defer) or reject it. The card resolves through the
 * existing resolve_decision tool, so nothing new is needed on the API.
 */
const { asOf, safeArray, errorResponse, apiErrorMessage, webOrigin } = require('../tools/bdi/_shared');
const { versionedUri } = require('./needsAttention');

const PENDING_DECISIONS_FILE = 'pending-decisions.html';
const PENDING_DECISIONS_URI = versionedUri('ui://agentplanner/pending-decisions', PENDING_DECISIONS_FILE);

// Stored urgency values, most urgent first. queue_decision maps the agent's
// high/normal/low to blocking/can_continue/informational.
const URGENCY_ORDER = { blocking: 0, can_continue: 1, informational: 2 };

/**
 * One option as the card shows it. queue_decision stores "Label — description"
 * in a single text field; split it back so the label can stand out.
 */
function splitOption(opt) {
  const text = String(opt?.option ?? opt?.label ?? opt ?? '').trim();
  const at = text.indexOf(' — ');
  return {
    label: at > 0 ? text.slice(0, at) : text,
    description: at > 0 ? text.slice(at + 3) : (opt?.description || null),
    recommended: opt?.recommendation === true,
  };
}

/**
 * The card's data, pure so it can be tested without the API.
 *
 * @param {Array} pending  GET /dashboard/pending `decisions`
 * @param {Map<string, object>} details  decision id → GET /plans/:id/decisions/:id (for metadata)
 * @param {string|null} origin  web app origin for plan links
 */
function buildDecisions(pending, details = new Map(), origin = null) {
  const decisions = safeArray(pending)
    .map((d) => {
      const full = details.get(d.id) || {};
      const meta = full.metadata || {};
      return {
        id: d.id,
        plan_id: d.plan_id,
        plan_title: d.plan_title || full.planTitle || null,
        title: d.title,
        context: d.description ?? full.context ?? '',
        urgency: d.urgency || full.urgency || 'can_continue',
        options: safeArray(d.options).map(splitOption).filter((o) => o.label),
        recommendation: meta.recommendation || null,
        requested_by: full.requestedByAgentName || full.requested_by_agent_name || null,
        created_at: d.created_at || full.createdAt || null,
        plan_url: origin && d.plan_id ? `${origin}/app/plans/${d.plan_id}` : null,
      };
    })
    .sort((a, b) =>
      (URGENCY_ORDER[a.urgency] ?? 1) - (URGENCY_ORDER[b.urgency] ?? 1)
      // Within the same urgency, the one waiting longest comes first.
      || String(a.created_at || '').localeCompare(String(b.created_at || '')));

  return {
    as_of: asOf(),
    counts: {
      total: decisions.length,
      blocking: decisions.filter((d) => d.urgency === 'blocking').length,
    },
    decisions,
  };
}

function summarize(data) {
  if (data.counts.total === 0) return 'No decisions are waiting for you.';
  const lines = [`${data.counts.total} decision(s) waiting for you${data.counts.blocking ? `, ${data.counts.blocking} with an agent stopped until you decide` : ''}:`];
  for (const d of data.decisions) {
    const rec = d.options.find((o) => o.recommended);
    lines.push(`- "${d.title}" (${d.plan_title || 'plan'})${d.options.length ? `: options ${d.options.map((o) => `"${o.label}"`).join(', ')}` : ''}${rec ? `; recommended "${rec.label}"` : ''}`);
  }
  lines.push('Resolve one with resolve_decision (approve with selected_option, defer, or reject).');
  return lines.join('\n');
}

const definition = {
  name: 'pending_decisions',
  description:
    'Show the decisions agents have queued for the person (via queue_decision), most urgent first, with ' +
    'their background, options and the agent\'s recommendation. Use when the user asks what they need to ' +
    'decide, or before resolving decisions. In clients that support MCP Apps this shows an interactive card ' +
    'where the user picks an option, puts a decision off or rejects it; elsewhere it returns the same list as text.',
  inputSchema: {
    type: 'object',
    properties: {
      plan_id: { type: 'string', description: 'Only decisions on this plan.' },
    },
  },
  _meta: {
    ui: { resourceUri: PENDING_DECISIONS_URI },
    'ui/resourceUri': PENDING_DECISIONS_URI,
  },
};

async function handler(args, apiClient) {
  try {
    const res = await apiClient.axiosInstance.get('/dashboard/pending', { params: { limit: 20 } });
    const body = res?.data?.data || res?.data || {};
    let pending = safeArray(body.decisions);
    if (args?.plan_id) pending = pending.filter((d) => d.plan_id === args.plan_id);

    // The list has no metadata (the agent's recommendation text, who asked),
    // so read each decision. Best effort: a failed read just shows less.
    const details = new Map();
    await Promise.all(pending.map(async (d) => {
      try {
        const r = await apiClient.axiosInstance.get(`/plans/${d.plan_id}/decisions/${d.id}`);
        details.set(d.id, r?.data?.data || r?.data || {});
      } catch (_) { /* show the decision without its extra detail */ }
    }));

    const data = buildDecisions(pending, details, webOrigin());
    return {
      content: [{ type: 'text', text: summarize(data) }],
      structuredContent: data,
    };
  } catch (err) {
    return errorResponse('upstream_unavailable', `pending_decisions failed: ${apiErrorMessage(err)}`);
  }
}

module.exports = {
  PENDING_DECISIONS_URI,
  PENDING_DECISIONS_FILE,
  splitOption,
  buildDecisions,
  summarize,
  definition,
  handler,
};
