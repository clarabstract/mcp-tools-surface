import { isEnumType, isInputObjectType, getNamedType, isScalarType, isSpecifiedScalarType, type GraphQLInputType, type GraphQLSchema } from 'graphql';
import { fromJsonSchema, type CallToolResult, type Tool } from '@modelcontextprotocol/server';
import { addFormats, Ajv, AjvJsonSchemaValidator } from '@modelcontextprotocol/server/validators/ajv';
import type { ExecuteResult, OperationDescription, ServiceDescription } from 'graphql-command-runner';
import { describeArguments, type JsonSchema } from 'graphql-input-json-schema';

/** One operation as a tool, built once at startup. */
export interface ToolDefinition {
  readonly operation: OperationDescription;
  /** The operation's arguments as JSON Schema, without the tenant argument. */
  readonly inputSchema: JsonSchema;
  /** The first thing wrong with a call's arguments, tenant argument aside, or undefined. The schema is compiled once: the validator keeps every one it compiles for good. */
  readonly misfit: (args: Record<string, unknown>) => Promise<string | undefined>;
  readonly annotations: { readOnlyHint: boolean; destructiveHint: boolean; idempotentHint: boolean };
}

/**
 * Where a scalar says its form in words. A description of the argument's own
 * would replace the scalar's, so the form goes under this name first and is
 * put after whatever description there is.
 */
const FORM = 'x-form';

/** The framework's scalars that say more than that they are text. The runner checks every value again; these tell a client what to send. */
const SCALAR_FORMS: Readonly<Record<string, JsonSchema>> = {
  ID: { type: 'string', [FORM]: 'An ID: 26 Crockford base32 characters, such as "01jdq8m2k4t9v6x3c5b7n0p2r4".' },
  Date: { type: 'string', format: 'date' },
  DateTime: { type: 'string', format: 'date-time' },
  Decimal: { type: 'string', [FORM]: 'A plain decimal number written as a string, with no exponent, such as "12.50".' },
};

/** Every scalar GraphQL doesn't define itself is a string, the service's own included. */
function scalarsOf(schema: GraphQLSchema): Record<string, JsonSchema> {
  const custom = Object.values(schema.getTypeMap()).filter((type) => isScalarType(type) && !isSpecifiedScalarType(type));
  return { ...Object.fromEntries(custom.map(({ name }) => [name, { type: 'string' }])), ...SCALAR_FORMS };
}

/** Puts each scalar's form into its description, at any depth. */
function withForms(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withForms);
  if (typeof value !== 'object' || value === null) return value;
  const { [FORM]: form, ...rest } = Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, withForms(entry)]));
  return typeof form === 'string' ? { ...rest, description: [rest['description'], form].filter(Boolean).join('\n\n') } : rest;
}

/** Every text in `value`, names of properties included. */
function textsIn(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (typeof value !== 'object' || value === null) return [];
  return Object.entries(value).flatMap(([key, entry]) => [key, ...textsIn(entry)]);
}

/** The descriptions of the enum values an argument can hold, which its JSON Schema leaves out. `seen` ends a type that contains itself. */
function enumValueTexts(given: GraphQLInputType, seen = new Set<unknown>()): string[] {
  const type = getNamedType(given);
  if (seen.has(type)) return [];
  seen.add(type);
  if (isEnumType(type)) return type.getValues().map(({ description }) => description ?? '');
  return isInputObjectType(type) ? Object.values(type.getFields()).flatMap((field) => enumValueTexts(field.type, seen)) : [];
}

/** The names of the roles that make an operation that allows them a tool: `CHAT`, and those the schema marks for chat. */
export function chatRolesOf({ roles }: ServiceDescription): ReadonlySet<string> {
  return new Set(['CHAT', ...roles.filter(({ chat }) => chat).map(({ name }) => name)]);
}

/**
 * Every operation that is a tool, in the service's order. What stops one from
 * being served goes to `problems`: arguments that can't be written out, or a
 * text for which `namesAdminScope` holds.
 */
export function defineTools({ schema, operations }: ServiceDescription, chatRoles: ReadonlySet<string>, namesAdminScope: (text: string) => boolean, problems: string[]): ToolDefinition[] {
  const scalars = scalarsOf(schema);
  // As the SDK's own default, but it stops at the first error: that one collects them all, and a body can hold a hundred thousand.
  const ajv = new Ajv({ strict: false, validateSchema: false, allErrors: false });
  addFormats(ajv);
  const validator = new AjvJsonSchemaValidator(ajv);
  return operations
    .filter(({ roles }) => roles.some((role) => chatRoles.has(role)))
    .flatMap((operation) => {
      const { name, kind, description, effect, idempotent } = operation;
      const reads = kind === 'query';
      const field = (reads ? schema.getQueryType() : schema.getMutationType())?.getFields()[name];
      if (!field) {
        problems.push(`${name} is not a field of the schema's ${kind} type`);
        return [];
      }
      let inputSchema: JsonSchema;
      let validate: ReturnType<typeof fromJsonSchema>['~standard']['validate'];
      try {
        inputSchema = withForms(describeArguments(field, { scalars })) as JsonSchema;
        validate = fromJsonSchema(inputSchema, validator)['~standard'].validate;
      } catch (error) {
        problems.push(`${name}'s arguments can't be written out: ${error instanceof Error ? error.message : String(error)}`);
        return [];
      }
      const texts = [name, description ?? '', ...textsIn(inputSchema), ...field.args.flatMap(({ type }) => enumValueTexts(type))];
      if (texts.some(namesAdminScope)) {
        problems.push(`${name}'s name, description or input schema names the service's admin scope, which a chat client would read there`);
      }
      return [
        {
          operation,
          inputSchema,
          misfit: async (args) => (await validate(args)).issues?.map(({ message }) => message).join('; '),
          // A read can always be repeated; a mutation only when the schema says so.
          annotations: { readOnlyHint: reads, destructiveHint: !reads && effect === 'DESTRUCTIVE', idempotentHint: reads || idempotent },
        },
      ];
    });
}

/** A tool as `tools/list` gives it, with the tenant argument when there is one. */
export function listed({ operation: { name, description }, inputSchema, annotations }: ToolDefinition, tenantArgument: JsonSchema | undefined): Tool {
  const schema = tenantArgument ? { ...inputSchema, properties: { ...(inputSchema['properties'] as JsonSchema), tenant: tenantArgument } } : inputSchema;
  return { name, ...(description ? { description } : {}), inputSchema: schema as Tool['inputSchema'], annotations };
}

function textResult(text: string, isError: boolean): CallToolResult {
  // JSON.stringify gives undefined for what isn't JSON, and the runner's results always are.
  if (typeof text !== 'string') throw new TypeError('execute gave something that is not a result of the runner');
  return { content: [{ type: 'text', text }], ...(isError ? { isError } : {}) };
}

/** A refused or failed tool call: an MCP tool error with `message`. */
export function toolError(message: string): CallToolResult {
  return textResult(message, true);
}

/** The tool result for how the runner says a call ended. */
export function toolResultOf(result: Exclude<ExecuteResult, { outcome: 'missingScope' }>): CallToolResult {
  switch (result.outcome) {
    case 'ok':
      return textResult(JSON.stringify(result.result), false);
    case 'notFound':
    case 'declaredError':
      return textResult(JSON.stringify(result.result ?? result.errors[0]), true);
    default:
      return toolError(result.message);
  }
}
