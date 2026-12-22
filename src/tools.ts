import type { GraphQLSchema } from 'graphql';
import type { ExecuteResult, OperationDescription } from 'graphql-command-runner';
import { describeArguments, type JsonSchema } from 'graphql-input-json-schema';

/** What a tool call answers: the MCP `CallToolResult` this surface builds. */
export interface ToolResult {
  [key: string]: unknown;
  content: { type: 'text'; text: string }[];
  isError?: boolean;
}

/** One operation as a tool, built once at startup. */
export interface ToolDefinition {
  readonly operation: OperationDescription;
  /** The operation's arguments as JSON Schema, without the tenant argument. */
  readonly inputSchema: JsonSchema;
  readonly annotations: { readOnlyHint: boolean; destructiveHint: boolean; idempotentHint: boolean };
}

/**
 * The framework scalars' wire forms, as JSON Schema. The runner checks every
 * value again; these tell a client what to send.
 */
export const SCALAR_WIRE_FORMS: Readonly<Record<string, JsonSchema>> = Object.freeze({
  ID: { type: 'string', description: 'An ID: 26 Crockford base32 characters, such as "01jdq8m2k4t9v6x3c5b7n0p2r4".' },
  Date: { type: 'string', format: 'date', description: 'A date, YYYY-MM-DD.' },
  DateTime: { type: 'string', format: 'date-time', description: 'An RFC 3339 timestamp with an offset.' },
  Decimal: { type: 'string', description: 'A plain decimal number written as a string, with no exponent, such as "12.50".' },
  Cursor: { type: 'string' },
});

/** The name of the argument a tool call names its tenant in. */
export const TENANT_ARGUMENT = 'tenant';

/**
 * Every operation as a tool. Throws, naming the operation, when one's
 * arguments can't be described (an unknown scalar, a recursive input type).
 */
export function defineTools(schema: GraphQLSchema, operations: readonly OperationDescription[]): ToolDefinition[] {
  const problems: string[] = [];
  const tools: ToolDefinition[] = [];
  for (const operation of operations) {
    const root = operation.kind === 'query' ? schema.getQueryType() : schema.getMutationType();
    const field = root?.getFields()[operation.name];
    if (!field) {
      problems.push(`${operation.name} is not a field of the schema's ${operation.kind} type`);
      continue;
    }
    if (field.args.some((arg) => arg.name === TENANT_ARGUMENT)) {
      problems.push(`${operation.name} has an argument named ${TENANT_ARGUMENT}, which the surface keeps for the tenant`);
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
 * The tool's input schema for one request: the operation's arguments, plus an
 * optional tenant argument whose description lists the tenants the token
 * lists. Every tool takes it, so that a tenant a call names is never ignored.
 * `chosen` says whether the request already runs in a tenant without it.
 */
export function inputSchemaFor(tool: ToolDefinition, tenants: readonly string[], chosen: boolean): JsonSchema {
  const properties = (tool.inputSchema['properties'] ?? {}) as Record<string, unknown>;
  const fallback = chosen
    ? 'Without it the call runs in the tenant the Tenant-Id header names, or else your default one.'
    : 'Your token marks no default tenant, so name one here or in the Tenant-Id header.';
  return {
    ...tool.inputSchema,
    properties: {
      ...properties,
      // Not an enum: the token check reads a tenant ID in any case, as it does
      // from the Tenant-Id header, and refuses one that isn't the caller's.
      [TENANT_ARGUMENT]: {
        type: 'string',
        examples: [...tenants],
        description: `The tenant to run in, one of yours: ${tenants.join(', ')}. ${fallback}`,
      },
    },
  };
}

function text(value: string, isError: boolean): ToolResult {
  return isError ? { content: [{ type: 'text', text: value }], isError: true } : { content: [{ type: 'text', text: value }] };
}

/** A refused or failed tool call: an MCP tool error carrying `message`. */
export function toolError(message: string): ToolResult {
  return text(message, true);
}

/**
 * The tool result for how the runner says a call ended: its `result` as JSON
 * text, every link already a bare ID; a declared error as a tool error holding
 * the whole result, so the error's type name and fields are there; a record
 * that wasn't found as a tool error holding the framework's NotFound; any
 * other outcome as a tool error with the runner's message.
 */
export function toolResultOf(result: ExecuteResult): ToolResult {
  switch (result.outcome) {
    case 'ok':
      return text(JSON.stringify(result.result), false);
    case 'notFound':
    case 'declaredError':
      return text(JSON.stringify(result.result ?? result.errors[0]), true);
    default:
      return toolError(result.message);
  }
}
