const EXPLICIT_NOTIFY_MARKER_PATTERN = /\[\s*(?:NOTIFY_WEB|CALLBACK_GEMINI)\s*\]/i;

function hasExplicitNotifyMarker(text) {
  return EXPLICIT_NOTIFY_MARKER_PATTERN.test(String(text ?? ''));
}

function isMcpDispatchedUserMessage(userMessage) {
  if (!userMessage || typeof userMessage !== 'object') return false;
  if (userMessage.createdBy === 'agent' && userMessage.creationSource === 'mcp') return true;
  if (String(userMessage.creationSource || '').toLowerCase() === 'mcp') return true;
  const messageId = String(userMessage.messageId || userMessage.id || '');
  return messageId.startsWith('message:mcp:');
}

export {
  EXPLICIT_NOTIFY_MARKER_PATTERN,
  hasExplicitNotifyMarker,
  isMcpDispatchedUserMessage
};
