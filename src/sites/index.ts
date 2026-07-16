import { chatgptAdapter } from "./chatgpt";
import { claudeAdapter } from "./claude";
import type { SiteAdapter } from "./types";

// Adding a site: write its adapter, list it here, and add its origin to
// host_permissions + both content_scripts matches in public/manifest.json.
const adapters: readonly SiteAdapter[] = [claudeAdapter, chatgptAdapter];

export function adapterForHost(host: string): SiteAdapter | null {
  return adapters.find((adapter) => adapter.matches(host)) ?? null;
}
