const assert = require('node:assert/strict');
const { withMention } = require('../mention-prefix.js');

const tool = 'Local Windows Dev Mcp';

assert.equal(
  withMention(tool, '[T3回调][COMPLETED] 线程已完成'),
  '@Local Windows Dev Mcp [T3回调][COMPLETED] 线程已完成'
);
assert.equal(withMention(tool, '继续'), '@Local Windows Dev Mcp 继续');
assert.equal(
  withMention(tool, '@Local Windows Dev Mcp 继续'),
  '@Local Windows Dev Mcp 继续',
  '已有完整前缀时不重复添加'
);
assert.equal(
  withMention(tool, '@Local Windows Dev Mcp'),
  '@Local Windows Dev Mcp',
  '正文仅为已有前缀时保持不变'
);
assert.equal(withMention(tool, ' 继续'), '@Local Windows Dev Mcp 继续');
assert.equal(withMention('  Local   Windows Dev Mcp  ', '继续'), '@Local Windows Dev Mcp 继续');
assert.equal(withMention('@Local Windows Dev Mcp', '继续'), '@Local Windows Dev Mcp 继续');
assert.equal(withMention('', '继续'), '继续', '工具名为空时不加前缀');
assert.equal(withMention(tool, ''), '', '正文为空时保持为空');
assert.equal(
  withMention(tool, '@Local Windows Dev Mcp额外文字'),
  '@Local Windows Dev Mcp @Local Windows Dev Mcp额外文字',
  '仅名称相同但后面无空格分隔时不误判为已带前缀'
);

console.log('auto-mention prefix passed: T3 callback, continue, dedupe, empty tool, blank body');
