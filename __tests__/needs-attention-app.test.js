/**
 * needs_attention: the first MCP Apps card.
 *
 * The rule matches the web app's Plans page: a draft waits for someone to
 * activate it, and an active plan with blocked tasks is stuck. The tool must
 * also point at its card (a ui:// resource) and the server must serve that
 * card with the MCP Apps MIME type, or hosts show only text.
 */
const {
  ListToolsRequestSchema,
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ReadResourceRequestSchema,
} = require('@modelcontextprotocol/sdk/types.js');
const { buildAttention, summarize, needsAttention, NEEDS_ATTENTION_URI } = require('../src/apps/needsAttention');
const { readAppResource, listAppResources, RESOURCE_MIME_TYPE } = require('../src/apps');
const { setupTools } = require('../src/tools');

const plan = (over) => ({
  id: 'p', title: 'Plan', status: 'active', updated_at: '2026-11-20T10:00:00Z',
  stats: { total: 10, done: 4, doing: 1, blocked: 0, todo: 5 }, ...over,
});

const plans = [
  plan({ id: 'calm', title: 'All fine', status: 'active' }),
  plan({ id: 'draft-old', title: 'Old draft', status: 'draft', updated_at: '2026-11-01T00:00:00Z' }),
  plan({ id: 'stuck-1', title: 'One blocked', stats: { total: 8, done: 2, blocked: 1 } }),
  plan({ id: 'draft-new', title: 'New draft', status: 'draft', updated_at: '2026-11-25T00:00:00Z' }),
  plan({ id: 'stuck-3', title: 'Three blocked', stats: { total: 5, done: 1, blocked: 3 } }),
  plan({ id: 'done', title: 'Finished', status: 'completed' }),
  plan({ id: 'archived', title: 'Old', status: 'archived', stats: { blocked: 2 } }),
];

describe('which plans need a person', () => {
  it('uses the Plans page rule: drafts, and active plans with blocked tasks', () => {
    expect(plans.filter(needsAttention).map((p) => p.id).sort()).toEqual(['draft-new', 'draft-old', 'stuck-1', 'stuck-3']);
  });

  it('puts stuck plans first (most blocked first), then drafts (newest first)', () => {
    const data = buildAttention(plans, 'http://localhost:3001');
    expect(data.items.map((i) => i.plan_id)).toEqual(['stuck-3', 'stuck-1', 'draft-new', 'draft-old']);
    expect(data.counts).toEqual({ blocked: 2, drafts: 2, total: 4 });
  });

  it('links each plan to the web app, and leaves links out when no web address is known', () => {
    expect(buildAttention(plans, 'http://localhost:3001').items[0].url).toBe('http://localhost:3001/app/plans/stuck-3');
    const noOrigin = buildAttention(plans, null);
    expect(noOrigin.items[0].url).toBeNull();
    expect(noOrigin.plans_url).toBeNull();
  });

  it('caps the list and says how many more there are', () => {
    const data = buildAttention(plans, null, 3);
    expect(data.items).toHaveLength(3);
    expect(data.more).toBe(1);
  });

  it('gives text-only hosts a readable answer, including when nothing needs you', () => {
    expect(summarize(buildAttention(plans, null))).toMatch(/^4 plan\(s\) need you: 2 stuck, 2 waiting for approval\./);
    expect(summarize(buildAttention([plan({})], null))).toBe('Nothing needs you right now: no draft plans and no blocked plans.');
  });
});

describe('the card resource', () => {
  it('is listed and served as an MCP App page, allowed to load the SDK from unpkg', () => {
    expect(listAppResources()).toEqual(expect.arrayContaining([expect.objectContaining({ uri: NEEDS_ATTENTION_URI, mimeType: 'text/html;profile=mcp-app' })]));
    const { contents } = readAppResource(NEEDS_ATTENTION_URI);
    expect(contents[0].mimeType).toBe(RESOURCE_MIME_TYPE);
    expect(contents[0].text).toContain('<h1 id="heading">Needs your attention</h1>');
    expect(contents[0].text).toContain('https://unpkg.com/@modelcontextprotocol/ext-apps@1.7.5/');
    expect(contents[0]._meta.ui.csp.resourceDomains).toEqual(['https://unpkg.com']);
  });

  it('returns nothing for a URI that is not ours', () => {
    expect(readAppResource('ui://someone-else/card')).toBeNull();
  });
});

