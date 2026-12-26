(function initAutoContinueRules(root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.T3AutoContinueRules = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function createAutoContinueRules() {
  const TAIL_CHARS = 260;

  function normalizeText(value) {
    return String(value ?? '')
      .replace(/[\uFEFF\u200B-\u200F\u2060-\u206F]/g, '')
      .replace(/\u00a0/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function escapeRegExp(value) {
    return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  function extractTail(text, maxChars = TAIL_CHARS) {
    const normalized = normalizeText(text);
    if (normalized.length <= maxChars) return normalized;
    return normalized.slice(-maxChars);
  }

  const DECISION_PATTERNS = [
    /(?:要不要|需不需要|想不想|愿不愿意|是否要|是否想|是否应该|是否|要我|需要我|想让我)(?:我|让我)?\s*(?:继续|接着|继续执行|继续处理|继续下去)/,
    /(?:要不要|需不需要|想不想|愿不愿意|是否要|是否想|是否应该|是否|要我|需要我|想让我)(?:我|让我)?\s*(?:再)?\s*(?:试|重试|重新尝试)/,
    /(?:你|您)(?:想|要|打算|希望|准备)(?:我|让我)?\s*.{0,8}?(?:继续|接着)/,
    /(?:你|您)?(?:来)?(?:选|选择|挑选)(?:择)?\s*(?:方案|选项|哪一个|哪个)?\s*.{0,25}?(?:还是|或者|或)\s*.{0,25}?(?:方案|选项|[A-Za-z0-9一二三四五六七八九十])/,
    /(?:方案|选项)\s*[A-Za-z0-9一二三四五六七八九十]+\s*(?:还是|或者|或|vs\.?)\s*(?:方案|选项)?\s*[A-Za-z0-9一二三四五六七八九十]+/i,
    /(?:继续|continue)\s*[」』】"'”’]?\s*(?:还是|或|或者|or)\s*[「『【"'“‘]?\s*(?:停止|取消|结束|暂停|stop|cancel|pause|end)/i,
    /(?:继续|接着).{0,4}(?:吗|么|呢)\s*[？?]?/,
    /(?:可以|能|能否|可否)继续.{0,4}(?:吗|么|[？?])/,
    /请你?选择|请选择(?:以下|下列|一个)?(?:方案|选项)|(?:由你决定|你来决定|你决定)/,
    /\b(?:would you like|do you want|want me to|shall i|should i|should we|shall we|may i|can i|do you wish)\b.{0,40}\b(?:continue|proceed|resume|keep going)\b/i,
    /\b(?:let me know|tell me)\b.{0,40}\b(?:if|whether)\b.{0,30}\b(?:want|would like|need|should|to)\b.{0,25}\b(?:continue|proceed|resume)\b/i,
    /\b(?:continue|proceed|resume)\s*\?/i,
    /\b(?:choose|pick|select|which)\b.{0,40}\b(?:option|plan|choice)\b/i,
    /\b(?:option|plan)\s*[a-z0-9]+\s*(?:or|vs\.?)\s*(?:option|plan)?\s*[a-z0-9]+\b/i
  ];

  const ZH_EXPLICIT_PROMPT = /(?:请|麻烦)?(?:直接|手动)?(?:回复|发送|输入|键入|说|告诉我)(?:我)?\s*[：:，,、\s]*[「『【"'“”‘’]?\s*(?:继续|continue)/i;
  const EN_EXPLICIT_PROMPT = /\b(?:please\s+)?(?:directly\s+)?(?:reply|type|send|say|enter|respond(?:\s+with)?|answer(?:\s+with)?)\s*(?:with|:|,|-)?\s*["'“]?\s*(?:continue|proceed|resume)\b/i;

  const ZH_LIMIT = /(?:达到|超出|超过|触及|到达|用尽|用完|耗尽|用满|已达|已超出|已超过|已触及).{0,35}(?:上限|限制|步数|工具调用|调用次数|轮次|配额|额度|最大次数|最大步数|最大轮次)|(?:本轮|本次|当前|这一轮|这轮)?\s*(?:工具调用(?:次数|上限|限制|配额)?|调用次数|步数|轮次|配额|额度|迭代次数|工具次数)\s*(?:已|已经)?\s*(?:用尽|用完|耗尽|用满|达上限|达到上限|触及上限|超限|达到最大)/;
  const EN_LIMIT = /\b(?:reached|hit|exceed(?:ed)?|approached|touching)\b.{0,40}\b(?:limit|maximum|max|cap|quota|step(?:s)?|tool calls?|tool limit|step limit|budget)\b/i;
  const EN_LIMIT_REVERSE = /\b(?:step|tool call|iteration|turn|usage)\s+(?:limit|cap|quota)\b.{0,20}\b(?:reached|hit|exceeded)\b/i;

  const SERVICE_OUTAGE_PATTERN = /(?:^|[^\d])502(?:[^\d]|$)|bad\s*gateway|隧道|frp[c]?|进程挂了|服务端离线|服务未启动|连接超时|connection\s*(?:refused|reset|timed?\s*out)/i;
  const TOOL_DETACH_PATTERN = /not[\s_-]*found|not[\s_-]*registered|unregistered|未注册|没有挂载|未挂载|没有带.{0,12}(?:本地|桥接|工具|访问权限|Local|@)|未带.{0,12}(?:本地|桥接|工具|Local|@)|缺少权限|没有权限|无权限|没有访问权限|未授权|未连接|没有连接|连接器[^。！？]{0,16}(?:没有|未|不)|工具列表里已经没有|工具列表[^。！？]{0,16}(?:没有|找不到|缺少)|脱绑|找不到工具|无法找到工具|缺少工具|工具不可用|工具不存在/i;
  const TOOL_REATTACH_ACTION = '再试一次，继续完成任务';
  const CONTINUE_ACTION = '继续';

  function compactKey(value) {
    return normalizeText(value).toLowerCase().replace(/[\s_-]+/g, '');
  }

  function hasAtToolMention(text, toolName) {
    const normalized = normalizeText(text);
    if (!normalized) return false;
    const candidates = ['Local Windows Dev Mcp', toolName];
    const seen = new Set();
    for (const rawCandidate of candidates) {
      const cleanName = normalizeText(rawCandidate).replace(/^@+/, '').trim();
      if (!cleanName) continue;
      const key = cleanName.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      const tokens = cleanName.split(/\s+/).filter(Boolean);
      if (tokens.length === 0) continue;
      const body = tokens.map(escapeRegExp).join('\\s+');
      const pattern = new RegExp(`@\\s*${body}(?=$|[^A-Za-z0-9_])`, 'i');
      if (pattern.test(normalized)) return true;
    }
    return false;
  }

  function hasToolIdentity(text, toolName) {
    const normalized = normalizeText(text).toLowerCase();
    const compact = compactKey(text);
    const customName = normalizeText(toolName).toLowerCase();
    const identities = [
      'Local Windows Dev Mcp',
      '本机开发 MCP',
      'custom_mcp',
      customName
    ];
    for (const identity of identities) {
      const name = normalizeText(identity).toLowerCase();
      if (!name) continue;
      if (normalized.includes(name)) return true;
      const compactName = compactKey(name);
      if (compactName && compact.includes(compactName)) return true;
      if (name === 'custom_mcp') {
        const withoutSeparator = compactKey(name);
        if (normalized.includes('custommcp') || compact.includes(withoutSeparator)) return true;
      }
    }
    return false;
  }

  function hasToolDetachmentSignal(text) {
    return TOOL_DETACH_PATTERN.test(normalizeText(text));
  }

  function hasServiceOutageSignal(text) {
    return SERVICE_OUTAGE_PATTERN.test(normalizeText(text));
  }

  function hasProtocolMarker(text) {
    return /\[AUTO-CONTINUE\]/i.test(normalizeText(text));
  }

  function hasDecisionQuestion(text) {
    const value = normalizeText(text);
    return DECISION_PATTERNS.some((pattern) => pattern.test(value));
  }

  function hasExplicitContinuePrompt(text) {
    const value = normalizeText(text);
    return ZH_EXPLICIT_PROMPT.test(value) || EN_EXPLICIT_PROMPT.test(value);
  }

  function hasImperativeContinueInLimitContext(text) {
    const value = normalizeText(text);
    const hasLimit = hasStepOrToolLimit(value);
    if (!hasLimit) return false;
    const imperative = /(?:^|[。！!，,；;\s])(?:请|麻烦)?(?:直接)?\s*(?:继续|接着执行|接着处理|继续执行)/;
    if (!imperative.test(value)) return false;
    if (hasDecisionQuestion(value)) return false;
    if (/(?:如果|若|想|要|需要|可以|可|是否|要不要).{0,6}(?:继续|接着)/.test(value)) return false;
    return true;
  }

  function hasStepOrToolLimit(text) {
    const value = normalizeText(text);
    return ZH_LIMIT.test(value) || EN_LIMIT.test(value) || EN_LIMIT_REVERSE.test(value);
  }

  function hasLimitContinueCue(text) {
    const value = normalizeText(text);
    if (hasExplicitContinuePrompt(value)) return true;
    if (/(?:请|麻烦)(?:直接)?\s*[「『"“]?\s*(?:继续|接着|恢复|continue|proceed|resume)\b/i.test(value)) return true;
    if (/(?:只需|只要|可以|可)\s*[：:，,\s]*(?:直接)?\s*[「『"“]?\s*(?:回复|发送|输入|键入)?\s*[「『"“]?\s*(?:继续|continue)\b/i.test(value)) return true;
    if (/\bplease\s+(?:continue|proceed|resume)\b/i.test(value)) return true;
    return false;
  }

  function evaluateAutoContinueTail(text, options = {}) {
    const normalized = normalizeText(text);
    const tail = extractTail(normalized, TAIL_CHARS);
    if (!normalized) {
      return { match: false, reason: 'empty', rule: '', scenario: '', actionText: '', tail };
    }
    if (hasProtocolMarker(normalized)) {
      return {
        match: true,
        reason: 'protocol-marker',
        rule: 'protocol-marker',
        scenario: 'A',
        actionText: CONTINUE_ACTION,
        tail
      };
    }
    const toolName = options.toolName || options.autoMentionToolName || '';
    if (hasAtToolMention(normalized, toolName)) {
      return {
        match: true,
        reason: 'mention-tool',
        rule: 'mention-tool',
        scenario: 'mention',
        actionText: CONTINUE_ACTION,
        tail
      };
    }
    if (hasDecisionQuestion(tail)) {
      return { match: false, reason: 'decision-question', rule: '', scenario: '', actionText: '', tail };
    }
    if (hasToolIdentity(tail, toolName) && hasToolDetachmentSignal(tail)) {
      if (hasServiceOutageSignal(normalized)) {
        return { match: false, reason: 'service-outage-excluded', rule: '', scenario: '', actionText: '', tail };
      }
      return {
        match: true,
        reason: 'tool-unbound-auto-reattach',
        rule: 'tool-unbound-auto-reattach',
        scenario: 'B',
        actionText: TOOL_REATTACH_ACTION,
        tail
      };
    }
    if (hasExplicitContinuePrompt(tail)) {
      return {
        match: true,
        reason: 'explicit-continue-instruction',
        rule: 'explicit-continue-instruction',
        scenario: 'A',
        actionText: CONTINUE_ACTION,
        tail
      };
    }
    const hasLimit = hasStepOrToolLimit(tail);
    if (hasLimit && hasImperativeContinueInLimitContext(tail)) {
      return {
        match: true,
        reason: 'step-or-tool-limit-imperative',
        rule: 'step-or-tool-limit-imperative',
        scenario: 'A',
        actionText: CONTINUE_ACTION,
        tail
      };
    }
    if (hasLimit && hasLimitContinueCue(tail)) {
      return {
        match: true,
        reason: 'step-or-tool-limit',
        rule: 'step-or-tool-limit',
        scenario: 'A',
        actionText: CONTINUE_ACTION,
        tail
      };
    }
    return {
      match: false,
      reason: hasLimit ? 'limit-without-continue-cue' : 'no-pause-pattern',
      rule: '',
      scenario: '',
      actionText: '',
      tail
    };
  }

  function createAssistantFingerprint(text) {
    const value = normalizeText(text);
    let hashA = 0x811c9dc5;
    let hashB = 0x9e3779b9;
    for (let i = 0; i < value.length; i += 1) {
      const code = value.charCodeAt(i);
      hashA = Math.imul(hashA ^ code, 16777619) >>> 0;
      hashB = Math.imul(hashB ^ code, 2246822519) >>> 0;
    }
    return `${value.length}:${hashA.toString(16)}:${hashB.toString(16)}`;
  }

  return {
    TAIL_CHARS,
    normalizeText,
    extractTail,
    hasAtToolMention,
    hasProtocolMarker,
    hasDecisionQuestion,
    hasExplicitContinuePrompt,
    hasImperativeContinueInLimitContext,
    hasStepOrToolLimit,
    hasToolIdentity,
    hasToolDetachmentSignal,
    hasServiceOutageSignal,
    evaluateAutoContinueTail,
    createAssistantFingerprint
  };
});
