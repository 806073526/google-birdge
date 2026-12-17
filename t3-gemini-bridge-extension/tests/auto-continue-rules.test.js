const assert = require('node:assert/strict');
const rules = require('../auto-continue-rules.js');

const positiveCases = [
  {
    name: '真实历史话术：本轮工具调用次数已用尽 + 请回复继续',
    text: '已完成前半段目录盘点与依赖核对，剩余文件修改与验证步骤尚未执行。本轮工具调用次数已用尽，请回复「继续」以接续执行剩余步骤。'
  },
  {
    name: '中文工具调用上限 + 请回复继续',
    text: '已达到工具调用上限（50 次），请回复「继续」继续执行任务。'
  },
  {
    name: '中文最大步数限制 + 请发送继续',
    text: '本次已达到最大步数限制，请发送“继续”以继续。'
  },
  {
    name: '中文触及步数上限 + 请输入继续',
    text: '已触及步数上限。请输入继续继续处理。'
  },
  {
    name: '中文超出工具调用限制 + 回复继续',
    text: '超出工具调用限制，回复「继续」即可继续处理。'
  },
  {
    name: '中文已达到步数限制 + 请继续',
    text: '已达到步数限制，请继续。'
  },
  {
    name: '英文工具调用上限 + Reply continue',
    text: 'You have reached the tool call limit. Reply "continue" to proceed.'
  },
  {
    name: '英文步数上限 + Type continue',
    text: 'Step limit reached. Please type continue to resume.'
  },
  {
    name: '协议标记',
    text: '任务暂停，等待续接。[AUTO-CONTINUE]'
  },
  {
    name: '长文本尾部 260 字命中',
    text: `${'前置历史内容。'.repeat(120)} 已达到工具调用上限，请回复「继续」。`
  }
];

const negativeCases = [
  {
    name: '普通询问：要不要我继续',
    text: '已完成分析。要不要我继续深入说明？'
  },
  {
    name: '普通询问：是否继续',
    text: '目前还有两个方案，是否继续由你决定。'
  },
  {
    name: '普通询问：方案选择',
    text: '你可以选择方案1还是方案2，请告诉我。'
  },
  {
    name: '普通提到继续',
    text: '如果想继续，请随时告诉我。'
  },
  {
    name: '上限说明但无法继续，无用户续接指令',
    text: '已达到工具调用上限，无法继续。'
  },
  {
    name: '上限说明但仅报告暂停',
    text: '已达到工具调用上限，任务已暂停。'
  },
  {
    name: '英文询问用户是否继续',
    text: 'Do you want me to continue with the next step?'
  },
  {
    name: '英文询问 Would you like me to continue',
    text: 'Would you like me to continue?'
  },
  {
    name: '英文 Let me know if you want to continue',
    text: 'Let me know if you want to continue.'
  },
  {
    name: '英文上限 + 询问 Should I continue',
    text: 'You have reached the limit. Should I continue?'
  },
  {
    name: '英文仅提到历史达到上限',
    text: 'Reached the limit earlier, but the task finished normally.'
  },
  {
    name: '请回复我以确认是否继续',
    text: '请回复我以确认是否继续。'
  },
  {
    name: '继续或停止二选一',
    text: '已达到工具调用上限，请回复「继续」还是「停止」？'
  },
  {
    name: '普通提到工具调用与步数限制',
    text: '本次对话讨论了步数限制与工具调用限制。'
  },
  {
    name: '提示语在尾部 260 字之外',
    text: `请回复继续。${'后续补充材料。'.repeat(120)}`
  }
];

for (const testCase of positiveCases) {
  const result = rules.evaluateAutoContinueTail(testCase.text);
  assert.equal(result.match, true, `应命中：${testCase.name} -> ${JSON.stringify(result)}`);
}

for (const testCase of negativeCases) {
  const result = rules.evaluateAutoContinueTail(testCase.text);
  assert.equal(result.match, false, `不应命中：${testCase.name} -> ${JSON.stringify(result)}`);
}

