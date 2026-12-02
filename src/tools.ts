import {
  getDirectiveValues,
  getNullableType,
  isListType,
  isObjectType,
  isUnionType,
  type GraphQLObjectType,
  type GraphQLOutputType,
  type GraphQLSchema,
  type ExecutionResult,
} from 'graphql';
import { MASKED_MESSAGE, NOT_FOUND_TYPENAME, outcomeOf, type OperationInfo } from 'graphql-command-runner';
import { describeArguments, type JsonSchema } from 'graphql-input-json-schema';

/** What a tool call answers: the MCP `CallToolResult` this surface builds. */
export interface ToolResult {
  [key: string]: unknown;
  content: { type: 'text'; text: string }[];
  isError?: boolean;
}

/** One operation as a tool, built once at startup. */
export interface ToolDefinition {
  readonly operation: OperationInfo;
  /** The scope a call needs: the service's read scope for a query, its write scope for a mutation. */
  readonly scope: string;
  /** The operation's arguments as JSON Schema, without the tenant argument. */
  readonly inputSchema: JsonSchema;
  readonly annotations: { readOnlyHint: boolean; destructiveHint: boolean; idempotentHint: boolean };
}

/**
 * The framework scalars' wire forms, as JSON Schema. The runner checks every
 * value again; these tell a client what to send.
 */
export const SCALAR_WIRE_FORMS: Readonly<Record<string, JsonSchema>> = Object.freeze({
  Date: { type: 'string', format: 'date', description: 'A date, YYYY-MM-DD.' },
  DateTime: { type: 'string', format: 'date-time', description: 'An RFC 3339 timestamp with an offset.' },
  Decimal: { type: 'string', description: 'A plain decimal number written as a string, with no exponent, such as "12.50".' },
  Cursor: { type: 'string' },
});

/** The name of the argument a caller in several tenants picks one with. */
export const TENANT_ARGUMENT = 'tenant';

/**
 * Every operation as a tool. Throws, naming the operation, when one's
 * arguments can't be described (an unknown scalar, a recursive input type).
 */
