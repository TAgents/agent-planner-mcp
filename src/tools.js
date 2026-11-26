/**
 * MCP Tools — v0.9.0 BDI-aligned surface, plus MCP Apps cards.
 *
 * 15 tools across Belief / Desire / Intention / Utility namespaces. The legacy
 * 63-tool CRUD-shaped surface was removed in v0.9.0 — see ../docs/MIGRATION_v0.9.md
 * for the mapping from old tool names to new ones, and ../docs/MCP_REDESIGN_PLAN.md
 * for the design rationale.
 *
 * Card tools (./apps) work like any other tool, and additionally point at a
 * ui:// resource that MCP Apps hosts render as an interactive card. The server
 * must therefore also answer resources/list and resources/read, and declare
 * the `resources` capability (see index.js and server-http.js).
 */

const {
  ListToolsRequestSchema,
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ReadResourceRequestSchema,
} = require('@modelcontextprotocol/sdk/types.js');
const defaultApiClient = require('./api-client');
const { bdiToolDefinitions, bdiToolHandler, bdiToolNames } = require('./tools/bdi');
const { appToolDefinitions, appToolHandler, appToolNames, listAppResources, readAppResource } = require('./apps');

const allToolDefinitions = [...bdiToolDefinitions, ...appToolDefinitions];

/**
 * Wire BDI tools and MCP Apps cards into an MCP server.
 * @param {Server} server - MCP server instance
 * @param {Object} [apiClientOverride] - Per-session API client (HTTP mode); falls back to default (stdio mode)
 */
function setupTools(server, apiClientOverride) {
  const apiClient = apiClientOverride || defaultApiClient;

  if (process.env.NODE_ENV === 'development') {
    console.error(`Setting up MCP tools (${bdiToolDefinitions.length} BDI tools, ${appToolDefinitions.length} cards)`);
  }

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    return { tools: allToolDefinitions };
  });

  server.setRequestHandler(ListResourcesRequestSchema, async () => {
    return { resources: listAppResources() };
  });

  server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    const result = readAppResource(request.params.uri);
    if (!result) throw new Error(`Unknown resource: ${request.params.uri}`);
    return result;
  });

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;

    if (process.env.NODE_ENV === 'development') {
      console.error(`Calling tool: ${name}`);
    }

    if (!bdiToolNames.has(name) && !appToolNames.has(name)) {
      return {
        isError: true,
        content: [{
          type: 'text',
          text: `Unknown tool: ${name}. v0.9.0 ships 15 BDI tools. Run get_started to see them, or check ../docs/MIGRATION_v0.9.md for the legacy → BDI mapping.`,
        }],
      };
    }

    try {
      return appToolNames.has(name)
        ? await appToolHandler(name, args, apiClient)
        : await bdiToolHandler(name, args, apiClient);
    } catch (err) {
      if (process.env.NODE_ENV === 'development') {
        console.error(`Tool ${name} threw:`, err);
      }
      return {
        isError: true,
        content: [{
          type: 'text',
          text: `Tool ${name} failed: ${err.message || String(err)}`,
        }],
      };
    }
  });
}

module.exports = { setupTools };
