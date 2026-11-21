/**
 * A deliberately small JSON Schema (2020-12) interpreter for the label contract
 * in `tests/fixtures/labels/schema.json`.
 *
 * The repository has no JSON Schema library, and adding a dependency needs the
 * task to name it, so this interprets exactly the keywords that file uses.
 * Unknown keywords throw instead of being skipped: a schema that grows a new
 * constraint must not start passing silently. Annotation keywords (`$schema`,
 * `$id`, `title`, `description`, `format`) are ignored.
 */

type Schema = Record<string, unknown>;

const IGNORED = new Set(['$schema', '$id', 'title', 'description', 'format']);
const HANDLED = new Set([
  'type',
  'enum',
  'const',
  'pattern',
  'minimum',
  'minLength',
  'minItems',
  'required',
  'properties',
  'additionalProperties',
  'items',
  'allOf',
  'if',
  'then',
]);

function typeOf(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function matchesType(value: unknown, type: unknown): boolean {
  switch (type) {
    case 'object':
      return typeof value === 'object' && value !== null && !Array.isArray(value);
    case 'array':
      return Array.isArray(value);
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value);
    case 'number':
      return typeof value === 'number';
    case 'string':
      return typeof value === 'string';
    case 'boolean':
      return typeof value === 'boolean';
    case 'null':
      return value === null;
    default:
      throw new Error(`json-schema: unsupported type ${JSON.stringify(type)}`);
  }
}

function isSchema(value: unknown): value is Schema {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateInto(
  schema: Schema,
  value: unknown,
  path: string,
  issues: string[],
  checkAll: boolean,
): void {
  for (const keyword of Object.keys(schema)) {
    if (!IGNORED.has(keyword) && !HANDLED.has(keyword)) {
      throw new Error(`json-schema: unsupported keyword ${keyword}`);
    }
  }

  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    const ok = types.some((type) => matchesType(value, type));
    if (!ok) {
      issues.push(`${path}: expected ${types.join(' or ')}, got ${typeOf(value)}`);
      return;
    }
  }

  if (Array.isArray(schema.enum)) {
    const serialised = JSON.stringify(value);
    const allowed = schema.enum.map((entry) => JSON.stringify(entry));
    if (!allowed.includes(serialised)) {
      issues.push(`${path}: ${serialised} is not one of ${allowed.join(', ')}`);
    }
  }

  if ('const' in schema && JSON.stringify(value) !== JSON.stringify(schema.const)) {
    issues.push(`${path}: expected ${JSON.stringify(schema.const)}`);
  }

  if (typeof value === 'string') {
    if (typeof schema.pattern === 'string' && !new RegExp(schema.pattern, 'u').test(value)) {
      issues.push(`${path}: ${JSON.stringify(value)} does not match ${schema.pattern}`);
    }
    if (typeof schema.minLength === 'number' && value.length < schema.minLength) {
      issues.push(`${path}: shorter than ${schema.minLength} characters`);
    }
  }

  if (typeof value === 'number' && typeof schema.minimum === 'number') {
    if (value < schema.minimum) issues.push(`${path}: ${value} is below ${schema.minimum}`);
  }

  if (Array.isArray(value)) {
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) {
      issues.push(`${path}: fewer than ${schema.minItems} items`);
    }
    if (isSchema(schema.items)) {
      for (let index = 0; index < value.length; index += 1) {
        validateInto(schema.items, value[index], `${path}[${index}]`, issues, checkAll);
        if (!checkAll && issues.length > 0) return;
      }
    }
  }

  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    if (Array.isArray(schema.required)) {
      for (const key of schema.required) {
        if (typeof key === 'string' && !(key in record)) {
          issues.push(`${path}: missing required property ${key}`);
        }
      }
    }
    const properties = isSchema(schema.properties) ? schema.properties : {};
    for (const key of Object.keys(record)) {
      const propertySchema = properties[key];
      if (isSchema(propertySchema)) {
        validateInto(propertySchema, record[key], `${path}.${key}`, issues, checkAll);
      } else if (schema.additionalProperties === false) {
        issues.push(`${path}: unexpected property ${key}`);
      }
      if (!checkAll && issues.length > 0) return;
    }
  }

  if (Array.isArray(schema.allOf)) {
    for (const sub of schema.allOf) {
      if (!isSchema(sub)) throw new Error('json-schema: allOf entry is not a schema');
      validateInto(sub, value, path, issues, checkAll);
      if (!checkAll && issues.length > 0) return;
    }
  }

  if (isSchema(schema.if) && isSchema(schema.then)) {
    const probe: string[] = [];
    validateInto(schema.if, value, path, probe, false);
    if (probe.length === 0) validateInto(schema.then, value, path, issues, checkAll);
  }
}

/** Every violation of `schema` by `value`, as `path: message`; empty means valid. */
export function validateAgainstSchema(schema: unknown, value: unknown): string[] {
  if (!isSchema(schema)) throw new Error('json-schema: root schema is not an object');
  const issues: string[] = [];
  validateInto(schema, value, '$', issues, true);
  return issues;
}
