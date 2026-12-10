/**
 * Structured-output endpoints (Claude `output_config.format`, OpenAI/xAI `text.format` with
 * `strict: true`) accept only a subset of JSON Schema: every object needs
 * `additionalProperties: false`, and length/range constraints are rejected with a 400.
 * `toStrictJsonSchema` rewrites a caller's schema into that subset. Constraints that had to be
 * dropped are appended to the node's `description` so the model still sees them; callers must
 * validate the parsed result themselves either way.
 */

type JsonObject = Record<string, unknown>;

const DROPPED_KEYWORDS = [
  'minLength',
  'maxLength',
  'pattern',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'multipleOf',
  'maxItems',
  'uniqueItems',
  'minProperties',
  'maxProperties',
  'default',
  'examples',
  '$schema',
] as const;

const SUPPORTED_FORMATS = new Set([
  'date-time',
  'time',
  'date',
  'duration',
  'email',
  'hostname',
  'uri',
  'ipv4',
  'ipv6',
  'uuid',
]);

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function transform(node: unknown, requireAll: boolean): unknown {
  if (Array.isArray(node)) return node.map((item) => transform(item, requireAll));
  if (!isObject(node)) return node;

  const out: JsonObject = {};
  const dropped: string[] = [];
  for (const [key, value] of Object.entries(node)) {
    if ((DROPPED_KEYWORDS as readonly string[]).includes(key)) {
      if (key !== '$schema' && key !== 'examples') dropped.push(`${key}: ${JSON.stringify(value)}`);
      continue;
    }
    if (key === 'minItems' && value !== 0 && value !== 1) {
      dropped.push(`minItems: ${JSON.stringify(value)}`);
      continue;
    }
    if (key === 'format' && !(typeof value === 'string' && SUPPORTED_FORMATS.has(value))) {
      dropped.push(`format: ${JSON.stringify(value)}`);
      continue;
    }
    if (key === 'properties' || key === '$defs' || key === 'definitions') {
      out[key] = isObject(value)
        ? Object.fromEntries(Object.entries(value).map(([name, schema]) => [name, transform(schema, requireAll)]))
        : value;
      continue;
    }
    if (key === 'items' || key === 'anyOf' || key === 'allOf' || key === 'oneOf' || key === 'not') {
      out[key] = transform(value, requireAll);
      continue;
    }
    out[key] = value;
  }

  const properties = out.properties;
  if (out.type === 'object' || isObject(properties)) {
    out.additionalProperties = false;
    if (requireAll && isObject(properties)) out.required = Object.keys(properties);
  }
  if (dropped.length > 0) {
    const hint = `Constraints: ${dropped.join(', ')}.`;
    out.description = typeof out.description === 'string' && out.description ? `${out.description} ${hint}` : hint;
  }
  return out;
}

/**
 * @param requireAllProperties OpenAI/xAI strict mode demands that every property is listed in
 *   `required`; Claude does not.
 */
export function toStrictJsonSchema(
  schema: Record<string, unknown>,
  options: { requireAllProperties?: boolean } = {},
): Record<string, unknown> {
  const result = transform(schema, options.requireAllProperties ?? false);
  return isObject(result) ? result : {};
}

/** Schema names must match `[A-Za-z0-9_-]{1,64}` on OpenAI-compatible APIs. */
export function safeSchemaName(name: string): string {
  const cleaned = name.replace(/[^A-Za-z0-9_-]+/g, '_').slice(0, 64);
  return cleaned || 'response';
}
