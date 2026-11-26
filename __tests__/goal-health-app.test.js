/**
 * goal_health: the "Your goals" MCP Apps card.
 *
 * Overview first (the goals needing a look on top), one goal in detail on
 * request, and each bottleneck can be handed to Claude as a chat message.
 */
const { ListToolsRequestSchema, CallToolRequestSchema } = require('@modelcontextprotocol/sdk/types.js');
const { buildOverview, buildDetail, criterionText, summarize, GOAL_HEALTH_URI } = require('../src/apps/goalHealth');
const { readAppResource, listAppResources } = require('../src/apps');
const { setupTools } = require('../src/tools');

const dashGoal = (over) => ({
  id: 'g', title: 'Goal', status: 'active', health: 'on_track', bottleneck_summary: [],
  linked_plan_progress: { total_nodes: 10, completed_nodes: 5, blocked_nodes: 0, percent_completed: 50, linked_plan_count: 2 },
  pending_decision_count: 0, ...over,
});

describe('overview', () => {
  const goals = [
    dashGoal({ id: 'a', title: 'Bravo on track' }),
    dashGoal({ id: 'b', title: 'Stale one', health: 'stale' }),
    dashGoal({ id: 'c', title: 'At risk one', health: 'at_risk' }),
    dashGoal({ id: 'd', title: 'Alpha on track' }),
    dashGoal({ id: 'x', title: 'Archived', status: 'archived', health: 'stale' }),
  ];

  it('puts the goals needing a look first (at risk, then stale) and leaves out archived ones', () => {
    const data = buildOverview(goals, 'http://localhost:3001');
    expect(data.goals.map((g) => g.id)).toEqual(['c', 'b', 'd', 'a']);
    expect(data.counts).toEqual({ total: 4, need_a_look: 2 });
    expect(data.goals[0]).toMatchObject({ percent: 50, done: 5, total: 10, plans: 2, url: 'http://localhost:3001/app/goals/c' });
  });

  it('says plainly when there are no goals', () => {
    expect(summarize(buildOverview([]))).toBe('You have no active goals.');
  });
});

describe('one goal in detail', () => {
  const state = {
    goal: {
      id: 'g1', title: 'AgentPlanner shows up where work happens', description: 'Why',
      success_criteria: ['We agreed a direction', { statement: 'Cards in use', metric: 'cards', target: 3, unit: 'cards', direction: 'increase' }],
    },
    health: 'on_track',
    progress: { stats: { total: 17, completed: 11, in_progress: 1, blocked: 0 }, attainment: { measurable_count: 1, met_count: 0 } },
    linked_plans: [{ id: 'p1', title: 'Suunta 1', status: 'active' }],
    bottlenecks: [{ node_id: 't1', title: 'Rakenna kokeiluversio', status: 'not_started' }],
    rollup: { pending_decision_count: 2 },
  };

  it('gathers criteria, plans, bottlenecks and progress from goal_state', () => {
    const { goal } = buildDetail(state, 'http://localhost:3001');
    expect(goal).toMatchObject({
      health: 'on_track', percent: 0, done: 11, total: 17, in_progress: 1, pending_decisions: 2,
      criteria: ['We agreed a direction', 'Cards in use (target 3 cards)'],
      criteria_measurable: 1, criteria_met: 0,
      plans: [{ id: 'p1', title: 'Suunta 1', status: 'active', url: 'http://localhost:3001/app/plans/p1' }],
      bottlenecks: [{ id: 't1', title: 'Rakenna kokeiluversio', status: 'not_started' }],
    });
  });

  it('writes structured criteria as readable text', () => {
    expect(criterionText('Plain')).toBe('Plain');
    expect(criterionText({ statement: 'Latency', target: 100, unit: 'ms' })).toBe('Latency (target 100 ms)');
    expect(criterionText(null)).toBe('');
  });
});

describe('the card', () => {
  const html = () => readAppResource(GOAL_HEALTH_URI).contents[0].text;

  it('is served as an MCP App page next to the other cards', () => {
    expect(listAppResources().map((r) => r.uri)).toEqual(expect.arrayContaining([GOAL_HEALTH_URI]));
    expect(readAppResource(GOAL_HEALTH_URI).contents[0].mimeType).toBe('text/html;profile=mcp-app');
    expect(html()).toContain('<h1 id="heading">Your goals</h1>');
  });

  it('asks Claude about a bottleneck through a chat message, with a copy fallback', () => {
    expect(html()).toContain('app.sendMessage({ role: "user"');
    expect(html()).toContain("This app doesn't let cards write in the chat. Copy this and send it yourself:");
  });

  it('loads one goal on click through the same tool', () => {
    expect(html()).toContain('name: "goal_health", arguments: { goal_id: g.id }');
  });
});

describe('wired into the server', () => {
  const fakeServer = () => {
    const handlers = new Map();
    return { handlers, setRequestHandler: (schema, fn) => handlers.set(schema, fn) };
  };

  it('lists goal_health with a pointer to its card', async () => {
    const server = fakeServer();
    setupTools(server, {});
    const { tools } = await server.handlers.get(ListToolsRequestSchema)();
    expect(tools.find((t) => t.name === 'goal_health')._meta.ui.resourceUri).toBe(GOAL_HEALTH_URI);
  });

  it('gives the overview without a goal_id', async () => {
    const server = fakeServer();
    const apiClient = { goals: { getDashboard: jest.fn().mockResolvedValue({ goals: [dashGoal({ id: 'a' })] }) } };
    setupTools(server, apiClient);
    const res = await server.handlers.get(CallToolRequestSchema)({ params: { name: 'goal_health', arguments: {} } });
    expect(res.structuredContent.mode).toBe('overview');
    expect(res.structuredContent.goals.map((g) => g.id)).toEqual(['a']);
  });

  it('reports an API failure as an error the agent can read', async () => {
    const server = fakeServer();
    const apiClient = { goals: { getDashboard: jest.fn().mockRejectedValue(new Error('connect ECONNREFUSED')) } };
    setupTools(server, apiClient);
    const res = await server.handlers.get(CallToolRequestSchema)({ params: { name: 'goal_health', arguments: {} } });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/goal_health failed: connect ECONNREFUSED/);
  });
});
