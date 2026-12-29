import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

export interface TtsSynthesisResult {
  audioBase64: string | null;
  format: 'wav';
  engine?: string;
  ttsUnavailable?: boolean;
  reason?: string;
}

export interface TtsProvider {
  id: string;
  synthesize(text: string, opts?: { voiceRegex?: string }): Promise<TtsSynthesisResult>;
}

/** Concatenate PCM data chunks of standard WAV buffers and fix RIFF/data sizes. */
export function concatWavBuffers(parts: Buffer[]): Buffer {
  if (!parts.length) return Buffer.alloc(0);
  if (parts.length === 1) return parts[0]!;

  interface ParsedWav { header: Buffer; data: Buffer; dataSizeOffset: number; riffSizeOffset: number }
  const parsed: ParsedWav[] = parts.map((buf) => {
    if (buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
      throw new Error('TTS provider returned non-WAV audio for multi-part concat');
    }
    let off = 12;
    let dataOffset = -1;
    let dataSize = 0;
    while (off + 8 <= buf.length) {
      const id = buf.toString('ascii', off, off + 4);
      const size = buf.readUInt32LE(off + 4);
      if (id === 'data') { dataOffset = off + 8; dataSize = size; break; }
      off += 8 + size + (size % 2);
    }
    if (dataOffset < 0) throw new Error('WAV buffer missing data chunk');
    const end = Math.min(buf.length, dataOffset + dataSize);
    return { header: buf.subarray(0, dataOffset), data: buf.subarray(dataOffset, end), dataSizeOffset: dataOffset - 4, riffSizeOffset: 4 };
  });

  const totalData = parsed.reduce((sum, p) => sum + p.data.length, 0);
  const header = Buffer.from(parsed[0]!.header);
  const out = Buffer.concat([header, ...parsed.map(p => p.data)]);
  out.writeUInt32LE(totalData, parsed[0]!.dataSizeOffset);
  out.writeUInt32LE(out.length - 8, parsed[0]!.riffSizeOffset);
  return out;
}

function splitTextChunks(text: string, maxChars: number): string[] {
  const clean = String(text || '').replace(/\r\n/g, '\n').trim();
  if (!clean) return [];
  if (clean.length <= maxChars) return [clean];
  const parts: string[] = [];
  let rest = clean;
  while (rest.length > maxChars) {
    let cut = Math.max(rest.lastIndexOf('\n', maxChars), rest.lastIndexOf('。', maxChars), rest.lastIndexOf('. ', maxChars), rest.lastIndexOf('，', maxChars));
    if (cut < Math.floor(maxChars * 0.4)) cut = maxChars;
    parts.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) parts.push(rest);
  return parts.filter(Boolean);
}

export class TtsRegistry {
  private readonly providers = new Map<string, TtsProvider>();
  private defaultProviderId?: string;
  constructor(private readonly maxChunkChars = 500) {}

  register(provider: TtsProvider, opts?: { makeDefault?: boolean }): void {
    if (!provider || typeof provider.id !== 'string' || !provider.id.trim() || typeof provider.synthesize !== 'function') {
      throw new Error('TtsProvider requires non-empty id and synthesize(text) function');
    }
    this.providers.set(provider.id.trim(), provider);
    if (!this.defaultProviderId || opts?.makeDefault === true) this.defaultProviderId = provider.id.trim();
  }

  unregister(id: string): void {
    this.providers.delete(id);
    if (this.defaultProviderId === id) {
      this.defaultProviderId = this.providers.keys().next().value ?? undefined;
    }
  }

  list(): Array<{ id: string; isDefault: boolean }> {
    return [...this.providers.keys()].map(id => ({ id, isDefault: id === this.defaultProviderId }));
  }

  getDefault(): TtsProvider | undefined {
    return this.defaultProviderId ? this.providers.get(this.defaultProviderId) : undefined;
  }

  hasProvider(): boolean {
    return this.providers.size > 0;
  }