// 场景 B：会话压缩后工具脱绑自动重挂
const toolName = 'Local Windows Dev Mcp';
const scenarioBPositive = [
  {
    name: '英文 Local Windows Dev Mcp not-found',
    text: '当前会话中 Local Windows Dev Mcp 工具状态为 not-found，无法继续调用。'
  },
  {
    name: '中文 本机开发 MCP 未注册',
    text: '本机开发 MCP 未注册，暂时无法读取项目文件。'
  },
  {
    name: '中文 custom_mcp 没有挂载',
    text: '上下文压缩后 custom_mcp 没有挂载，需要重新挂载工具。'
  },
  {
    name: '中文 工具列表里已经没有 Local Windows Dev Mcp',
    text: '工具列表里已经没有 Local Windows Dev Mcp 了，请重新绑定。'
  },
  {
    name: '中文 脱绑',
    text: '压缩后本机开发 MCP 被脱绑，当前无法调用本机工具。'
  },
  {
    name: '英文 custom_mcp not registered',
    text: 'custom_mcp is not registered after context compression.'
  },
  {
    name: '末 260 字内才出现脱绑特征',
    text: `${'前文。'.repeat(300)} Local Windows Dev Mcp 未注册，找不到工具。`
  },
  {
    name: '真实原话：本轮对话没有带本地开发桥接权限，下一句带 @Local Windows Dev Mcp 触发',
    text: '可以，我们就按「本地完整模拟验证通过 → 再更新线上服务端 → 再验证线上」的节奏来。\n\n本轮对话没有带本地开发桥接权限，你下一句带一下 @Local Windows Dev Mcp 触发即可，我直接帮你把本地模拟服务端 + 隔离客户端一键建好并拉起来。另外，如果有 2~3 个你在正式云控里确认已经维护了脚本的禅道任务号或 BUG 号，也可以顺便发给我。'
  },
  {
    name: '没有带权限 + 工具名',
    text: '当前会话没有带 Local Windows Dev Mcp，暂时读不到项目文件。'
  },
  {
    name: '未授权 + 工具名',
    text: '本机开发 MCP 未授权，请重新连接。'
  },
  {
    name: '连接器未连接 + 工具名',
    text: 'Local Windows Dev Mcp 连接器未连接，无法调用。'
  }
];

for (const testCase of scenarioBPositive) {
  const result = rules.evaluateAutoContinueTail(testCase.text, { toolName });
  assert.equal(result.match, true, `场景B应命中：${testCase.name} -> ${JSON.stringify(result)}`);
  assert.equal(result.scenario, 'B', `场景B应标记为 B：${testCase.name}`);
  assert.equal(result.actionText, '再试一次，继续完成任务');
}

const scenarioBNegative = [
  {
    name: '包含 502 / Bad Gateway / 隧道 / frpc %s / 进程挂了 等故障词',
    text: 'Local Windows Dev Mcp not-found：请求返回 502 Bad Gateway，隧道 frpc 进程挂了。'
  },
  {
    name: 'frpc 进程挂了',
    text: '本机开发 MCP 未注册，检查发现 frpc 进程挂了。'
  },
  {
    name: '服务端离线但不是工具脱绑',
    text: 'Local Windows Dev Mcp 服务端离线，连接超时。'
  },
  {
    name: '提到工具名但没有脱绑特征',
    text: 'Local Windows Dev Mcp 工具看起来正常，可以继续调用。'
  },
  {
    name: '脱绑特征但无工具标识',
    text: '某个外部插件未注册，找不到工具。'
  },
  {
    name: '普通询问是否重试',
    text: 'Local Windows Dev Mcp not-found，要不要我再试一次继续？'
  },
  {
    name: '普通讨论：没有带工具但无重新挂载提示',
    text: '这一轮 Local Windows Dev Mcp 没有带权限，我们继续讨论方案吧。'
  }
];

for (const testCase of scenarioBNegative) {
  const result = rules.evaluateAutoContinueTail(testCase.text, { toolName });
  assert.equal(result.match, false, `场景B不应命中：${testCase.name} -> ${JSON.stringify(result)}`);
}

const customToolResult = rules.evaluateAutoContinueTail('自定义工具 custom_tool_xyz 未注册。', { toolName: 'custom_tool_xyz' });
assert.equal(customToolResult.match, true, '配置的 autoMentionToolName 也应作为脱绑识别标识');
assert.equal(customToolResult.scenario, 'B');

const fp1 = rules.createAssistantFingerprint('同一条助手回复 [AUTO-CONTINUE]');
const fp2 = rules.createAssistantFingerprint('同一条助手回复 [AUTO-CONTINUE]');
const fp3 = rules.createAssistantFingerprint('另一条助手回复 [AUTO-CONTINUE]');
assert.equal(fp1, fp2);
assert.notEqual(fp1, fp3);

console.log(`auto-continue rules passed: ${positiveCases.length} positive, ${negativeCases.length} negative, fingerprint dedupe`);
