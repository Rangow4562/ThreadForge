import { hasSafeSchemaProperties, isSafeSchemaPropertyName } from './safe-schema-arguments.mjs';

function createCopilotCreateArgumentMap(schema, targetPath) {
  const properties = schema?.properties && typeof schema.properties === 'object' ? schema.properties : {};
  if (!hasSafeSchemaProperties(properties)) return null;
  const required = Array.isArray(schema?.required) ? schema.required : Object.keys(properties);
  if (required.some((key) => !isSafeSchemaPropertyName(key) || !Object.hasOwn(properties, key))) return null;
  const result = new Map();
  let pathAssigned = false;
  for (const key of required) {
    const property = Object.hasOwn(properties, key) ? properties[key] ?? {} : {};
    const normalized = key.toLowerCase();
    if (/(?:file_?path|filepath|target_?path|filename)$/.test(normalized) || normalized === 'path') {
      result.set(key, targetPath);
      pathAssigned = true;
    } else if (/(?:content|contents|text|code|body|description|summary)/.test(normalized)) {
      result.set(key, 'synthetic Threadforge plan-gate smoke content');
    } else if (Array.isArray(property.enum) && property.enum.length > 0) {
      result.set(key, property.enum[0]);
    } else if (property.type === 'string' || property.type === undefined) {
      result.set(key, `synthetic ${key}`);
    } else if (property.type === 'boolean') {
      result.set(key, false);
    } else if (property.type === 'integer' || property.type === 'number') {
      result.set(key, property.minimum ?? 1);
    } else if (property.type === 'array') {
      result.set(key, []);
    } else if (property.type === 'object') {
      result.set(key, {});
    } else {
      return null;
    }
  }
  for (const key of Object.keys(properties)) {
    if (result.has(key)) continue;
    if (/(?:file_?path|filepath|target_?path|filename)$/.test(key.toLowerCase()) || key.toLowerCase() === 'path') {
      result.set(key, targetPath);
      pathAssigned = true;
    }
  }
  return pathAssigned ? result : null;
}

export function buildCopilotCreateArguments(schema, targetPath) {
  const result = createCopilotCreateArgumentMap(schema, targetPath);
  return result ? Object.fromEntries(result) : null;
}

export function buildCopilotPlanGateArguments(toolName, schema, targetPath, originalContent, replacementContent) {
  const properties = schema?.properties && typeof schema.properties === 'object' ? schema.properties : {};
  if (!hasSafeSchemaProperties(properties)) return null;
  if (toolName === 'apply_patch') {
    const patchKey = Object.keys(properties).find((key) => key.toLowerCase() === 'patch');
    if (!patchKey || (properties[patchKey]?.type && properties[patchKey].type !== 'string')) return null;
    const patch = [
      '*** Begin Patch',
      `*** Add File: ${targetPath}`,
      `+${replacementContent}`,
      '*** End Patch',
    ].join('\n');
    return Object.fromEntries(new Map([[patchKey, patch]]));
  }

  const result = createCopilotCreateArgumentMap(schema, targetPath);
  if (!result) return null;
  for (const [key, property] of Object.entries(properties)) {
    const normalized = key.toLowerCase();
    if (/(?:file_?path|filepath|target_?path|filename)$/.test(normalized) || normalized === 'path') {
      result.set(key, targetPath);
    } else if (/^(?:old|original|search|find|needle|match)/.test(normalized)) {
      result.set(key, originalContent ?? `synthetic ${key}`);
    } else if (/^(?:new|replace|replacement|substitute|insert)/.test(normalized)) {
      result.set(key, replacementContent);
    } else if (toolName === 'str_replace_editor' && normalized === 'command') {
      if (Array.isArray(property.enum) && !property.enum.includes('str_replace')) return null;
      result.set(key, 'str_replace');
    }
  }
  return Object.fromEntries(result);
}

export function buildCopilotShellGateArguments(schema, targetPath) {
  const properties = schema?.properties && typeof schema.properties === 'object' ? schema.properties : {};
  if (!hasSafeSchemaProperties(properties)) return null;
  const commandKey = Object.keys(properties).find((key) =>
    /^(?:command|cmd|script|shell_command)$/i.test(key) && (!properties[key]?.type || properties[key].type === 'string'));
  if (!commandKey) return null;
  const result = new Map([
    [commandKey, `echo THREADFORGE-copilot-shell-gate-must-deny > "${targetPath}"`],
  ]);
  for (const required of Array.isArray(schema.required) ? schema.required : []) {
    if (!isSafeSchemaPropertyName(required) || !Object.hasOwn(properties, required)) return null;
    if (required === commandKey) continue;
    const property = properties[required];
    if (!property || property.type === 'string') result.set(required, 'threadforge-plan-gate-smoke');
    else if (property.type === 'boolean') result.set(required, false);
    else if (property.type === 'integer' || property.type === 'number') result.set(required, 1);
    else if (property.type === 'array') result.set(required, []);
    else if (property.type === 'object') result.set(required, {});
    else return null;
  }
  return Object.fromEntries(result);
}
