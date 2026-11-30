import { useEffect, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { Btn, Field, Modal, Spinner, inputCls } from './ui';

interface Settings {
  baseUrl: string; model: string; revision: string; apiKeyConfigured: boolean;
  apiKeySource: 'saved' | 'environment' | 'none'; canStoreApiKey: boolean;
}
export default function AiSettings({ onClose, onSaved }: { onClose: () => void; onSaved: () => void }) {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [baseUrl, setBaseUrl] = useState(''), [model, setModel] = useState('');
  const [apiKey, setApiKey] = useState(''), [keyAction, setKeyAction] = useState('keep');
  const [models, setModels] = useState<string[]>([]), [busy, setBusy] = useState(false);
  const [error, setError] = useState(''), [notice, setNotice] = useState('');
  const abort = useRef<AbortController | null>(null);
  useEffect(() => {
    const controller = new AbortController(); abort.current = controller;
    void fetch('/api/ai/settings', { signal: controller.signal, cache: 'no-store' }).then(async response => {
      const value = await response.json(); if (!response.ok) throw new Error(value.error ?? 'Cannot read AI settings.');
      if (!controller.signal.aborted) { setSettings(value); setBaseUrl(value.baseUrl); setModel(value.model); }
    }).catch(cause => { if (!controller.signal.aborted) setError((cause as Error).message); });
    return () => abort.current?.abort();
  }, []);
  const body = () => ({ baseUrl, model, revision: settings!.revision, apiKeyAction: keyAction, ...(keyAction === 'replace' ? { apiKey } : {}) });
  const request = async (url: string, method: string) => {
    abort.current?.abort(); const controller = new AbortController(); abort.current = controller;
    const response = await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body()), signal: controller.signal });
    const value = await response.json(); if (!response.ok) throw new Error(value.error ?? `HTTP ${response.status}`);
    return value;
  };
  const discover = async () => {
    setBusy(true); setError(''); setNotice(''); setModels([]);
    try {
      const result = await request('/api/ai/settings/models', 'POST');
      if (abort.current?.signal.aborted) return;
      const ids: string[] = result.models; setModels(ids);
      setModel(previous => ids.includes(previous) ? previous : ids.length === 1 ? ids[0] : '');
      setNotice(result.detail);
    } catch (cause) { if (!abort.current?.signal.aborted) setError((cause as Error).message); }
    finally { if (!abort.current?.signal.aborted) setBusy(false); }
  };
  const save = async () => {
    setBusy(true); setError('');
    try {
      await request('/api/ai/settings', 'PUT');
      if (!abort.current?.signal.aborted) { setApiKey(''); onSaved(); onClose(); }
    } catch (cause) { if (!abort.current?.signal.aborted) setError((cause as Error).message); }
    finally { if (!abort.current?.signal.aborted) setBusy(false); }
  };
  return <Modal title="AI Settings" width={560} onClose={() => { if (!busy) onClose(); }}>
    <div className="space-y-4">
      <p className="text-[12px] text-mute">Configure Strata Local for this workspace. Saved changes apply to new AI requests immediately.</p>
      {!settings && !error && <Spinner label="Loading AI settings…" />}
      {settings && <>
        <Field label="API URL" hint="Strata on localhost or a private LAN IP, ending in /v1. The address is reached from the DataForge backend.">
          <input aria-label="Strata API URL" type="url" className={inputCls} value={baseUrl} maxLength={500} disabled={busy} onChange={e => { setBaseUrl(e.target.value); setModels([]); setNotice(''); }} placeholder="http://127.0.0.1:8080/v1" />
        </Field>
        <Field label="API key" hint={settings.apiKeyConfigured ? `An API key is configured (${settings.apiKeySource === 'saved' ? 'encrypted settings' : 'backend environment'}). Its value is never returned to the browser.` : 'No API key is configured. Enter one if your Strata service requires authentication.'}>
          <select aria-label="API key action" className={inputCls} value={keyAction} disabled={busy} onChange={e => { setKeyAction(e.target.value); setApiKey(''); setModels([]); setNotice(''); }}>
            <option value="keep">Keep current API key</option><option value="replace">Set / replace API key</option><option value="clear">Use without an API key</option>
          </select>
        </Field>
        {keyAction === 'replace' && <Field label="New API key" hint={settings.canStoreApiKey ? 'Saved encrypted on the backend using the workspace encryption key.' : 'The backend needs DATAFORGE_ENCRYPTION_KEY before an API key can be saved.'}>
          <input aria-label="Strata API key" type="password" autoComplete="new-password" spellCheck={false} className={inputCls} value={apiKey} maxLength={4096} disabled={busy} onChange={e => { setApiKey(e.target.value); setModels([]); setNotice(''); }} />
        </Field>}
        <div className="flex flex-wrap gap-2 items-end">
          <div className="flex-1 min-w-44"><Field label="Model" hint="Load models from Strata, then select the model to use.">
            <select aria-label="Strata model" className={inputCls} value={model} disabled={busy} onChange={e => setModel(e.target.value)}>
              <option value="">Automatic (one loaded model)</option>
              {model && !models.includes(model) && <option value={model}>{model} (configured)</option>}
              {models.map(id => <option key={id} value={id}>{id}</option>)}
            </select>
          </Field></div>
          <Btn variant="outline" disabled={busy || !baseUrl.trim() || (keyAction === 'replace' && !apiKey)} onClick={() => void discover()}><RefreshCw size={12} />{busy ? 'Working…' : 'Test / Load models'}</Btn>
        </div>
        {notice && <p role="status" className="text-[12px] text-ok">{notice}</p>}
        <div className="flex justify-end gap-2 pt-1"><Btn disabled={busy} onClick={onClose}>Cancel</Btn><Btn variant="primary" disabled={busy || !baseUrl.trim() || (keyAction === 'replace' && (!apiKey || !settings.canStoreApiKey))} onClick={() => void save()}>Save settings</Btn></div>
      </>}
      {error && <p role="alert" className="text-[12px] text-err break-words">{error}</p>}
    </div>
  </Modal>;
}
