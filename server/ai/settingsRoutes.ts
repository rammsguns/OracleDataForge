import type { Express, RequestHandler, ErrorRequestHandler } from 'express';
import { AiSettingsConflict, AiSettingsStore, parseSettingsChange } from './settings.ts';
import type { AiConfig } from './config.ts';
import { StrataClient } from './strata.ts';

export function registerAiSettingsRoutes(app: Express, getStore: () => AiSettingsStore | undefined, createClient: (config: AiConfig) => StrataClient) {
  // Parser errors can contain the submitted body; keep API keys out of the global error log.
  const redactParserError: ErrorRequestHandler = (error, _req, res, next) => {
    if (['entity.parse.failed', 'entity.too.large'].includes(error?.type)) {
      res.status(error.type === 'entity.too.large' ? 413 : 400).json({ error: 'Invalid AI settings request.' });
      return;
    }
    next(error);
  };
  app.use('/api/ai/settings', redactParserError);
  const administrator: RequestHandler = (_req, res, next) => {
    if (res.locals.role !== 'Administrator') { res.status(403).json({ error: 'Only an Administrator can configure AI settings.' }); return; }
    res.set('Cache-Control', 'no-store');
    next();
  };
  app.get('/api/ai/settings', administrator, (_req, res) => {
    const store = getStore();
    if (!store) { res.status(503).json({ error: 'AI settings are unavailable. Check the backend AI configuration and encryption key.' }); return; }
    res.json(store.snapshot());
  });
  app.put('/api/ai/settings', administrator, (req, res) => {
    const store = getStore();
    if (!store) { res.status(503).json({ error: 'AI settings are unavailable. Check the backend AI configuration and encryption key.' }); return; }
    try { res.json(store.save(parseSettingsChange(req.body))); }
    catch (error) { res.status(error instanceof AiSettingsConflict ? 409 : 400).json({ error: (error as Error).message }); }
  });
  app.post('/api/ai/settings/models', administrator, async (req, res) => {
    const store = getStore();
    if (!store) { res.status(503).json({ error: 'AI settings are unavailable.' }); return; }
    let candidate: AiConfig;
    try { candidate = store.preview(parseSettingsChange(req.body)); }
    catch (error) { res.status(error instanceof AiSettingsConflict ? 409 : 400).json({ error: (error as Error).message }); return; }
    const abort = new AbortController();
    res.on('close', () => { if (!res.writableFinished) abort.abort(); });
    try {
      const models = await createClient(candidate).listModels(AbortSignal.any([abort.signal, AbortSignal.timeout(10000)]));
      res.json({ models, detail: models.length ? 'Connected to Strata. Select a model, then save settings.' : 'Strata did not advertise any models. Load a model in Strata and retry.' });
    } catch {
      if (!abort.signal.aborted) res.status(502).json({ error: 'Cannot discover models from Strata. Check the API URL, API key, and that a model is loaded.' });
    }
  });
}
