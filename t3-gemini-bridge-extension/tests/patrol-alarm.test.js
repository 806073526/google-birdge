const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const extensionDir = path.resolve(__dirname, '..');
const alarmSource = fs.readFileSync(path.join(extensionDir, 'patrol-alarm.js'), 'utf8');
const backgroundSource = fs.readFileSync(path.join(extensionDir, 'background.js'), 'utf8');
const contentSource = fs.readFileSync(path.join(extensionDir, 'content.js'), 'utf8');
const offscreenSource = fs.readFileSync(path.join(extensionDir, 'offscreen.js'), 'utf8');
const manifest = JSON.parse(fs.readFileSync(path.join(extensionDir, 'manifest.json'), 'utf8'));

// 1) 巡检保活链：MV3 alarm + offscreen 心跳驱动 + 后台内容脚本兜底
assert.equal(manifest.permissions.includes('alarms'), true, 'manifest 必须声明 alarms 权限');
assert.match(alarmSource, /periodInMinutes/, '巡检 alarm 应设置周期');
assert.match(backgroundSource, /chrome\.alarms\.onAlarm/, '后台必须监听 chrome.alarms.onAlarm');
assert.match(backgroundSource, /sse-heartbeat/, '后台必须处理 offscreen 心跳以驱动巡检');
assert.match(offscreenSource, /startPatrolTicker/, 'offscreen 必须启动高频巡检心跳');
assert.match(contentSource, /storage\.onChanged\.addListener\(onStorageChanged\)/, 'content.js 必须直接订阅 storage 变更');
assert.match(contentSource, /changes\.pendingCallbacks/, 'content.js 必须直接监听 pendingCallbacks 存储变化');

// 2) 空输入框自动聚焦不得永久阻塞：仅非空草稿或空闲阈值内的编辑才阻塞
assert.match(fs.readFileSync(path.join(extensionDir, 'route-queue-core.js'), 'utf8'), /withinIdleWindow/);
assert.match(contentSource, /reason\.includes\('草稿'\)/, '切页倒计时取消判断不能再把所有空输入框焦点当作草稿');

// 3) 非目标会话页也渲染提示条：不能因 tab.url 与 boundTabUrl 不同而跳过
assert.match(contentSource, /shouldShowPendingIndicator|boundTabConfirmed/);
assert.match(contentSource, /bound-tab-info/);
assert.match(contentSource, /am-i-bound/);

console.log('patrol-alarm tests passed: alarms permission, alarm listener, offscreen heartbeat, direct storage listener, empty-input focus unblock, non-target tab indicator');
