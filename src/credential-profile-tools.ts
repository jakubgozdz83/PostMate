import { ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import type { Tool } from "@modelcontextprotocol/server";
import { z } from "zod";
import { alias } from "./local-settings.js";
import type { settingsStore } from "./settings-store.mjs";

const selectionSchema = z.strictObject({
  credentialAlias: alias.nullable().describe("Non-secret alias of a saved profile, or null to clear this instance's active selection."),
});

export const listProfilesTool: Tool = {
  name: "list_credential_profiles",
  description: "List saved credential profile aliases and authentication modes, and the active alias for this MCP instance. No credentials are returned. The selection can refer to a profile that is no longer saved.",
  annotations: { readOnlyHint: true },
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
};

export const selectProfileTool: Tool = {
  name: "set_active_credential_profile",
  description: "Set or clear the active profile alias in this MCP instance only. This changes both the destination and authentication for future requests that omit the alias, including writes, and resets on restart. Use only when the user explicitly asks to set or clear the default. This does not replace host approval controls.",
  annotations: { readOnlyHint: false },
  inputSchema: z.toJSONSchema(selectionSchema, { io: "input" }) as Tool["inputSchema"],
};

function profileResult(structuredContent: Record<string, unknown>, isError = false) {
  return { structuredContent, content: [{ type: "text" as const, text: JSON.stringify(structuredContent) }],
    ...(isError && { isError: true }) };
}

const profileErrors = {
  settings_unavailable: "PostMate could not read its settings. Open the PostMate settings panel or check access to dist/local-data/.",
  credential_not_found: "No saved credential matches the selected alias. Check the PostMate settings panel.",
};
const failure = (kind: keyof typeof profileErrors) => profileResult({ error: { kind, message: profileErrors[kind] } }, true);

type Cancellation = { throwIfAborted(): void };

export function credentialProfileTools(store: Pick<ReturnType<typeof settingsStore>, "read">) {
  let activeAlias: string | null = null;
  return {
    activeAlias: () => activeAlias,
    async list(input: Record<string, unknown>, signal: Cancellation) {
      if (Object.keys(input).length > 0) throw new ProtocolError(ProtocolErrorCode.InvalidParams, "This tool takes no arguments");
      const loaded = await store.read();
      signal.throwIfAborted();
      if (loaded.kind !== "ok") return failure("settings_unavailable");
      const profiles = Object.entries(loaded.settings.credentials)
        .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
        .map(([alias, { mode }]) => ({ alias, mode }));
      return profileResult({ profiles, activeCredentialAlias: activeAlias });
    },
    async select(input: Record<string, unknown>, signal: Cancellation) {
      const parsed = selectionSchema.safeParse(input);
      if (!parsed.success || Object.keys(input).length !== 1) {
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Provide only credentialAlias as a saved alias or null");
      }
      const { credentialAlias } = parsed.data;
      if (credentialAlias !== null) {
        const loaded = await store.read();
        signal.throwIfAborted();
        if (loaded.kind !== "ok") return failure("settings_unavailable");
        if (!Object.hasOwn(loaded.settings.credentials, credentialAlias)) return failure("credential_not_found");
      }
      signal.throwIfAborted();
      const changed = activeAlias !== credentialAlias;
      activeAlias = credentialAlias;
      return profileResult({ activeCredentialAlias: activeAlias, changed });
    },
  };
}