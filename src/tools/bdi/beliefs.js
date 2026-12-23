/**
 * BDI beliefs — state queries.
 *
 * 6 tools: briefing, task_context, goal_state, recall_knowledge, search,
 * plan_analysis. Each answers one whole agentic question and returns `as_of`.
 */

const { asOf, formatResponse, errorResponse, safeArray, isV1Unavailable, planUrl } = require('./_shared');

// Older backends (Graphiti) mark a replaced fact with `expired_at`, or an
// `invalid_at` in the past. Current backends send neither, so all are current.
// recall_knowledge used to return these inline with current facts, undistinguished,
// so an agent could act on stale knowledge. Tag each fact `status` and sort
// current-first so the valid facts read first.
function annotateFacts(facts, nowMs = Date.now()) {
  const list = safeArray(facts).map((f) => {
    const invalidMs = f.invalid_at ? new Date(f.invalid_at).getTime() : null;
    const superseded = Boolean(f.expired_at) || (invalidMs != null && invalidMs <= nowMs);
    return { ...f, status: superseded ? 'superseded' : 'current' };
  });
  list.sort((a, b) => (a.status === b.status ? 0 : a.status === 'current' ? -1 : 1));
  return list;
}

// ─────────────────────────────────────────────────────────────────────────
// briefing — bundled mission control state. Replaces 4 round trips.
// ─────────────────────────────────────────────────────────────────────────

const briefingDefinition = {
  name: 'briefing',
  description:
    "Mission control state in one call. Returns goal health summary, " +
    "pending decisions, my tasks, recent activity, and a top recommendation. " +
    "Use this as the single read for Cowork live artifacts and the autopilot's " +
    "first call.",
  inputSchema: {
    type: 'object',
    properties: {
      scope: { type: 'string', enum: ['mission_control', 'task_session', 'org'], default: 'mission_control' },
      goal_id: { type: 'string' },
      plan_id: { type: 'string' },
      recent_window_hours: { type: 'number', default: 24 },
    },
  },
};

