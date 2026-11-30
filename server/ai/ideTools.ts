import { AI_IDE_FEATURES, canOpenAiFeature, isAiNavigationName, type AiIdeAction } from '../../src/utils/aiWorkspace.ts';
import { dbaModules } from '../../src/utils/dbaModules.ts';
import type { ToolDefinition } from './strata.ts';

export function ideTool(role: string): ToolDefinition {
  return { type: 'function', function: { name: 'open_ide_tool',
    description: 'Suggest opening a DataForge IDE feature. Returns a button for the user to click; does not open it automatically, run SQL, compile, kill sessions or apply changes. Uses this turn\'s pinned connection. Use objectName for object/table/routine tools, page for a DBA Manager section, and instance/sid/serial together to select a session.',
    parameters: { type: 'object', additionalProperties: false, required: ['feature'], properties: {
      feature: { type: 'string', enum: AI_IDE_FEATURES.filter(feature => canOpenAiFeature(feature.kind, role)).map(feature => feature.kind) },
      objectName: { type: 'string', pattern: '^[A-Za-z][A-Za-z0-9_$#]{0,127}$', description: 'Unqualified standard Oracle identifier on the selected schema; no owner prefix or quote delimiters. Use worksheet SQL for cross-schema or quoted identifiers.' },
      page: { type: 'string', enum: dbaModules.flatMap(module => module.pages.map(page => page.id)) },
      instance: { type: 'integer', minimum: 1 }, sid: { type: 'integer', minimum: 1 }, serial: { type: 'integer', minimum: 0 },
    } } } };
}

export function proposeIdeAction(args: Record<string, unknown>, role: string): AiIdeAction {
  if (Object.keys(args).some(key => !['feature', 'objectName', 'page', 'instance', 'sid', 'serial'].includes(key))) throw new Error('Unsupported IDE action field.');
  const feature = AI_IDE_FEATURES.find(feature => feature.kind === args.feature);
  if (!feature || !canOpenAiFeature(feature.kind, role)) throw new Error('This IDE feature is unavailable for your role.');
  const action: AiIdeAction = { kind: feature.kind, title: feature.title };
  if (args.objectName !== undefined) {
    if (!isAiNavigationName(args.objectName)) throw new Error('IDE navigation requires an unqualified standard Oracle identifier. Use a worksheet for cross-schema or quoted names.');
    if (!feature.object && !['deps', 'joblog'].includes(feature.kind)) throw new Error('This feature does not accept an object name.');
    action.payload = args.objectName.toUpperCase();
  }
  if (feature.object && !action.payload) throw new Error('This IDE feature requires an object name.');
  if (feature.kind === 'compile') action.payload = 'schema';
  if (args.page !== undefined) {
    if (feature.kind !== 'dbamanager' || !dbaModules.some(module => module.pages.some(page => page.id === args.page))) throw new Error('Choose a valid DBA Manager page.');
    action.payload = String(args.page);
  }
  if (['instance', 'sid', 'serial'].some(key => args[key] !== undefined)) {
    if (feature.kind !== 'sessions' || !['instance', 'sid', 'serial'].every(key => Number.isSafeInteger(args[key]) && Number(args[key]) >= (key === 'serial' ? 0 : 1))) throw new Error('Supply the complete session identity.');
    action.payload = JSON.stringify({ instance: args.instance, sid: args.sid, serial: args.serial });
  }
  return action;
}