export function defineTools(schema: GraphQLSchema, operations: readonly OperationInfo[], serviceName: string): ToolDefinition[] {
  const problems: string[] = [];
  const tools: ToolDefinition[] = [];
  for (const operation of operations) {
    const root = operation.kind === 'query' ? schema.getQueryType() : schema.getMutationType();
    const field = root?.getFields()[operation.name];
    if (!field) {
      problems.push(`${operation.name} is not a field of the schema's ${operation.kind} type`);
      continue;
    }
    let inputSchema: JsonSchema;
    try {
      inputSchema = describeArguments(field, { scalars: { ...SCALAR_WIRE_FORMS } });
    } catch (error) {
      problems.push(`${operation.name}'s arguments can't be described: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    const reads = operation.kind === 'query';
    tools.push({
      operation,
      scope: `${serviceName}:${reads ? 'read' : 'write'}`,
      inputSchema,
      annotations: {
        readOnlyHint: reads,
        destructiveHint: operation.effect === 'DESTRUCTIVE',
        // A read can always be repeated; a mutation only when the schema says so.
        idempotentHint: reads || operation.idempotent,
      },
    });
  }
  if (problems.length) throw new TypeError(`The MCP surface can't start:\n${problems.map((p) => `- ${p}`).join('\n')}`);
  return tools;
}

/**
 * The tool's input schema for one caller: the operation's arguments, plus an
 * optional tenant argument, one of the caller's tenants, when the token lists
 * more than one.
 */
export function inputSchemaFor(tool: ToolDefinition, tenants: readonly string[]): JsonSchema {
  if (tenants.length < 2) return tool.inputSchema;
  const properties = (tool.inputSchema['properties'] ?? {}) as Record<string, unknown>;
  return {
    ...tool.inputSchema,
    properties: {
      ...properties,
      // Not an enum: the token check reads a tenant ID in any case, as it does
      // from the Tenant-Id header, and refuses one that isn't the caller's.
      [TENANT_ARGUMENT]: {
        type: 'string',
        examples: [...tenants],
        description: `The tenant to run in, one of yours: ${tenants.join(', ')}. Without it the call runs in your default tenant.`,
      },
    },
  };
}

const ENTITY_PATH = /^entities\.[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** An entity is an object type with `@spec(path: "entities.<entity>")`, the rule the runner's generated responses follow. */
function isEntityType(schema: GraphQLSchema, type: GraphQLObjectType): boolean {
  const spec = schema.getDirective('spec');
  if (!spec || !type.astNode) return false;
  try {
    const path = (getDirectiveValues(spec, type.astNode) as { path?: unknown } | undefined)?.path;
    return typeof path === 'string' && ENTITY_PATH.test(path);
  } catch {
    return false;
  }
}

/**
 * Turns each link in a generated response (an entity inside another entity,
 * selected as `{ id }`) into the linked entity's bare ID, and a list of links
 * into a list of IDs. Everything else is kept as it is.
 */
export function withBareLinks(schema: GraphQLSchema, value: unknown, type: GraphQLOutputType, insideEntity = false): unknown {
  if (value === null || value === undefined) return value;
  const t = getNullableType(type) as GraphQLOutputType;
  if (isListType(t)) {
    return Array.isArray(value) ? value.map((item) => withBareLinks(schema, item, t.ofType as GraphQLOutputType, insideEntity)) : value;
  }
  if (typeof value !== 'object') return value;
  let object: GraphQLObjectType | undefined;
  if (isObjectType(t)) object = t;
  else if (isUnionType(t)) {
    // Declared errors: the runner selects each member in full, outside any entity.
    const typename = (value as { __typename?: unknown }).__typename;
    object = t.getTypes().find((member) => member.name === typename);
    insideEntity = false;
  }
  if (!object) return value;
  const entity = isEntityType(schema, object);
  if (entity && insideEntity) return (value as { id?: unknown }).id;
  const fields = object.getFields();
  const out: Record<string, unknown> = {};
  for (const [key, inner] of Object.entries(value)) {
    const field = fields[key];
    out[key] = field ? withBareLinks(schema, inner, field.type, insideEntity || entity) : inner;
  }
  return out;
}

export const NOT_FOUND_MESSAGE = 'Nothing in this tenant has that ID.';

function text(value: string, isError: boolean): ToolResult {
  return isError ? { content: [{ type: 'text', text: value }], isError: true } : { content: [{ type: 'text', text: value }] };
}

/** A refused or failed tool call: an MCP tool error carrying `message`. */
export function toolError(message: string): ToolResult {
  return text(message, true);
}

/**
 * The tool result for what the runner returned for one operation's generated
 * response document: the response as JSON text; a declared error as a tool
 * error holding the whole response, so its type name and fields are there; a
 * query for one record that found none as a tool error holding the
 * framework's NotFound; any other error as a tool error with its message.
 */
export function toolResultOf(schema: GraphQLSchema, operation: OperationInfo, result: ExecutionResult): ToolResult {
  const outcome = outcomeOf(result, operation.name);
  const first = result.errors?.[0];
  if (first) return toolError(first.message || MASKED_MESSAGE);
  const data = result.data as Record<string, unknown> | null | undefined;
  if (outcome === 'internal' || !data) return toolError(MASKED_MESSAGE);
  const value = data[operation.name];
  if (outcome === 'notFound' && value === null) {
    return toolError(JSON.stringify({ __typename: NOT_FOUND_TYPENAME, message: NOT_FOUND_MESSAGE }));
  }
  const root = operation.kind === 'query' ? schema.getQueryType() : schema.getMutationType();
  const field = root!.getFields()[operation.name]!;
  return text(JSON.stringify(withBareLinks(schema, value, field.type)), outcome !== undefined);
}