async function briefingHandler(args, apiClient) {
  const briefingParams = {
    scope: args.scope,
    goal_id: args.goal_id,
    plan_id: args.plan_id,
    recent_window_hours: args.recent_window_hours,
  };

  // v1 public path first; same server-side handler as /agent/briefing.
  if (apiClient.v1) {
    try {
      return formatResponse(await apiClient.v1.briefing(briefingParams));
    } catch {
      // Fall through to the internal facade path, then the legacy fan-out.
    }
  }

  try {
    const response = await apiClient.axiosInstance.get('/agent/briefing', { params: briefingParams });
    return formatResponse(response.data);
  } catch {
    // Fall back to the pre-facade fan-out for self-hosted older APIs.
  }

  const recentHours = typeof args.recent_window_hours === 'number' ? args.recent_window_hours : 24;
  const recentSinceMs = Date.now() - recentHours * 3600 * 1000;

  const [dashboardRes, pendingRes, myTasksRes, coherenceRes, episodesRes] = await Promise.allSettled([
    apiClient.goals.getDashboard(),
    apiClient.axiosInstance.get('/dashboard/pending', { params: { limit: 10 } }),
    apiClient.users.getMyTasks(),
    apiClient.coherence.getPending(),
    apiClient.knowledge.getEpisodes({ max_episodes: 20 }),
  ]);

  const failures = [];
  function unwrap(settled, label, defaultValue) {
    if (settled.status === 'fulfilled') return settled.value;
    failures.push({ source: label, message: settled.reason?.message || String(settled.reason) });
    return defaultValue;
  }

  const dashboard = unwrap(dashboardRes, 'goals.dashboard', { goals: [] });
  const pendingResp = unwrap(pendingRes, 'dashboard.pending', { data: { decisions: [], agent_requests: [] } });
  const pending = pendingResp.data || pendingResp || { decisions: [], agent_requests: [] };
  const myTasks = unwrap(myTasksRes, 'users.getMyTasks', { tasks: [] });
  const coherencePending = unwrap(coherenceRes, 'coherence.pending', { plans: [], goals: [] });
  const episodes = unwrap(episodesRes, 'knowledge.episodes', { episodes: { episodes: [] } });

  let goals = safeArray(dashboard.goals);
  if (args.goal_id) goals = goals.filter((g) => g.id === args.goal_id);

  const goalSummary = goals.reduce(
    (acc, g) => {
      const h = g.health || 'on_track';
      acc[h] = (acc[h] || 0) + 1;
      acc.total += 1;
      return acc;
    },
    { new: 0, on_track: 0, at_risk: 0, stale: 0, total: 0 }
  );

  let decisions = safeArray(pending.decisions);
  if (args.plan_id) decisions = decisions.filter((d) => d.plan_id === args.plan_id);

  let agentRequests = safeArray(pending.agent_requests);
  if (args.plan_id) agentRequests = agentRequests.filter((r) => r.plan_id === args.plan_id);

  const tasks = safeArray(myTasks.tasks || myTasks);
  const myTasksBucketed = {
    in_progress: tasks.filter((t) => t.status === 'in_progress'),
    blocked: tasks.filter((t) => t.status === 'blocked'),
    recently_completed: tasks.filter((t) => {
      if (t.status !== 'completed') return false;
      const at = t.updated_at || t.completed_at;
      return at && new Date(at).getTime() >= recentSinceMs;
    }),
  };

  const allEpisodes = safeArray(episodes.episodes?.episodes || episodes.episodes);
  const recentActivity = allEpisodes
    .filter((e) => e.created_at && new Date(e.created_at).getTime() >= recentSinceMs)
    .map((e) => ({
      type: 'episode',
      ref_id: e.uuid,
      summary: e.name || (e.content && e.content.slice(0, 200)),
      occurred_at: e.created_at,
      source: e.source,
    }));

  const topRecommendation = (() => {
    const atRisk = goals.filter((g) => g.health === 'at_risk');
    let best = null;
    for (const g of atRisk) {
      for (const b of safeArray(g.bottleneck_summary)) {
        if (!best || (b.direct_downstream_count || 0) > (best.direct_downstream_count || 0)) {
          best = { ...b, goal_id: g.id, goal_title: g.title };
        }
      }
    }
    if (!best) return null;
    return {
      goal_id: best.goal_id,
      suggested_action: `Unblock task "${best.title}" — it gates ${best.direct_downstream_count || 0} downstream task(s)`,
      reasoning: `On at_risk goal "${best.goal_title}", this is the bottleneck with the highest direct_downstream_count`,
      node_id: best.node_id,
    };
  })();

  const coherencePendingList = [
    ...safeArray(coherencePending.plans).map((p) => ({
      id: p.id,
      type: 'plan',
      title: p.title,
      last_check_age_hours:
        p.coherence_checked_at
          ? Math.round((Date.now() - new Date(p.coherence_checked_at).getTime()) / 3600 / 1000)
          : null,
    })),
    ...safeArray(coherencePending.goals).map((g) => ({
      id: g.id,
      type: 'goal',
      title: g.title,
      last_check_age_hours:
        g.coherence_checked_at
          ? Math.round((Date.now() - new Date(g.coherence_checked_at).getTime()) / 3600 / 1000)
          : null,
    })),
  ];

  return formatResponse({
    as_of: asOf(),
    scope: args.scope || 'mission_control',
    goal_health: {
      summary: goalSummary,
      goals: goals.map((g) => ({
        id: g.id,
        title: g.title,
        health: g.health,
        priority: g.priority,
        bottleneck_summary: g.bottleneck_summary,
        last_activity: g.last_activity,
        pending_decision_count: g.pending_decision_count,
      })),
    },
    pending_decisions: decisions,
    pending_agent_requests: agentRequests,
    my_tasks: myTasksBucketed,
    recent_activity: recentActivity,
    top_recommendation: topRecommendation,
    coherence_pending: coherencePendingList,
    meta: { partial: failures.length > 0, failures },
  });
}

// ─────────────────────────────────────────────────────────────────────────
// task_context — single task at progressive depth (1-4).
// ─────────────────────────────────────────────────────────────────────────

