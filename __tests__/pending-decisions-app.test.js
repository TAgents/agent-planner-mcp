/**
 * pending_decisions: the "Decisions waiting for you" MCP Apps card.
 *
 * Shows the decisions agents queued for a person, most urgent first, with
 * the options and the agent's recommendation, and resolves them through the
 * existing resolve_decision tool.
 */
const { ListToolsRequestSchema, CallToolRequestSchema } = require('@modelcontextprotocol/sdk/types.js');
const { buildDecisions, splitOption, summarize, PENDING_DECISIONS_URI } = require('../src/apps/pendingDecisions');
const { readAppResource, listAppResources } = require('../src/apps');
const { setupTools } = require('../src/tools');

const pending = [
  {
    id: 'd-fyi', plan_id: 'p1', plan_title: 'Demo', title: 'Rename the space', description: 'Just so you know.',
    urgency: 'informational', options: [], created_at: '2026-11-20T09:00:00Z',
  },
  {
    id: 'd-new-block', plan_id: 'p1', plan_title: 'Demo', title: 'Newer blocker', description: 'x',
    urgency: 'blocking', options: [], created_at: '2026-11-26T09:00:00Z',
  },
  {
    id: 'd-smtp', plan_id: 'p1', plan_title: 'Demo', title: 'Invitation emails while SMTP is missing',
    description: "Invites can't be emailed until SMTP is set up.", urgency: 'blocking', created_at: '2026-11-25T09:00:00Z',
    options: [
      { option: 'Wait for SMTP settings' },
      { option: 'Copy invite links by hand — Unblocks the launch today', recommendation: true },
      { option: 'Drop invitations from this release' },
    ],
  },
  {
    id: 'd-continue', plan_id: 'p2', plan_title: 'Other', title: 'Which card next?', description: 'y',
    urgency: 'can_continue', options: [], created_at: '2026-11-24T09:00:00Z',
  },
];

describe('options', () => {
  it('splits "Label — description" back apart and keeps the recommendation mark', () => {
    expect(splitOption({ option: 'Copy invite links by hand — Unblocks the launch today', recommendation: true })).toEqual({
      label: 'Copy invite links by hand', description: 'Unblocks the launch today', recommended: true,
    });
    expect(splitOption({ option: 'Wait' })).toEqual({ label: 'Wait', description: null, recommended: false });
  });
});

describe('which decisions, in which order', () => {
  it('puts decisions that stop an agent first, then can-continue, then for-your-information; oldest first within each', () => {
    const data = buildDecisions(pending);
    expect(data.decisions.map((d) => d.id)).toEqual(['d-smtp', 'd-new-block', 'd-continue', 'd-fyi']);
    expect(data.counts).toEqual({ total: 4, blocking: 2 });
  });

  it("adds the agent's reason and who asked, from the decision's own details", () => {
    const details = new Map([['d-smtp', { metadata: { recommendation: 'Copy links: unblocks the launch today' }, requestedByAgentName: 'Claude' }]]);
    const smtp = buildDecisions(pending, details, 'http://localhost:3001').decisions[0];
    expect(smtp).toMatchObject({
      recommendation: 'Copy links: unblocks the launch today',
      requested_by: 'Claude',
      plan_url: 'http://localhost:3001/app/plans/p1',
    });
    expect(smtp.options.map((o) => o.label)).toEqual(['Wait for SMTP settings', 'Copy invite links by hand', 'Drop invitations from this release']);
  });

  it('says plainly when nothing is waiting, and names the recommended option otherwise', () => {
    expect(summarize(buildDecisions([]))).toBe('No decisions are waiting for you.');
    expect(summarize(buildDecisions(pending))).toMatch(/recommended "Copy invite links by hand"/);
  });
});

describe('the card', () => {
  it('is listed and served as an MCP App page next to the attention card', () => {
    expect(listAppResources().map((r) => r.uri)).toContain(PENDING_DECISIONS_URI);
    const page = readAppResource(PENDING_DECISIONS_URI).contents[0];
    expect(page.mimeType).toBe('text/html;profile=mcp-app');
    expect(page.text).toContain('<h1 id="heading">Decisions waiting for you</h1>');
    // It resolves through the existing tool, and asks before deciding.
    expect(page.text).toContain('name: "resolve_decision"');
    expect(page.text).toContain('Confirm: ');
  });
});

describe('wired into the server', () => {
  const fakeServer = () => {
    const handlers = new Map();
    return { handlers, setRequestHandler: (schema, fn) => handlers.set(schema, fn) };
  };

  it('lists pending_decisions with a pointer to its card', async () => {
    const server = fakeServer();
    setupTools(server, {});
    const { tools } = await server.handlers.get(ListToolsRequestSchema)();
    const tool = tools.find((t) => t.name === 'pending_decisions');
    expect(tool._meta.ui.resourceUri).toBe(PENDING_DECISIONS_URI);
  });

  it('reads the pending list and each decision, and still answers when a detail read fails', async () => {
    const server = fakeServer();
    const get = jest.fn(async (url) => {
      if (url === '/dashboard/pending') return { data: { decisions: pending } };
      if (url === '/plans/p1/decisions/d-smtp') return { data: { metadata: { recommendation: 'Copy links' } } };
      throw new Error('not found');
    });
    setupTools(server, { axiosInstance: { get } });
    const res = await server.handlers.get(CallToolRequestSchema)({ params: { name: 'pending_decisions', arguments: {} } });
    expect(get).toHaveBeenCalledWith('/dashboard/pending', { params: { limit: 20 } });
    expect(res.structuredContent.counts.total).toBe(4);
    expect(res.structuredContent.decisions[0].recommendation).toBe('Copy links');
  });

  it('can be narrowed to one plan', async () => {
    const server = fakeServer();
    const get = jest.fn(async (url) => (url === '/dashboard/pending' ? { data: { decisions: pending } } : { data: {} }));
    setupTools(server, { axiosInstance: { get } });
    const res = await server.handlers.get(CallToolRequestSchema)({ params: { name: 'pending_decisions', arguments: { plan_id: 'p2' } } });
    expect(res.structuredContent.decisions.map((d) => d.id)).toEqual(['d-continue']);
  });
});

describe('"Later"', () => {
  const html = () => readAppResource(PENDING_DECISIONS_URI).contents[0].text;

  it('only skips the decision in the card and never sends "defer", which would close it for good', () => {
    // AgentPlanner has no deferred state: resolve_decision with action
    // "defer" marks the decision decided and it never comes back.
    expect(html()).toContain('later.addEventListener("click", () => skip(d))');
    expect(html()).not.toMatch(/act\(d, "defer"\)|Put off for later/);
    expect(html()).toContain('It stays in AgentPlanner until you decide.');
  });
});
