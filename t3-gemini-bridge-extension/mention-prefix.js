(function initMentionPrefix(root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.T3MentionPrefix = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function createMentionPrefix() {
  function normalize(value) {
    return String(value ?? '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
  }

  function withMention(toolName, bodyText) {
    const name = normalize(toolName).replace(/^@+/, '').trim();
    const body = String(bodyText ?? '').replace(/^\s+/, '');
    if (!name || !body) return body;
    const prefix = `@${name}`;
    const rest = body.slice(prefix.length);
    if (body.startsWith(prefix) && (!rest || /^\s/.test(rest))) return body;
    return `${prefix} ${body}`;
  }

  return { normalize, withMention };
});