const taskContextDefinition = {
  name: 'task_context',
  description:
    "Get progressive context for a task. Depth: 1 (task only), 2 (+ neighborhood), " +
    "3 (+ knowledge), 4 (+ extended plan/goals/transitive deps). For RPI implement " +
    "tasks, automatically includes research+plan outputs from the chain.",
  inputSchema: {
    type: 'object',
    properties: {
      // `node_id` is the canonical name (matches every other tool + the skill
      // docs). `task_id` is kept as an accepted alias for back-compat.
      node_id: { type: 'string', description: 'The task/node id to load context for.' },
      task_id: { type: 'string', description: 'Alias for node_id (back-compat).' },
      depth: { type: 'integer', enum: [1, 2, 3, 4], default: 2 },
      token_budget: { type: 'integer', default: 0 },
    },
    // Neither is strictly required at the schema level because either name is
    // accepted; the handler validates that one was supplied with a clear error.
  },
};

async function taskContextHandler(args, apiClient) {
  const { node_id, task_id, depth = 2, token_budget = 0 } = args;
  const nodeId = node_id || task_id;
  if (!nodeId) {
    return errorResponse('invalid_arg', 'task_context requires node_id (the task/node id).');
  }
  const params = new URLSearchParams({
    node_id: nodeId,
    depth: String(depth),
    token_budget: String(token_budget),
    log_limit: '10',
    include_research: 'true',
  });
  try {
    const response = await apiClient.axiosInstance.get(`/context/progressive?${params}`);
    return formatResponse({ as_of: asOf(), ...response.data });
  } catch (err) {
    return errorResponse('upstream_unavailable', `Failed to load task context: ${err.response?.data?.error || err.message}`);
  }
}

// ─────────────────────────────────────────────────────────────────────────
// goal_state — single-goal deep dive. Replaces 5 separate goal reads.
// ─────────────────────────────────────────────────────────────────────────

const goalStateDefinition = {
  name: 'goal_state',
  description:
    "Comprehensive single-goal read: details, quality assessment, progress, " +
    "bottlenecks, knowledge gaps, pending decisions, recent activity. " +
    "Replaces get_goal + goal_path + goal_progress + goal_knowledge_gaps + assess_goal_quality.",
  inputSchema: {
    type: 'object',
    properties: { goal_id: { type: 'string' } },
    required: ['goal_id'],
  },
};

async function goalStateHandler(args, apiClient) {
  const { goal_id } = args;

  // v1 facade: one server-side call replaces the 5-endpoint fan-out below.
  // Same response shape — the server composition was ported from this handler.
  if (apiClient.v1) {
    try {
      return formatResponse(await apiClient.v1.goalState(goal_id));
    } catch (err) {
      if (!isV1Unavailable(err)) {
        const status = err.response?.status;
        if (status === 404) return errorResponse('not_found', `Goal ${goal_id} not found`);
        if (status === 403) return errorResponse('forbidden', 'Access denied to this goal');
        // 5xx and friends: fall through to the legacy fan-out best-effort path.
      }
    }
  }

  const [goalRes, qualityRes, progressRes, gapsRes, pathRes] = await Promise.allSettled([
    apiClient.goals.get(goal_id),
    apiClient.goals.getQuality(goal_id),
    apiClient.goals.getProgress(goal_id),
    apiClient.goals.getKnowledgeGaps(goal_id),
    apiClient.goals.getPath(goal_id),
  ]);

  const failures = [];
  const unwrap = (s, label, def) => {
    if (s.status === 'fulfilled') return s.value;
    failures.push({ source: label, message: s.reason?.message });
    return def;
  };

  const goal = unwrap(goalRes, 'goals.get', null);
  if (!goal) return errorResponse('not_found', `Goal ${goal_id} not found`);

  const quality = unwrap(qualityRes, 'goals.quality', {});
  const progress = unwrap(progressRes, 'goals.progress', {});
  const gaps = unwrap(gapsRes, 'goals.knowledgeGaps', { gaps: [] });
  const path = unwrap(pathRes, 'goals.path', { tasks: [] });

  const bottlenecks = safeArray(path.tasks || path)
    .filter((t) => t.status !== 'completed')
    .sort((a, b) => (b.direct_downstream_count || 0) - (a.direct_downstream_count || 0))
    .slice(0, 5)
    .map((t) => ({
      node_id: t.id,
      title: t.title,
      status: t.status,
      direct_downstream_count: t.direct_downstream_count || 0,
    }));

  // Surface the goal's linked plans + tasks. The underlying GET /goals/:id
  // already returns the `links` array; the previous handler discarded it,
  // so quality.actionability could report "26 plans linked" while the
  // response refused to name a single one. Callers had no read-side way
  // to enumerate the plans served by a goal short of REST.
  const links = safeArray(goal.links);
  const linked_plans = links
    .filter((l) => (l.linkedType || l.linked_type) === 'plan')
    .map((l) => ({ id: l.linkedId || l.linked_id, link_id: l.id }));
  const linked_tasks = links
    .filter((l) => (l.linkedType || l.linked_type) === 'task')
    .map((l) => ({ id: l.linkedId || l.linked_id, link_id: l.id }));

  return formatResponse({
    as_of: asOf(),
    goal: {
      id: goal.id, title: goal.title, description: goal.description,
      type: goal.type, committed: Boolean(goal.committed ?? goal.promotedAt ?? goal.promoted_at),
      status: goal.status, priority: goal.priority,
      owner_id: goal.ownerId || goal.owner_id, success_criteria: goal.successCriteria || goal.success_criteria,
      promoted_at: goal.promotedAt || goal.promoted_at,
    },
    linked_plans,
    linked_tasks,
    quality: {
      score: quality.score, dimensions: quality.dimensions,
      suggestions: quality.suggestions, last_assessed_at: quality.as_of,
    },
    progress: progress,
    bottlenecks,
    knowledge_gaps: safeArray(gaps.gaps || gaps),
    meta: { partial: failures.length > 0, failures },
  });
}

