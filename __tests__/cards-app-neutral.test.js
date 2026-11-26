/**
 * The cards must read right in any AI app that supports MCP Apps (Claude,
 * ChatGPT, VS Code, ...). They used to say "Ask Claude" and "Claude only
 * opens secure web addresses", which would be wrong in ChatGPT.
 * Spotted by hand-testing, 2026-11-26.
 */
const { listAppResources, readAppResource } = require('../src/apps');

// What a person can see or hear: the page without its HTML and JS comments.
function visibleText(html) {
  return html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:"'`])\/\/[^\n]*/g, '$1');
}

describe('cards name no particular AI app', () => {
  const cards = listAppResources();

  it('has cards to check', () => {
    expect(cards.length).toBeGreaterThanOrEqual(3);
  });

  it.each(cards.map((c) => [c.name, c.uri]))('"%s" never says Claude, ChatGPT or Copilot', (_name, uri) => {
    const text = visibleText(readAppResource(uri).contents[0].text);
    expect(text).not.toMatch(/\b(Claude|ChatGPT|Copilot)\b/);
  });

  it('the goals card offers "Ask in chat"', () => {
    const goals = cards.find((c) => c.uri.startsWith('ui://agentplanner/goal-health'));
    expect(readAppResource(goals.uri).contents[0].text).toContain('"Ask in chat"');
  });
});
