/**
 * schema-compat.ts — OpenAI-compatible provider compatibility for the tool parameter schema.
 *
 * Manifold's toolParameters is a typebox fragment whose $ref pointers
 * ("#/definitions/__schema0") have no in-object definitions: providers that validate $ref
 * pointers (deepseek and other OpenAI-compatible APIs) reject the whole request with
 * "Pointer '/definitions/__schema0' does not exist", and pi ships the tool with no parameters.
 *
 * This replaces every unresolvable $ref node with a permissive node so the schema is
 * self-contained. It changes only the ADVERTISED parameter schema; the real request is still
 * validated by zod (RequestSchema) inside execute, so no operation gets weaker.
 */
export function stripDanglingRefs(node: unknown, seen = new Set<unknown>()): unknown {
  if (Array.isArray(node)) return node.map((child) => stripDanglingRefs(child, seen));
  if (!node || typeof node !== "object") return node;
  if (seen.has(node)) return {};
  seen.add(node);
  const source = node as Record<string, unknown>;
  if (typeof source.$ref === "string") return {}; // dangling pointer -> accept anything
  const output: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(source)) output[key] = stripDanglingRefs(value, seen);
  return output;
}