// ─────────────────────────────────────────────────────────────────────────
// recall_knowledge — universal knowledge query. Replaces 4 separate tools.
// ─────────────────────────────────────────────────────────────────────────

const recallKnowledgeDefinition = {
  name: 'recall_knowledge',
  description:
    "Search what is already known. Returns `facts` (notes matching the query, best first), " +
    "`entities` (the things the query is about) and `episodes` (the newest notes). " +
    "It matches words, not meaning: use the words the note would use, and try another word if nothing comes back. " +
    "A scope limits everything to that plan, goal or task. An empty answer says why in `empty_reason`. " +
    "Use result_kind to control payload size. " +
    "Replaces recall_knowledge legacy + find_entities + get_recent_episodes + check_contradictions.",
  inputSchema: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'Search query — required for facts/entities, optional for episodes' },
      scope: {
        type: 'object',
        properties: { plan_id: { type: 'string' }, goal_id: { type: 'string' }, node_id: { type: 'string' } },
      },
      since: { type: 'string', description: 'ISO 8601 — only return notes after this' },
      entry_type: { type: 'string', enum: ['fact', 'decision', 'pattern', 'constraint', 'technique', 'learning', 'all'], default: 'all' },
      result_kind: { type: 'string', enum: ['facts', 'entities', 'episodes', 'all'], default: 'all' },
      max_results: { type: 'integer', default: 10 },
      include_contradictions: { type: 'boolean', default: false, description: 'Also return notes recorded as contradicting a task in the scope. Needs a scope.' },
    },
  },
};

