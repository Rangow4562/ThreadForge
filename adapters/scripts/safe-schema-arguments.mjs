const unsafePropertyNames = new Set(['__proto__', 'constructor', 'prototype']);

export function isSafeSchemaPropertyName(name) {
  return typeof name === 'string' && name.length > 0 && !unsafePropertyNames.has(name);
}

export function hasSafeSchemaProperties(properties) {
  return properties !== null && typeof properties === 'object' && !Array.isArray(properties) &&
    Object.keys(properties).every(isSafeSchemaPropertyName);
}
