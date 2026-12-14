/** Optional human corpus. Fetch only these test-clean clips, then replay offline. */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { buildWavHeader } from '@/services/wav';

// Hugging Face row, LibriSpeech utterance ID, SHA-256 of UTF-8 transcript + WAV.
const clips = [
  [1, '6930-75918-0001', '3bb4c6630dccdd3260ba46d7295bdc81adaa91a4b4be49e1b34a440da02da09e'],
  [79, '1320-122617-0001', '97d4992cfc1de8362d3da7db109744d238d40cb26c0320dca69590321de1878d'],
  [310, '2094-142345-0002', 'f947bb6a32b800f1cdac0b4f0775e131de15383bcd16ded2b8e43a0a31d6eaac'],
  [613, '8463-294828-0035', '2dd028cd6ab2ed936010c0af43676a2bb78a432814623b4543dc5aa063855c6e'],
  [661, '7176-92135-0000', 'fbd11b29939de0179f43f8a9efb89b3c4c424a62945a105433e9c057156ff8ce'],
  [988, '8455-210777-0016', 'dcd25243672ce82e55739a340a3637dc8465029b54f51449515195f851bcb178'],
  [1281, '1221-135767-0001', '8c6ac4ace34e5f9fe1a180cd5dc5520cf70f9c265611162f02cbac19afcacd71'],
  [1530, '672-122797-0001', '3fbb83a602b0615d95e5bd823a0876b040e2238a102bd0611fa41220a816fd38'],
  [1808, '1188-133604-0037', '5d8d7c49762552f2fc37c66453f1b4a620bbdc503dabfdc208d13c284aa3f5cc'],
  [1858, '6829-68769-0000', '5b0282acb8bf95b5fa6765ca957d0b7bfed724693b86cc42f558c3fb2411af5f'],
] as const;

const dir = 'output/voice-eval/librispeech';
const path = `${dir}/manifest.json`;
const host = 'https://datasets-server.huggingface.co';
const digest = (text: string, wav: Uint8Array) => createHash('sha256').update(text).update(wav).digest('hex');

async function download(url: string, id: string) {
  const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`LibriSpeech ${id} download failed (HTTP ${response.status})`);
  return response;
}

mkdirSync(dir, { recursive: true });
const saved: unknown = await Bun.file(path).json().catch(() => []);
const manifest: { speaker: string; reference: string; file: string }[] = [];
for (const [offset, id, hash] of clips) {
  const file = `${id}.wav`;
  const target = `${dir}/${file}`;
  const speaker = 'reader' + id.split('-')[0];
  const cached = Array.isArray(saved) && saved.find(item => item?.file === file)?.reference;
  let reference = typeof cached === 'string' ? cached : '';
  if (!reference || !existsSync(target) || digest(reference, readFileSync(target)) !== hash) {
    if (!Bun.which('ffmpeg')) throw new Error('Install FFmpeg to decode LibriSpeech audio.');
    console.log(`Downloading ${id}`);
    const url = `${host}/rows?dataset=openslr%2Flibrispeech_asr&config=clean&split=test&offset=${offset}&length=1`;
    const response = await download(url, id);
    const row = (await response.json()).rows?.[0]?.row;
    const src = row?.audio?.[0]?.src;
    if (row?.id !== id || 'reader' + row.speaker_id !== speaker || typeof row.text !== 'string' ||
        !src?.startsWith(`${host}/cached-assets/openslr/librispeech_asr/`)) {
      throw new Error(`Expected LibriSpeech ${id} at test-clean row ${offset}. Check the dataset version.`);
    }
    reference = row.text;
    const audio = await download(src, id);
    const pcm = execFileSync('ffmpeg', [
      '-v', 'error', '-f', 'flac', '-i', 'pipe:0', '-ar', '16000', '-ac', '1', '-f', 's16le', 'pipe:1',
    ], { input: Buffer.from(await audio.arrayBuffer()), timeout: 30_000 });
    const header = buildWavHeader({ channels: 1, sampleRate: 16_000, bitsPerSample: 16 }, pcm.length);
    const wav = Buffer.concat([header, pcm]);
    if (digest(reference, wav) !== hash) throw new Error(`Audio or transcript changed for ${id}`);
    writeFileSync(target, wav);
  }
  manifest.push({ speaker, reference, file });
}

writeFileSync(`${dir}/ATTRIBUTION.txt`, `LibriSpeech ASR Corpus, test-clean (2015)
Vassil Panayotov, Guoguo Chen, Daniel Povey and Sanjeev Khudanpur
https://www.openslr.org/12/ • CC BY 4.0 https://creativecommons.org/licenses/by/4.0/
Mirror https://huggingface.co/datasets/openslr/librispeech_asr (clean/test)

Original normalized transcripts retained. FLAC converted to mono 16 kHz PCM16 WAV
with FFmpeg. The corpus provides no independent pronunciation error labels.

${clips.map(([row, id]) => `${id}.wav  row ${row}`).join('\n')}
`);
writeFileSync(path, JSON.stringify(manifest, null, 2) + '\n');
console.log(`Verified ${manifest.length} LibriSpeech recordings in ${path}`);