async function recallKnowledgeHandler(args, apiClient) {
  const { query, scope = {}, since, entry_type = 'all', result_kind = 'all', max_results = 10, include_contradictions = false } = args;
  if (!query || !String(query).trim()) {
    return errorResponse('invalid_arg', 'recall_knowledge requires a non-empty query string');
  }

  // v1 facade: one server-side call replaces the 4-endpoint fan-out below.
  if (apiClient.v1) {
    try {
      const data = await apiClient.v1.knowledgeSearch({
        query, since, entry_type, result_kind, max_results, include_contradictions, ...scope,
      });
      if (data && Array.isArray(data.facts)) {
        data.facts = annotateFacts(data.facts);
        const superseded = data.facts.filter((f) => f.status === 'superseded').length;
        data.meta = { ...(data.meta || {}), superseded_fact_count: superseded };
      }
      return formatResponse(data);
    } catch (err) {
      if (!isV1Unavailable(err)) {
        // v1 exists but errored — keep going with the legacy fan-out, which
        // already treats every sub-call as best-effort.
      }
    }
  }

  const wantFacts = result_kind === 'all' || result_kind === 'facts';
  const wantEntities = result_kind === 'all' || result_kind === 'entities';
  const wantEpisodes = result_kind === 'all' || result_kind === 'episodes';

  const calls = [];
  if (wantFacts && query) {
    calls.push({ key: 'facts', p: apiClient.knowledge.graphSearch({ query, max_results, ...scope }) });
  }
  if (wantEntities && query) {
    calls.push({ key: 'entities', p: apiClient.knowledge.searchEntities({ query, max_results }) });
  }
  if (wantEpisodes) {
    calls.push({ key: 'episodes', p: apiClient.knowledge.getEpisodes({ max_episodes: Math.min(max_results * 2, 50) }) });
  }
  if (include_contradictions && query) {
    calls.push({ key: 'contradictions', p: apiClient.knowledge.detectContradictions({ query, ...scope }) });
  }

  const settled = await Promise.allSettled(calls.map((c) => c.p));
  const out = { as_of: asOf(), facts: [], entities: [], episodes: [], contradictions: null, meta: { failures: [] } };

  settled.forEach((s, i) => {
    const key = calls[i].key;
    if (s.status !== 'fulfilled') {
      out.meta.failures.push({ source: `knowledge.${key}`, message: s.reason?.message });
      return;
    }
    const v = s.value;
    if (key === 'facts') out.facts = annotateFacts(v.facts || v);
    if (key === 'entities') out.entities = safeArray(v.entities || v);
    if (key === 'episodes') {
      let eps = safeArray(v.episodes?.episodes || v.episodes || v);
      if (since) {
        const sinceMs = new Date(since).getTime();
        eps = eps.filter((e) => e.created_at && new Date(e.created_at).getTime() >= sinceMs);
      }
      if (entry_type !== 'all') {
        eps = eps.filter((e) => (e.entry_type || e.source) === entry_type);
      }
      out.episodes = eps.slice(0, max_results);
    }
    if (key === 'contradictions') out.contradictions = v;
  });

  out.meta.superseded_fact_count = out.facts.filter((f) => f.status === 'superseded').length;
  return formatResponse(out);
}

// ─────────────────────────────────────────────────────────────────────────
// list_plans — list workspace plans with optional filters.
// Counterpart to list_goals; previously the only ways to find a plan
// were knowing the UUID a priori, parsing briefing.recent_activity,
// or calling task_context on a known node — all bad.
// ─────────────────────────────────────────────────────────────────────────

const listPlansDefinition = {
  name: 'list_plans',
  description:
    'List plans with optional filters by status, visibility, or text query. ' +
    'Returns id, title, status, visibility, last update, and link counts so ' +
    'you can pick a plan to operate on without round-tripping briefing.',
  inputSchema: {
    type: 'object',
    properties: {
      filter: {
        type: 'object',
        properties: {
          status: { type: 'array', items: { type: 'string' } },
          visibility: { type: 'array', items: { type: 'string', enum: ['private', 'unlisted', 'public'] } },
          query: { type: 'string', description: 'Substring match on title (case-insensitive)' },
          workspace_id: { type: 'string', description: 'Scope to plans inside a single workspace' },
          limit: { type: 'integer', default: 50 },
        },
      },
    },
  },
};