  async synthesize(text: string, opts?: { voiceRegex?: string }): Promise<TtsSynthesisResult> {
    const provider = this.getDefault();
    if (!provider) return { audioBase64: null, format: 'wav', ttsUnavailable: true, reason: 'no_tts_provider_registered' };
    return synthesizeViaProvider(provider, text, opts?.voiceRegex, this.maxChunkChars);
  }
}

export async function synthesizeViaProvider(
  provider: TtsProvider,
  text: string,
  voiceRegex?: string,
  maxChunkChars = 500,
): Promise<TtsSynthesisResult> {
  const chunks = splitTextChunks(text, maxChunkChars);
  if (!chunks.length) return { audioBase64: null, format: 'wav', ttsUnavailable: true, reason: 'empty_text' };
  try {
    const bufs: Buffer[] = [];
    let engineName: string = provider.id;
    for (const chunk of chunks) {
      const r = await provider.synthesize(chunk, { voiceRegex });
      if (!r || !r.audioBase64) {
        return { audioBase64: null, format: 'wav', ttsUnavailable: true, reason: r?.reason || 'tts_provider_empty_audio', engine: engineName };
      }
      if (r.engine) engineName = r.engine;
      bufs.push(Buffer.from(r.audioBase64, 'base64'));
    }
    const merged = concatWavBuffers(bufs);
    return { audioBase64: merged.toString('base64'), format: 'wav', engine: engineName };
  } catch (err) {
    return { audioBase64: null, format: 'wav', ttsUnavailable: true, reason: String((err as Error)?.message || err).slice(0, 160), engine: provider.id };
  }
}

/** Built-in Windows SAPI provider implemented without 600-char silent truncation (chunked synth + WAV concat). */
export function createWindowsSapiTtsProvider(dataDir: string): TtsProvider {
  return {
    id: 'windows-sapi',
    async synthesize(text: string, opts?: { voiceRegex?: string }): Promise<TtsSynthesisResult> {
      const clean = String(text || '').trim();
      if (!clean || process.platform !== 'win32') {
        return { audioBase64: null, format: 'wav', ttsUnavailable: true, reason: 'non_windows_or_empty' };
      }
      const dir = path.join(dataDir, 'voice', 'tts');
      fs.mkdirSync(dir, { recursive: true });
      const outFile = path.join(dir, `tts_${Date.now()}_${crypto.randomBytes(3).toString('hex')}.wav`);
      // Escape single quotes for PowerShell single-quoted string
      const esc = clean.replace(/'/g, "''");
      const rxEsc = String(opts?.voiceRegex || 'Chinese|Huihui|Yaoyao|zh-CN').replace(/'/g, '');
      const ps = [
        '$ErrorActionPreference = "Stop"',
        '$v = New-Object -ComObject SAPI.SpVoice',
        `$rx = '${rxEsc}'`,
        '$vs = $v.GetVoices()',
        'foreach ($vo in $vs) { if ($vo.GetDescription() -match $rx) { $v.Voice = $vo; break } }',
        '$s = New-Object -ComObject SAPI.SpFileStream',
        `$s.Open('${outFile}', 3, $false)`,
        '$v.AudioOutputStream = $s',
        `$null = $v.Speak('${esc}')`,
        '$s.Close()',
      ].join('; ');
      return new Promise((resolve) => {
        const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
        let stderr = '';
        child.stderr?.on('data', (d) => { stderr += String(d); });
        const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* ignore */ } }, 30_000);
        const finish = (code: number | null) => {
          clearTimeout(timer);
          try {
            if (code === 0 && fs.existsSync(outFile) && fs.statSync(outFile).size > 44) {
              const b64 = fs.readFileSync(outFile).toString('base64');
              fs.rmSync(outFile, { force: true });
              resolve({ audioBase64: b64, format: 'wav', engine: 'sapi' });
              return;
            }
          } catch { /* ignore */ }
          try { fs.rmSync(outFile, { force: true }); } catch { /* ignore */ }
          resolve({ audioBase64: null, format: 'wav', ttsUnavailable: true, reason: (stderr || `sapi_exit_${code}`).slice(0, 160) });
        };
        child.once('error', () => finish(null));
        child.once('exit', (code) => finish(code));
      });
    },
  };
}
