import { getPendingCallbacks, getSettings } from './bridge-store.js';

export const PATROL_ALARM_NAME = 't3-bridge-patrol';
export const PATROL_HEARTBEAT_TYPE = 't3-patrol-tick';

export async function ensurePatrolAlarmFromStorage(createAlarm) {
  const pending = await getPendingCallbacks();
  if (!Array.isArray(pending) || pending.length === 0) {
    await createAlarm(PATROL_ALARM_NAME, null);
    return { scheduled: false };
  }
  const settings = await getSettings();
  const guard = settings.busyGuardSettings || {};
  const seconds = Math.min(60, Math.max(1, Math.round((guard.patrolIntervalMs || 10000) / 1000)));
  await createAlarm(PATROL_ALARM_NAME, { periodInMinutes: seconds / 60 });
  return { scheduled: true, periodSeconds: seconds };
}

export async function handlePatrolAlarm(alarm, runPatrol) {
  if (!alarm || alarm.name !== PATROL_ALARM_NAME) return { handled: false };
  await runPatrol();
  return { handled: true };
}
