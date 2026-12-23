/**
 * needs_attention — the first MCP Apps card.
 *
 * Answers "what needs me right now?" with the same rule as the web app's
 * Plans page: a draft plan waits for someone to activate it (activation is
 * the approval step), and an active plan with blocked tasks is stuck.
 *
 * In hosts that support MCP Apps (Claude Desktop, claude.ai, ChatGPT, VS
 * Code…) the result renders as an interactive card (ui://agentplanner/
 * needs-attention). Hosts without MCP Apps get the same answer as text.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { asOf, safeArray, errorResponse, apiErrorMessage, webOrigin } = require('../tools/bdi/_shared');

const NEEDS_ATTENTION_FILE = 'needs-attention.html';

/**
 * Hosts keep a card page by its ui:// address, so an edited card under the
 * same address can keep showing the old copy (seen in the Claude desktop
 * Code tab). The address therefore carries a short hash of the page: a new
 * card gets a new address. Computed when the server starts.
 */
function versionedUri(base, file) {
  const html = fs.readFileSync(path.join(__dirname, file), 'utf8');
  const hash = crypto.createHash('sha256').update(html).digest('hex').slice(0, 10);
  return `${base}?v=${hash}`;
}

const NEEDS_ATTENTION_URI = versionedUri('ui://agentplanner/needs-attention', NEEDS_ATTENTION_FILE);

/** Same rule as the web app's Plans page (PlansList.helpers.needsAttention). */
function needsAttention(plan) {
  if (plan.status === 'draft') return true;
  return plan.status === 'active' && (plan.stats?.blocked ?? 0) > 0;
}

/**
 * The card's data: stuck plans first (most blocked tasks first), then drafts
 * (newest first). Pure, so it can be tested without the API.
 *
 * @param {Array} plans   GET /plans rows
 * @param {string|null} origin  web app origin for links, or null when unknown
 * @param {number} limit
 */
function buildAttention(plans, origin, limit = 10) {
  const items = safeArray(plans)
    .filter(needsAttention)
    .map((p) => {
      const stats = p.stats || {};
      return {
        plan_id: p.id,
        title: p.title,
        status: p.status,
        reason: p.status === 'draft' ? 'draft' : 'blocked',
        blocked: stats.blocked || 0,
        done: stats.completed ?? stats.done ?? 0,
        total: stats.total || 0,
        role: p.role || null,
        updated_at: p.updated_at || null,
        url: origin ? `${origin}/app/plans/${p.id}` : null,
      };
    })
    .sort((a, b) => {
      if (a.reason !== b.reason) return a.reason === 'blocked' ? -1 : 1;
      if (a.reason === 'blocked' && b.blocked !== a.blocked) return b.blocked - a.blocked;
      return String(b.updated_at || '').localeCompare(String(a.updated_at || ''));
    });

  return {
    as_of: asOf(),
    counts: {
      blocked: items.filter((i) => i.reason === 'blocked').length,
      drafts: items.filter((i) => i.reason === 'draft').length,
      total: items.length,
    },
    items: items.slice(0, limit),
    more: Math.max(0, items.length - limit),
    plans_url: origin ? `${origin}/app/plans` : null,
  };
}

/** One readable paragraph for hosts that show text, and for the model. */
function summarize(data) {
  if (data.counts.total === 0) return 'Nothing needs you right now: no draft plans and no blocked plans.';
  const lines = [`${data.counts.total} plan(s) need you: ${data.counts.blocked} stuck, ${data.counts.drafts} waiting for approval.`];
  for (const i of data.items) {
    lines.push(
      i.reason === 'blocked'
        ? `- Stuck: "${i.title}" has ${i.blocked} blocked task(s)${i.url ? ` (${i.url})` : ''}`
        : `- Draft waiting for approval: "${i.title}"${i.url ? ` (${i.url})` : ''}`,
    );
  }
  if (data.more > 0) lines.push(`- …and ${data.more} more.`);
  return lines.join('\n');
}

const definition = {
  name: 'needs_attention',
  description:
    'Show what needs a person right now: draft plans waiting for someone to activate them, and active ' +
    'plans with blocked tasks. Use when the user asks what needs them, what is stuck, or what to look at ' +
    'today. In clients that support MCP Apps this shows an interactive card where the user can open a ' +
    'plan or activate a draft; elsewhere it returns the same list as text.',
  inputSchema: {
    type: 'object',
    properties: {
      limit: { type: 'integer', default: 10, description: 'How many plans to show (max 25).' },
    },
  },
  // Links the tool to its card. The nested form is the spec's; the flat key
  // is the legacy one the official helper also writes, for older hosts.
  _meta: {
    ui: { resourceUri: NEEDS_ATTENTION_URI },
    'ui/resourceUri': NEEDS_ATTENTION_URI,
  },
};

async function handler(args, apiClient) {
  const limit = Math.min(Math.max(Number(args?.limit) || 10, 1), 25);
  try {
    const raw = await apiClient.plans.getPlans();
    const plans = Array.isArray(raw) ? raw : safeArray(raw?.plans || raw);
    const data = buildAttention(plans, webOrigin(), limit);
    return {
      content: [{ type: 'text', text: summarize(data) }],
      // The card reads this; text-only hosts ignore it.
      structuredContent: data,
    };
  } catch (err) {
    return errorResponse('upstream_unavailable', `needs_attention failed: ${apiErrorMessage ? apiErrorMessage(err) : err.message}`);
  }
}

module.exports = {
  NEEDS_ATTENTION_URI,
  NEEDS_ATTENTION_FILE,
  versionedUri,
  needsAttention,
  buildAttention,
  summarize,
  definition,
  handler,
};
