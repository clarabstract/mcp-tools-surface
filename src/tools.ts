import type { GraphQLSchema } from 'graphql';
import { fromJsonSchema } from '@modelcontextprotocol/server';
import type { ExecuteResult, OperationDescription } from 'graphql-command-runner';
import { describeArguments, type JsonSchema } from 'graphql-input-json-schema';

/** What a tool call answers: the MCP `CallToolResult` this surface builds. */
export interface ToolResult {
  [key: string]: unknown;
  content: { type: 'text'; text: string }[];
  isError?: boolean;
}

type InputSchema = ReturnType<typeof fromJsonSchema<Record<string, unknown>>>;

/** One operation as a tool, built once at startup. */
export interface ToolDefinition {
  readonly operation: OperationDescription;
  /** The operation's arguments as JSON Schema, without the tenant argument. */
  readonly inputSchema: JsonSchema;
  /** `inputSchema` compiled, once: the SDK's validator keeps every schema object it compiles for good. */
  readonly validate: InputSchema['~standard']['validate'];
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
    let validate: ToolDefinition['validate'];
    try {
      inputSchema = describeArguments(field, { scalars: { ...SCALAR_WIRE_FORMS } });
      validate = fromJsonSchema<Record<string, unknown>>(inputSchema as never)['~standard'].validate;
    } catch (error) {
      problems.push(`${operation.name}'s arguments can't be described: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    const reads = operation.kind === 'query';
    tools.push({
      operation,
      inputSchema,
      validate,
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
 * Whether tools take the tenant argument for this caller: when there are
 * tenants to choose from. `chosen` says whether the request already runs in a
 * tenant without it. When it doesn't there is a choice to make even with one
 * tenant listed: another was left out for being listed twice.
 */
export function takesTenant(tenants: readonly string[], chosen: boolean): boolean {
  return !chosen || tenants.length > 1;
}

/**
 * The tool's input schema for one request, as the SDK takes it. It lists
 * exactly the operation's arguments, plus the optional tenant argument for a
 * caller who has it. Its check leaves a tenant argument to the handler,
 * whether or not it is listed, so the refusal can say what is wrong with it:
 * the handler must never ignore one.
 */
export function inputSchemaFor(tool: ToolDefinition, tenants: readonly string[], chosen: boolean): InputSchema {
  const listed = (takesTenant(tenants, chosen) ? withTenant(tool, tenants, chosen) : tool.inputSchema) as Record<string, unknown>;
  return {
    '~standard': {
      version: 1,
      vendor: 'mcp-tools-surface',
      jsonSchema: { input: () => listed, output: () => listed },
      async validate(data) {
        if (data === null || typeof data !== 'object' || !Object.hasOwn(data, TENANT_ARGUMENT)) return tool.validate(data);
        const { [TENANT_ARGUMENT]: tenant, ...args } = data as Record<string, unknown>;
        const result = await tool.validate(args);
        return result.issues ? result : { value: { ...result.value, [TENANT_ARGUMENT]: tenant } };
      },
    },
  };
}

/** The operation's arguments plus the tenant argument, whose description lists the caller's tenants. */
function withTenant(tool: ToolDefinition, tenants: readonly string[], chosen: boolean): JsonSchema {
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
