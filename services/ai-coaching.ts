import { cachedFeedback, saveFeedback, getPremiumIdentity, premiumHeaders, requestPremium, newOperationId, type PremiumContext } from '@/services/pro-access';
import { parsePartialJson } from 'ai';

// NOTE: uses the global fetch (Expo's WinterCG fetch on SDK 57+), which both
// streams response bodies and resolves relative URLs against the dev server.
// `expo/fetch` resolves relative URLs against file:/// and would 404 here.
import type {
  AiCoachingBreakdown,
  PartialAiCoachingBreakdown,
} from '@/types/ai-coaching';
import type { SessionResult } from '@/types/session';
import { buildSpeechCoachStats } from './coach-stats';

export { buildSpeechCoachStats, summarizeWords } from './coach-stats';

function isCoachingBreakdown(value: unknown): value is AiCoachingBreakdown {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<AiCoachingBreakdown>;
  return (
    typeof candidate.summary === 'string' &&
    Array.isArray(candidate.tips) &&
    candidate.tips.length === 3 &&
    candidate.tips.every(
      (tip) =>
        !!tip &&
        typeof tip.title === 'string' &&
        typeof tip.guidance === 'string' &&
        typeof tip.evidence === 'string',
    )
  );
}

function toPartialBreakdown(value: unknown): PartialAiCoachingBreakdown | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const candidate = value as Record<string, unknown>;
  const partial: PartialAiCoachingBreakdown = {};

  if (typeof candidate.summary === 'string') partial.summary = candidate.summary;
  if (Array.isArray(candidate.tips)) {
    partial.tips = candidate.tips.map((tip) => {
      if (!tip || typeof tip !== 'object') return undefined;
      const t = tip as Record<string, unknown>;
      return {
        title: typeof t.title === 'string' ? t.title : undefined,
        guidance: typeof t.guidance === 'string' ? t.guidance : undefined,
        evidence: typeof t.evidence === 'string' ? t.evidence : undefined,
      };
    });
  }

  return partial.summary !== undefined || partial.tips !== undefined ? partial : null;
}

export async function requestAiCoaching(
  result: SessionResult,
  signal?: AbortSignal,
  onPartial?: (partial: PartialAiCoachingBreakdown) => void,
  context: PremiumContext = result.premiumContext ?? { sessionKey: newOperationId() },
): Promise<AiCoachingBreakdown> {
  const owner = getPremiumIdentity();
  const cacheKey = `coach/${context.sessionKey}/${result.source}`;
  const saved = cachedFeedback<AiCoachingBreakdown>(cacheKey);
  if (saved) return saved;
  const response = await requestPremium('/api/speech-coach', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...premiumHeaders(`${context.sessionKey}:${result.source}`, context) },
    body: JSON.stringify({ stats: buildSpeechCoachStats(result) }),
  }, signal);

  if (!response.ok) {
    const payload: unknown = await response.json().catch(() => null);
    const message =
      payload &&
      typeof payload === 'object' &&
      'error' in payload &&
      typeof payload.error === 'string'
        ? payload.error
        : 'AI coaching is unavailable right now.';
    throw new Error(message);
  }

  if (!response.body) {
    throw new Error('AI coaching is unavailable right now.');
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let accumulated = '';

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      accumulated += decoder.decode(value, { stream: true });

      if (onPartial) {
        const { value: parsed } = await parsePartialJson(accumulated);
        const partial = toPartialBreakdown(parsed);
        if (partial) onPartial(partial);
      }
    }
  } finally {
    reader.releaseLock();
  }

  accumulated += decoder.decode();

  const payload: unknown = await parsePartialJson(accumulated).then(
    ({ value, state }) =>
      state === 'successful-parse' || state === 'repaired-parse' ? value : null,
  );

  if (!isCoachingBreakdown(payload)) {
    throw new Error('The coaching response was incomplete.');
  }

  if (owner !== getPremiumIdentity()) throw new Error('Your account changed. Please try again.');
  saveFeedback(cacheKey, payload);
  return payload;
}
