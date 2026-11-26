/**
 * MCP Apps: interactive cards that hosts render inside the conversation.
 *
 * A card is a tool whose definition points at a ui:// resource
 * (`_meta.ui.resourceUri`), plus that resource: one HTML page served with the
 * MCP Apps MIME type. The host calls the tool, fetches the page, and renders
 * it in a sandboxed iframe; the page receives the tool result and can call
 * tools back (through the host) to act.
 *
 * Spec: https://modelcontextprotocol.io/extensions/apps
 */
const fs = require('fs');
const path = require('path');
const needsAttention = require('./needsAttention');
const pendingDecisions = require('./pendingDecisions');
const goalHealth = require('./goalHealth');

const RESOURCE_MIME_TYPE = 'text/html;profile=mcp-app';

// The card pages load the official MCP Apps browser SDK from unpkg (pinned),
// so the sandbox must allow that origin.
const SDK_ORIGIN = 'https://unpkg.com';

const apps = [
  {
    tool: needsAttention.definition,
    handler: needsAttention.handler,
    resource: {
      uri: needsAttention.NEEDS_ATTENTION_URI,
      name: 'Needs your attention',
      description: 'Card listing draft plans waiting for approval and plans with blocked tasks.',
      file: needsAttention.NEEDS_ATTENTION_FILE,
    },
  },
  {
    tool: pendingDecisions.definition,
    handler: pendingDecisions.handler,
    resource: {
      uri: pendingDecisions.PENDING_DECISIONS_URI,
      name: 'Decisions waiting for you',
      description: 'Card showing decisions agents queued for a person, one at a time, with options to choose, put off or reject.',
      file: pendingDecisions.PENDING_DECISIONS_FILE,
    },
  },
  {
    tool: goalHealth.definition,
    handler: goalHealth.handler,
    resource: {
      uri: goalHealth.GOAL_HEALTH_URI,
      name: 'Your goals',
      description: 'Card showing goal health and progress, and one goal in detail with its criteria, plans and bottlenecks.',
      file: goalHealth.GOAL_HEALTH_FILE,
    },
  },
];

// Read on every request (a few KB, rarely asked for) so an edited card shows
// up without restarting the server.
function readHtml(file) {
  return fs.readFileSync(path.join(__dirname, file), 'utf8');
}

const appToolDefinitions = apps.map((a) => a.tool);
const appToolNames = new Set(appToolDefinitions.map((t) => t.name));

async function appToolHandler(name, args, apiClient) {
  const app = apps.find((a) => a.tool.name === name);
  return app ? app.handler(args || {}, apiClient) : undefined;
}

/** resources/list */
function listAppResources() {
  return apps.map((a) => ({
    uri: a.resource.uri,
    name: a.resource.name,
    description: a.resource.description,
    mimeType: RESOURCE_MIME_TYPE,
  }));
}

/** The address without its ?v= version, so an older address still finds the card. */
const baseUri = (uri) => String(uri || '').split('?')[0];

/**
 * resources/read, or null for a URI that isn't one of ours. Any version of a
 * card's address gets the current page: a host still holding an older
 * address (from an earlier tools/list) must not get an error or a stale card.
 */
function readAppResource(uri) {
  const app = apps.find((a) => baseUri(a.resource.uri) === baseUri(uri));
  if (!app) return null;
  return {
    contents: [
      {
        uri,
        mimeType: RESOURCE_MIME_TYPE,
        text: readHtml(app.resource.file),
        // csp: let the sandbox load the SDK. permissions: the Copy button
        // used when a link can't be opened (the card falls back to selecting
        // the address if the host doesn't grant it).
        _meta: { ui: { csp: { resourceDomains: [SDK_ORIGIN] }, permissions: { clipboardWrite: {} } } },
      },
    ],
  };
}

module.exports = {
  RESOURCE_MIME_TYPE,
  appToolDefinitions,
  appToolNames,
  appToolHandler,
  listAppResources,
  readAppResource,
};
