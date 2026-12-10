import { useSettingsSection } from "./settings-section";

function invalidEndpoint(value: string) {
  if (!value) return false;
  if (!/^https?:\/\/[^/?#@\\]+(?:\/|$)/i.test(value) || /[?#\\\s\x00-\x1f\x7f]/u.test(value)) return true;
  try { return !new URL(value).hostname; } catch { return true; }
}

const config = {
  route: "/connection",
  toDraft: ({ endpoint }: { endpoint: string | null }) => ({ endpoint: endpoint ?? "" }),
  fromReview: (endpoint: string | null) => ({ endpoint: endpoint ?? "" }),
  toFields: (draft: { endpoint: string }) => draft,
  validate: ({ endpoint }: { endpoint: string }) => invalidEndpoint(endpoint) ? {
    field: "endpoint", message: "Enter an absolute HTTP or HTTPS URL without login information, a query, or a fragment.",
  } : undefined,
};

export const useConnection = () => useSettingsSection(config);