async function listPlansHandler(args, apiClient) {
  const filter = args.filter || {};
  try {
    const raw = await apiClient.plans.getPlans();
    let plans = Array.isArray(raw) ? raw : safeArray(raw.plans || raw);

    if (filter.status?.length) plans = plans.filter((p) => filter.status.includes(p.status));
    if (filter.visibility?.length) plans = plans.filter((p) => filter.visibility.includes(p.visibility));
    if (filter.workspace_id) {
      plans = plans.filter((p) => (p.workspace_id || p.workspaceId) === filter.workspace_id);
    }
    if (filter.query) {
      const q = filter.query.toLowerCase();
      plans = plans.filter((p) => (p.title || '').toLowerCase().includes(q));
    }

    // Summarize the FULL filtered set BEFORE paginating — otherwise `total` and
    // the status counts only reflect the truncated page, making an agent think
    // it has seen every plan when it hasn't.
    const summary = plans.reduce(
      (acc, p) => {
        acc[p.status] = (acc[p.status] || 0) + 1;
        acc.total += 1;
        return acc;
      },
      { total: 0 },
    );

    const limit = filter.limit || 50;
    const page = plans.slice(0, limit);
    summary.returned = page.length;
    summary.truncated = plans.length > page.length; // true → raise `filter.limit` to see the rest

    return formatResponse({
      as_of: asOf(),
      summary,
      plans: page.map((p) => ({
        id: p.id,
        url: planUrl(p.id),
        title: p.title,
        status: p.status,
        visibility: p.visibility,
        owner_id: p.owner_id || p.ownerId,
        updated_at: p.updated_at || p.updatedAt,
        // Surface progress + tether info when the API decorates the rows;
        // listPlans on the v2 API now bulk-loads stats + goal_tethers.
        progress: p.progress ?? p.stats?.percentage,
        goal_tethers: p.goal_tethers,
      })),
    });
  } catch (err) {
    return errorResponse('upstream_unavailable', `list_plans failed: ${err.response?.data?.error || err.message}`);
  }
}

// ─────────────────────────────────────────────────────────────────────────
// search — universal text search.
// ─────────────────────────────────────────────────────────────────────────

const searchDefinition = {
  name: 'search',
  description: 'Text search across plans, nodes, and content. Use for finding entities by title or fragment.',
  inputSchema: {
    type: 'object',
    properties: {
      query: { type: 'string' },
      scope: { type: 'string', enum: ['global', 'plans', 'plan', 'node'], default: 'global' },
      scope_id: { type: 'string' },
      filters: {
        type: 'object',
        properties: {
          status: { type: 'string' },
          type: { type: 'string' },
          limit: { type: 'integer', default: 20 },
        },
      },
    },
    required: ['query'],
  },
};

async function searchHandler(args, apiClient) {
  const { query, scope = 'global', scope_id, filters = {} } = args;
  if (!query || !String(query).trim()) {
    return errorResponse('invalid_arg', 'search requires a non-empty query string');
  }
  const limit = filters.limit || 20;
  try {
    let result;
    // Map MCP scopes onto the actual api-client surface. The handler
    // previously called apiClient.search.{global,plans,inPlan,inNode}
    // — none of those methods exist, so every invocation 500'd. The
    // real api-client exposes globalSearch + searchPlan only; for
    // 'plans' and 'node' we filter the global result client-side
    // instead of hitting a (non-existent) per-bucket endpoint.
    if (scope === 'plan') {
      if (!scope_id) return errorResponse('invalid_arg', 'search scope=plan requires scope_id');
      result = await apiClient.search.searchPlan(scope_id, query);
    } else {
      const global = await apiClient.search.globalSearch(query);
      // The backend returns `results` as a GROUPED object
      // ({ plans, nodes, comments, logs }), not a flat array — so the old
      // `Array.isArray(results) ? … : []` always fell to [] and global search
      // returned nothing. Flatten both shapes.
      const r = global?.results;
      const all = Array.isArray(r)
        ? r
        : r && typeof r === 'object'
          ? [...(r.plans || []), ...(r.nodes || []), ...(r.comments || []), ...(r.logs || [])]
          : [];
      const matchScope = (r) => {
        if (scope === 'global') return true;
        if (scope === 'plans') return r.type === 'plan';
        if (scope === 'node') return r.type === 'node' && (!scope_id || r.plan_id === scope_id);
        return true;
      };
      const matchType = (r) => !filters.type || r.type === filters.type;
      const matchStatus = (r) => !filters.status || r.status === filters.status;
      const filtered = all.filter((r) => matchScope(r) && matchType(r) && matchStatus(r)).slice(0, limit);
      result = { results: filtered, count: filtered.length, query, scope };
    }
    return formatResponse({ as_of: asOf(), ...(result || {}) });
  } catch (err) {
    return errorResponse('upstream_unavailable', `Search failed: ${err.response?.data?.error || err.message}`);
  }
}

