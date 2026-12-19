import { createHash } from 'node:crypto';
import { PrivacyError } from './auth';
// Public provider contract: https://posthog.com/docs/data-pipelines/file-download-exports
// Only organization-enabled HogQL file exports. Never /query/ or project-wide models.
export type ExportRun = { key: string; id: string; pageSize?: number; files?: string[]; fileIndex?: number; rows?: unknown[][] };
export type AnalyticsProject = '145008' | '162656';
type Input = { aliases: string[]; cutoff: string; cursor?: string; limit: number; pass: string };
const id = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(v);
const quote = (v: string) => `'${v.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;

export async function readPosthogExportPage(input: Input, saved: ExportRun | undefined,
  save: (run: ExportRun) => Promise<void>, transport: typeof fetch = fetch,
  project: AnalyticsProject = '145008', deadline = Date.now() + 45_000) {
  if (project !== '145008' && project !== '162656')
    throw new PrivacyError('analytics_export_configuration_required');
  if (process.env.POSTHOG_OWNER_SQL_EXPORTS_VERIFIED !== 'true') throw new PrivacyError('analytics_export_capability_required');
  if (process.env.ANALYTICS_POSTHOG_API_HOST !== 'https://eu.posthog.com' || process.env.POSTHOG_PROJECT_ID !== '145008'
    || !process.env.POSTHOG_API_KEY) throw new PrivacyError('analytics_export_configuration_required');
  if (!input.aliases.length || input.aliases.some(a => !a || a.length > 512) || !Number.isInteger(input.limit) || input.limit < 2 || input.limit > 501
    || !Number.isFinite(Date.parse(input.cutoff)) || (input.cursor && !id(input.cursor))) throw new PrivacyError('analytics_export_invalid');
  const base = `https://eu.posthog.com/api/projects/${project}/file_download_batch_exports/`;
  const runKey = (limit: number) => createHash('sha256').update(JSON.stringify({ project, input: { ...input, limit }, ordering: 'uuid-text-v1' })).digest('hex');
  // Existing uuid-text-v1 jobs with the old 101-row limit can finish in place.
  const legacy = input.limit > 101 && saved?.key === runKey(101);
  const key = legacy ? runKey(101) : runKey(input.limit);
  const requested = legacy ? 101 : input.limit;
  const hasTime = (ms: number) => Date.now() + ms <= deadline;
  async function api(path: string, body?: unknown, redirect: RequestRedirect = 'error') {
    const response = await transport(base + path, { method: body ? 'POST' : 'GET', redirect,
      signal: AbortSignal.timeout(8000), headers: { Authorization: `Bearer ${process.env.POSTHOG_API_KEY}`, 'Content-Type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}) });
    if (!response.ok && !(redirect === 'manual' && response.status === 302)) throw new PrivacyError('analytics_export_provider_unavailable');
    return response;
  }
  const pageSize = saved?.key === key ? (saved.pageSize ?? requested) : requested;
  if (!Number.isInteger(pageSize) || pageSize < 2 || pageSize > requested) throw new PrivacyError('analytics_export_invalid');
  if (!saved || saved.key !== key || !saved.id) {
    if (!hasTime(9_000)) return null;
    const query = `SELECT toString(uuid) AS id, event, timestamp, distinct_id, properties FROM events WHERE distinct_id IN (${input.aliases.map(quote).join(',')}) `
      + `AND timestamp <= ${quote(new Date(input.cutoff).toISOString())} `
      + (input.cursor ? `AND toString(uuid) > ${quote(input.cursor)} ` : '') + `ORDER BY toString(uuid) LIMIT ${pageSize}`;
    const response = await (await api('', { model: 'hogql', hogql_query: query,
      hogql_modifiers: { convertToProjectTimezone: false }, file: { format: 'JSONLines', max_size_mb: 1 } })).json();
    if (!id(response.id)) throw new PrivacyError('analytics_export_invalid');
    // A lost create response may orphan this owner-scoped provider job. Existing
    // bounded worker retries apply; no idempotency support is invented.
    saved = { key, id: response.id, pageSize };
    await save(saved);
    // The provider can already be complete. Poll once if time allows; an
    // actually pending job yields without consuming a failed attempt.
  }
  if (!saved.files) {
    if (!hasTime(9_000)) return null;
    const result = await (await api(`${saved.id}/`)).json();
    if (['Starting','Running'].includes(result.status)) return null;
    if (['Failed','Cancelled'].includes(result.status)) {
      // A terminal provider run can never become ready on a later poll.
      // Persist invalidation before charging a bounded failed attempt.
      // A larger query may exceed provider-side limits. Fall back to the
      // previously deployed 101-row shape on a failed larger job.
      const retryPageSize = result.status === 'Failed' ? Math.min(101, pageSize) : pageSize;
      await save({ key, id: '', pageSize: retryPageSize });
      throw new PrivacyError('analytics_export_provider_unavailable');
    }
    if (result.status !== 'Completed' || !Array.isArray(result.files) || !result.files.every(id)
      || new Set(result.files).size !== result.files.length) throw new PrivacyError('analytics_export_provider_unavailable');
    saved = { ...saved, files: result.files, fileIndex: 0, rows: [] };
    await save(saved);
  }
  // Checkpoint every intermediate file. The last file is committed atomically
  // with the page cursor/hash instead of retaining a redundant full copy.
  while ((saved.fileIndex ?? 0) < saved.files!.length) {
    if (!hasTime(17_000)) return null; // redirect + signed download, each up to 8s
    const fileIndex = saved.fileIndex ?? 0;
    const redirect = await api(`${saved.id}/download/${saved.files![fileIndex]}/`, undefined, 'manual');
    if (redirect.status !== 302) throw new PrivacyError('analytics_export_invalid');
    const location = redirect.headers.get('location');
    if (!location) throw new PrivacyError('analytics_export_invalid');
    const url = new URL(location);
    // Exact storage hosts must be operator-verified. Never forward provider keys
    // to signed storage URLs or follow another redirect to an arbitrary host.
    const hosts = (process.env.POSTHOG_EXPORT_DOWNLOAD_HOSTS ?? '').split(',').map(s => s.trim()).filter(Boolean);
    if (url.protocol !== 'https:' || url.port || url.username || url.password || url.hash || !hosts.includes(url.hostname))
      throw new PrivacyError('analytics_export_download_host_required');
    const response = await transport(url.href, { redirect: 'error', signal: AbortSignal.timeout(8000) });
    if (!response.ok || !response.body) throw new PrivacyError('analytics_export_provider_unavailable');
    const reader = response.body.getReader(), decoder = new TextDecoder('utf-8', { fatal: true });
    const rows = [...(saved.rows ?? [])]; let pending = '', bytes = 0;
    function line(text: string) {
      if (!text.trim()) return;
      const row = JSON.parse(text);
      if (!row || typeof row !== 'object' || Array.isArray(row)) throw new PrivacyError('analytics_export_invalid');
      rows.push([row.id, row.event, row.timestamp, row.distinct_id, row.properties]);
      if (rows.length > pageSize) throw new PrivacyError('analytics_export_invalid');
    }
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        // Resource ceiling is a visible failure, NEVER truncation/success.
        if (bytes > 16 * 1024 * 1024) throw new PrivacyError('analytics_export_page_too_large');
        pending += decoder.decode(value, { stream: true });
        let newline: number;
        while ((newline = pending.indexOf('\n')) >= 0) { line(pending.slice(0, newline)); pending = pending.slice(newline + 1); }
      }
      pending += decoder.decode(); line(pending);
      if (Buffer.byteLength(JSON.stringify(rows)) > 16 * 1024 * 1024) throw new PrivacyError('analytics_export_page_too_large');
    } catch (error) {
      if (error instanceof PrivacyError && error.code === 'analytics_export_page_too_large' && pageSize > 2) {
        // Retry this same keyset position with a smaller page; never skip records.
        await save({ key, id: '', pageSize: Math.max(2, Math.floor(pageSize / 2)) });
        return null;
      }
      throw error;
    } finally { await reader.cancel().catch(() => undefined); }
    saved = { ...saved, fileIndex: fileIndex + 1, rows };
    if (saved.fileIndex! < saved.files!.length) await save(saved);
  }
  return { results: [...(saved.rows ?? [])].sort((a, b) => String(a[0]) < String(b[0]) ? -1 : String(a[0]) > String(b[0]) ? 1 : 0), pageSize,
    nextLimit: legacy && pageSize === 101 ? input.limit : pageSize };
}
