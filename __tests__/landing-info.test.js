/**
 * create_goal and form_intention tell the agent where the thing landed
 * (organization_id + workspace_id), and say so plainly when the server chose
 * the workspace because the agent did not.
 */

const desires = require('../src/tools/bdi/desires');
const intentions = require('../src/tools/bdi/intentions');

const body = (response) => JSON.parse(response.content[0].text);

const goalRow = (extra = {}) => ({
  id: 'goal-1',
  title: 'A goal',
  status: 'active',
  organizationId: 'org-1',
  workspaceId: 'ws-1',
  ...extra,
});

describe('create_goal landing info', () => {
  const run = (args, created) =>
    desires.handlers.create_goal(args, { goals: { create: jest.fn().mockResolvedValue(created) } });

  it('reports the organization and workspace the goal landed in', async () => {
    const res = body(await run({ title: 'A goal' }, goalRow()));
    expect(res.organization_id).toBe('org-1');
    expect(res.workspace_id).toBe('ws-1');
  });

  it('adds a plain-language note when the server picked the workspace', async () => {
    const res = body(await run({ title: 'A goal' }, goalRow()));
    expect(res.landing_note).toMatch(/No workspace_id was given/);
    expect(res.landing_note).toContain('ws-1');
    expect(res.landing_note).toContain('org-1');
  });

  it('adds no note when the agent chose the workspace itself', async () => {
    const res = body(await run({ title: 'A goal', workspace_id: 'ws-1' }, goalRow()));
    expect(res.workspace_id).toBe('ws-1');
    expect(res.landing_note).toBeUndefined();
  });

  it('adds nothing if an older backend does not return the ids', async () => {
    const res = body(await run({ title: 'A goal' }, { id: 'goal-1', title: 'A goal', status: 'active' }));
    expect(res.goal_id).toBe('goal-1');
    expect(res.organization_id).toBeUndefined();
    expect(res.workspace_id).toBeUndefined();
    expect(res.landing_note).toBeUndefined();
  });

  it('understands snake_case rows too', async () => {
    const res = body(
      await run({ title: 'A goal' }, { id: 'goal-1', title: 'A goal', status: 'active', organization_id: 'org-2', workspace_id: 'ws-2' }),
    );
    expect(res.organization_id).toBe('org-2');
    expect(res.workspace_id).toBe('ws-2');
  });
});

describe('form_intention landing info', () => {
  it('reports where the plan landed (v1 facade path)', async () => {
    const apiClient = {
      agentLoop: {
        createIntention: jest.fn().mockResolvedValue({
          plan: { id: 'plan-1', status: 'draft', organization_id: 'org-1', workspace_id: 'ws-1' },
          tree: [],
        }),
      },
    };
    const res = body(
      await intentions.handlers.form_intention({ goal_id: 'goal-1', title: 'P', rationale: 'why' }, apiClient),
    );
    expect(res.plan_id).toBe('plan-1');
    expect(res.organization_id).toBe('org-1');
    expect(res.workspace_id).toBe('ws-1');
  });

  it('reports where the plan landed (legacy multi-call path)', async () => {
    const apiClient = {
      goals: {
        get: jest.fn().mockResolvedValue({ id: 'goal-1' }),
        linkPlan: jest.fn().mockResolvedValue({}),
      },
      plans: {
        createPlan: jest.fn().mockResolvedValue({
          id: 'plan-2',
          status: 'draft',
          organizationId: 'org-9',
          workspaceId: 'ws-9',
        }),
      },
    };
    const res = body(
      await intentions.handlers.form_intention({ goal_id: 'goal-1', title: 'P', rationale: 'why' }, apiClient),
    );
    expect(res.plan_id).toBe('plan-2');
    expect(res.organization_id).toBe('org-9');
    expect(res.workspace_id).toBe('ws-9');
  });
});