// ─────────────────────────────────────────────────────────────────────────
// plan_analysis — advanced reads (impact, critical_path, bottlenecks, coherence).
// ─────────────────────────────────────────────────────────────────────────

const planAnalysisDefinition = {
  name: 'plan_analysis',
  description:
    "Advanced plan reads: impact analysis (delay/block/remove), critical path, " +
    "bottleneck list, or coherence check. Replaces the legacy analyze_impact / " +
    "get_critical_path / run_coherence_check / check_coherence_pending tools.",
  inputSchema: {
    type: 'object',
    properties: {
      plan_id: { type: 'string' },
      type: { type: 'string', enum: ['impact', 'critical_path', 'bottlenecks', 'coherence'] },
      node_id: { type: 'string' },
      scenario: { type: 'string', enum: ['delay', 'block', 'remove'] },
    },
    required: ['plan_id', 'type'],
  },
};

const PLAN_ANALYSIS_TYPES = ['impact', 'critical_path', 'bottlenecks', 'coherence'];

async function planAnalysisHandler(args, apiClient) {
  const { plan_id, type, node_id, scenario } = args;
  // The hosted MCP transport does not enforce `required`, so a missing/unknown
  // `type` would otherwise fall through every branch and return an empty
  // `results: {}` with no explanation. Validate explicitly with a clear error.
  if (!plan_id) return errorResponse('invalid_arg', 'plan_analysis requires plan_id');
  if (!type || !PLAN_ANALYSIS_TYPES.includes(type)) {
    return errorResponse('invalid_arg', `plan_analysis requires type (one of: ${PLAN_ANALYSIS_TYPES.join(', ')})`);
  }
  try {
    let result;
    if (type === 'critical_path') {
      result = (await apiClient.axiosInstance.get(`/plans/${plan_id}/critical-path`)).data;
    } else if (type === 'bottlenecks') {
      result = (await apiClient.axiosInstance.get(`/plans/${plan_id}/bottlenecks`)).data;
    } else if (type === 'impact') {
      if (!node_id) return errorResponse('invalid_arg', 'plan_analysis type=impact requires node_id');
      const params = new URLSearchParams({ scenario: scenario || 'block' });
      result = (await apiClient.axiosInstance.get(`/plans/${plan_id}/nodes/${node_id}/impact?${params}`)).data;
    } else if (type === 'coherence') {
      result = await apiClient.coherence.runCheck(plan_id);
    }
    const payload = { as_of: asOf(), type, results: result || {} };
    // Critical-path / bottleneck analysis is driven by `blocks` dependency
    // edges. A flat (edgeless) plan returns empty here — without a hint the
    // agent can't tell "nothing blocking" from "this plan has no edges at all".
    const emptyCriticalPath = type === 'critical_path' && !(result?.nodes?.length);
    const emptyBottlenecks = type === 'bottlenecks'
      && !((Array.isArray(result) ? result : result?.bottlenecks)?.length);
    if (emptyCriticalPath || emptyBottlenecks) {
      payload.note = 'No dependency edges drive this result — the plan may be flat (no blocks edges). '
        + 'Use task_context (depth 2+) to read its tasks, or add dependencies with link_intentions.';
    }
    return formatResponse(payload);
  } catch (err) {
    return errorResponse('upstream_unavailable', `plan_analysis failed: ${err.response?.data?.error || err.message}`);
  }
}

module.exports = {
  definitions: [
    briefingDefinition,
    taskContextDefinition,
    goalStateDefinition,
    recallKnowledgeDefinition,
    listPlansDefinition,
    searchDefinition,
    planAnalysisDefinition,
  ],
  handlers: {
    briefing: briefingHandler,
    task_context: taskContextHandler,
    goal_state: goalStateHandler,
    recall_knowledge: recallKnowledgeHandler,
    list_plans: listPlansHandler,
    search: searchHandler,
    plan_analysis: planAnalysisHandler,
  },
};
