// Only a dedicated Cloud instance. Never infer a match from a path, a query
// parameter, a similar suffix, or a shared self-hosted reverse proxy.
export function cloudHost(value: string): string | null {
  try {
    const url = new URL(value);
    const host = url.hostname.replace(/\.$/, '');
    return url.protocol === 'https:' && !url.port && /^[a-z0-9-]+\.app\.n8n\.cloud$/.test(host) ? host : null;
  } catch {
    return null;
  }
}
