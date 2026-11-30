import fs from 'node:fs';
import path from 'node:path';
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { normalizeStrataUrl, type AiConfig } from './config.ts';

interface SavedSettings { baseUrl: string; model: string; apiKey?: string }
export interface SettingsChange { baseUrl: string; model: string; apiKeyAction: 'keep' | 'replace' | 'clear'; apiKey?: string; revision: string }
export class AiSettingsConflict extends Error {}

export function parseSettingsChange(body: unknown): SettingsChange {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('AI settings are required.');
  const value = body as Record<string, unknown>;
  if (Object.keys(value).some(key => !['baseUrl', 'model', 'apiKeyAction', 'apiKey', 'revision'].includes(key))) throw new Error('Unsupported AI settings field.');
  if (typeof value.baseUrl !== 'string' || value.baseUrl.length > 500) throw new Error('Enter the Strata API URL.');
  if (typeof value.model !== 'string' || value.model.length > 200 || /[\x00-\x1f]/.test(value.model)) throw new Error('Invalid Strata model ID.');
  if (!['keep', 'replace', 'clear'].includes(String(value.apiKeyAction))) throw new Error('Choose how to update the API key.');
  if (typeof value.revision !== 'string' || value.revision.length > 100) throw new Error('Reload AI settings before saving.');
  if (value.apiKey !== undefined && (typeof value.apiKey !== 'string' || value.apiKey.length > 4096 || /[\x00-\x20\x7f-\x9f]/.test(value.apiKey))) throw new Error('The API key must be one token without whitespace.');
  if (value.apiKeyAction === 'replace' && !value.apiKey) throw new Error('Enter a new API key.');
  if (value.apiKeyAction !== 'replace' && value.apiKey) throw new Error('Choose Replace to provide a new API key.');
  return { baseUrl: normalizeStrataUrl(value.baseUrl), model: value.model.trim(), apiKeyAction: value.apiKeyAction as SettingsChange['apiKeyAction'], apiKey: value.apiKey as string | undefined, revision: value.revision };
}

/** Secrets never appear in snapshots. Disk writes complete before active configuration changes. */
export class AiSettingsStore {
  private saved?: SavedSettings;
  private revision = randomUUID();
  constructor(private filename: string, private key: Buffer | null, private defaults: AiConfig) {
    if (key && key.length !== 32) throw new Error('AI settings require a 32-byte encryption key.');
    try {
      const envelope = JSON.parse(fs.readFileSync(filename, 'utf8'));
      let decoded: unknown;
      if (envelope.version === 1 && envelope.encrypted === true && key) {
        const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(envelope.iv, 'base64'));
        decipher.setAAD(Buffer.from('OracleDataForge AI settings v1'));
        decipher.setAuthTag(Buffer.from(envelope.tag, 'base64'));
        decoded = JSON.parse(Buffer.concat([decipher.update(Buffer.from(envelope.data, 'base64')), decipher.final()]).toString('utf8'));
      } else if (envelope.version === 1 && envelope.encrypted === false) decoded = envelope.settings;
      else throw new Error('Unsupported AI settings file.');
      if (!decoded || typeof decoded !== 'object') throw new Error('Invalid AI settings.');
      const settings = decoded as SavedSettings;
      const change = parseSettingsChange({ ...settings, apiKey: undefined, apiKeyAction: 'keep', revision: '' });
      if (settings.apiKey !== undefined && (typeof settings.apiKey !== 'string' || settings.apiKey.length > 4096 || /[\x00-\x20\x7f-\x9f]/.test(settings.apiKey))) throw new Error('Invalid stored API key.');
      if (settings.apiKey && envelope.encrypted !== true) throw new Error('Plaintext API key storage is not supported.');
      this.saved = { baseUrl: change.baseUrl, model: change.model, ...(settings.apiKey !== undefined ? { apiKey: settings.apiKey } : {}) };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('Cannot read saved AI settings. Check the settings file and DATAFORGE_ENCRYPTION_KEY.');
    }
  }
  get hasSavedSettings(): boolean { return this.saved !== undefined; }
  current(): AiConfig { return { ...this.defaults, ...this.saved }; }
  snapshot() {
    const config = this.current();
    return { baseUrl: config.baseUrl, model: config.model, revision: this.revision,
      apiKeyConfigured: config.apiKey !== undefined ? !!config.apiKey : !!config.apiKeyFile,
      apiKeySource: config.apiKey !== undefined ? (config.apiKey ? 'saved' : 'none') : (config.apiKeyFile ? 'environment' : 'none'),
      canStoreApiKey: !!this.key };
  }
  preview(change: SettingsChange): AiConfig {
    if (change.revision !== this.revision) throw new AiSettingsConflict('AI settings changed in another session. Close and reopen settings before retrying.');
    return { ...this.current(), baseUrl: change.baseUrl, model: change.model,
      ...(change.apiKeyAction === 'replace' ? { apiKey: change.apiKey } : change.apiKeyAction === 'clear' ? { apiKey: '' } : {}) };
  }
  save(change: SettingsChange) {
    const next = this.preview(change);
    if (next.apiKey && !this.key) throw new Error('Set DATAFORGE_ENCRYPTION_KEY on the backend before saving an API key.');
    const settings: SavedSettings = { baseUrl: next.baseUrl, model: next.model, ...(next.apiKey !== undefined ? { apiKey: next.apiKey } : {}) };
    let envelope: unknown = { version: 1, encrypted: false, settings };
    if (this.key) {
      const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', this.key, iv);
      cipher.setAAD(Buffer.from('OracleDataForge AI settings v1'));
      const data = Buffer.concat([cipher.update(JSON.stringify(settings)), cipher.final()]);
      envelope = { version: 1, encrypted: true, iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64') };
    }
    const temporary = this.filename + '.' + randomUUID() + '.tmp';
    try {
      fs.mkdirSync(path.dirname(this.filename), { recursive: true });
      fs.writeFileSync(temporary, JSON.stringify(envelope), { mode: 0o600, flag: 'wx' });
      fs.renameSync(temporary, this.filename);
    } catch {
      try { fs.unlinkSync(temporary); } catch { /* No temporary file remains after a successful rename. */ }
      throw new Error('AI settings could not be saved. The previous settings are still active.');
    }
    this.saved = settings; this.revision = randomUUID();
    return this.snapshot();
  }
}
