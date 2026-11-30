// Minimal JSON-schema subset: type, enum, required, properties, items, min/maxLength, maxItems, pattern.
const typeOf = (v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v);

function check(schema, value, path, errors) {
  const types = [].concat(schema.type || []);
  const t = typeOf(value);
  if (types.length && !types.includes(t)) {
    errors.push(`${path}: expected ${types.join('|')}, got ${t}`);
    return;
  }
  if (schema.enum && !schema.enum.includes(value)) errors.push(`${path}: must be one of ${schema.enum.join(', ')}`);
  if (t === 'string') {
    if (schema.minLength != null && value.trim().length < schema.minLength) errors.push(`${path}: too short`);
    if (schema.maxLength != null && value.length > schema.maxLength) errors.push(`${path}: longer than ${schema.maxLength} chars`);
    if (schema.pattern && !new RegExp(schema.pattern, 'u').test(value)) errors.push(`${path}: ${schema.pattern_message || 'bad format'}`);
    // not_patterns: [{ pattern, message }] — text that must NOT appear (the message is sent back to the LLM on retry)
    for (const np of schema.not_patterns || []) {
      if (new RegExp(np.pattern, 'u').test(value)) errors.push(`${path}: ${np.message}`);
    }
  }
  if (t === 'array') {
    if (schema.maxItems != null && value.length > schema.maxItems) errors.push(`${path}: more than ${schema.maxItems} items`);
    if (schema.items) value.forEach((v, i) => check(schema.items, v, `${path}[${i}]`, errors));
  }
  if (t === 'object') {
    for (const k of schema.required || []) if (!(k in value)) errors.push(`${path}.${k}: required`);
    for (const [k, sub] of Object.entries(schema.properties || {})) {
      if (k in value) check(sub, value[k], `${path}.${k}`, errors);
    }
  }
}

export function validate(schema, value) {
  const errors = [];
  check(schema, value, '$', errors);
  return errors;
}

/** Keep only properties declared in the schema (drops anything extra the LLM added). */
export function pick(schema, value) {
  if (typeOf(value) !== 'object' || !schema.properties) return value;
  return Object.fromEntries(
    Object.entries(schema.properties).filter(([k]) => k in value).map(([k, sub]) => [k, pick(sub, value[k])]),
  );
}