describe('wired into the server', () => {
  const fakeServer = () => {
    const handlers = new Map();
    return { handlers, setRequestHandler: (schema, fn) => handlers.set(schema, fn) };
  };

  it('lists needs_attention with a pointer to its card, in both the new and the legacy form', async () => {
    const server = fakeServer();
    setupTools(server, {});
    const { tools } = await server.handlers.get(ListToolsRequestSchema)();
    const tool = tools.find((t) => t.name === 'needs_attention');
    expect(tool._meta).toEqual({ ui: { resourceUri: NEEDS_ATTENTION_URI }, 'ui/resourceUri': NEEDS_ATTENTION_URI });
    // The BDI tools are still there.
    expect(tools.some((t) => t.name === 'list_plans')).toBe(true);
  });

  it('answers resources/list and resources/read, and refuses unknown resources', async () => {
    const server = fakeServer();
    setupTools(server, {});
    const { resources } = await server.handlers.get(ListResourcesRequestSchema)();
    expect(resources.map((r) => r.uri)).toContain(NEEDS_ATTENTION_URI);
    const read = await server.handlers.get(ReadResourceRequestSchema)({ params: { uri: NEEDS_ATTENTION_URI } });
    expect(read.contents[0].uri).toBe(NEEDS_ATTENTION_URI);
    await expect(server.handlers.get(ReadResourceRequestSchema)({ params: { uri: 'ui://nope' } })).rejects.toThrow('Unknown resource');
  });

  it('runs the tool and returns structured data for the card plus text for everyone else', async () => {
    const server = fakeServer();
    const apiClient = { plans: { getPlans: jest.fn().mockResolvedValue(plans) } };
    setupTools(server, apiClient);
    const res = await server.handlers.get(CallToolRequestSchema)({ params: { name: 'needs_attention', arguments: {} } });
    expect(apiClient.plans.getPlans).toHaveBeenCalled();
    expect(res.structuredContent.counts.total).toBe(4);
    expect(res.content[0].text).toMatch(/2 stuck, 2 waiting for approval/);
  });

  it('reports an API failure as an error the agent can read', async () => {
    const server = fakeServer();
    const apiClient = { plans: { getPlans: jest.fn().mockRejectedValue(new Error('connect ECONNREFUSED')) } };
    setupTools(server, apiClient);
    const res = await server.handlers.get(CallToolRequestSchema)({ params: { name: 'needs_attention', arguments: {} } });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/needs_attention failed: connect ECONNREFUSED/);
  });
});

describe('card address', () => {
  const { versionedUri, NEEDS_ATTENTION_FILE } = require('../src/apps/needsAttention');

  it('carries a version made from the page, so a changed card gets a new address', () => {
    expect(NEEDS_ATTENTION_URI).toMatch(/^ui:\/\/agentplanner\/needs-attention\?v=[0-9a-f]{10}$/);
    expect(versionedUri('ui://agentplanner/needs-attention', NEEDS_ATTENTION_FILE)).toBe(NEEDS_ATTENTION_URI);
  });

  it('changes when the page changes', () => {
    const fs = require('fs');
    const real = fs.readFileSync;
    const spy = jest.spyOn(fs, 'readFileSync').mockImplementation((p, ...rest) =>
      String(p).endsWith(NEEDS_ATTENTION_FILE) ? '<html>edited</html>' : real(p, ...rest));
    try {
      expect(versionedUri('ui://agentplanner/needs-attention', NEEDS_ATTENTION_FILE)).not.toBe(NEEDS_ATTENTION_URI);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('the card page itself', () => {
  const html = () => readAppResource(NEEDS_ATTENTION_URI).contents[0].text;

  it('has no test-only bits left in it', () => {
    expect(html()).not.toMatch(/Test info|SHOW_TEST_INFO|Test: open https/);
  });

  it('offers the address with a Copy button when a link cannot be opened, and asks for clipboard access', () => {
    expect(html()).toContain('id="copy-button"');
    expect(html()).toContain('This app only opens secure web addresses from cards');
    expect(readAppResource(NEEDS_ATTENTION_URI).contents[0]._meta.ui.permissions).toEqual({ clipboardWrite: {} });
  });
});
