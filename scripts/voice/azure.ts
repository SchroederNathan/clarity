import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseAssessmentResponse, utf8ToBase64 } from '@/services/azure-assessment';
import type { AssessChunk } from './pipeline';

export function azureConfig() {
  const key = process.env.AZURE_SPEECH_KEY;
  const region = process.env.AZURE_SPEECH_REGION;
  if (!key || !region || !/^[a-z0-9-]+$/.test(region)) {
    throw new Error('--azure requires AZURE_SPEECH_KEY and AZURE_SPEECH_REGION in the local environment');
  }
  return { key, region, cache: join('output/voice-eval/azure-cache', region) };
}

// This optional developer-only adapter uses a separate Speech resource.
// No application accounts or Convex operations are created. Offline replay
// reads only the saved responses, even when credentials are available.
export function azureAssessor(
  directory: string,
  config?: ReturnType<typeof azureConfig>,
  send: (url: URL, options: RequestInit) => Promise<Response> = fetch,
): AssessChunk {
  return async (wav, reference, locale) => {
    const params = {
      ReferenceText: reference, GradingSystem: 'HundredMark', Granularity: 'Phoneme',
      PhonemeAlphabet: 'IPA', NBestPhonemeCount: 5, Dimension: 'Comprehensive',
      EnableMiscue: true, EnableProsodyAssessment: locale === 'en-US',
    };
    const encoded = utf8ToBase64(JSON.stringify(params));
    const id = createHash('sha256').update(JSON.stringify([locale, encoded])).update(wav).digest('hex');
    const file = join(directory, id + '.json');
    if (existsSync(file)) return JSON.parse(readFileSync(file, 'utf8'));
    if (!config) throw new Error('No saved Azure response for this audio slice and reference');
    const cached = join(config.cache, id + '.json');
    if (existsSync(cached)) {
      const response = readFileSync(cached, 'utf8');
      mkdirSync(directory, { recursive: true });
      writeFileSync(file, response);
      return JSON.parse(response);
    }
    const url = new URL(`https://${config.region}.stt.speech.microsoft.com/speech/recognition/conversation/cognitiveservices/v1`);
    url.searchParams.set('language', locale);
    url.searchParams.set('format', 'detailed');
    const response = await send(url, {
      method: 'POST', body: new Uint8Array(wav), signal: AbortSignal.timeout(30_000),
      headers: {
        'Ocp-Apim-Subscription-Key': config.key, 'Content-Type': 'audio/wav',
        'Pronunciation-Assessment': encoded,
      },
    });
    if (!response.ok) throw new Error(`Azure assessment failed (HTTP ${response.status})`);
    const data = await response.json();
    if (!parseAssessmentResponse(data)?.words.length) throw new Error('Azure returned no word assessment');
    mkdirSync(directory, { recursive: true });
    mkdirSync(config.cache, { recursive: true });
    writeFileSync(cached, JSON.stringify(data));
    writeFileSync(file, JSON.stringify(data));
    return data;
  };
}
