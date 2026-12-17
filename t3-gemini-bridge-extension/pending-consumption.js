import './pending-consumption-core.js';

const api = globalThis.T3PendingConsumption;

export const MAX_CONSUMED_KEYS = api.MAX_CONSUMED_KEYS;
export const normalizeToolName = api.normalizeToolName;
export const applyMentionPrefix = api.applyMentionPrefix;
export const normalizeGeminiChatUrl = api.normalizeGeminiChatUrl;
export const isTargetChatMatch = api.isTargetChatMatch;
export const normalizeVisibleDraftText = api.normalizeVisibleDraftText;
export const hasBlockingDraftText = api.hasBlockingDraftText;
export const isLocalTestPending = api.isLocalTestPending;
export const pendingConsumeKeys = api.pendingConsumeKeys;
export const isConsumed = api.isConsumed;
export const addConsumedKeys = api.addConsumedKeys;
export const samePendingIdentity = api.samePendingIdentity;
export const isInFlight = api.isInFlight;
export const claimPendingCallback = api.claimPendingCallback;
export const finalizeStalePendingClaims = api.finalizeStalePendingClaims;
export const releasePendingClaim = api.releasePendingClaim;
export const consumePendingCallback = api.consumePendingCallback;
export const removeLocalTestPending = api.removeLocalTestPending;
