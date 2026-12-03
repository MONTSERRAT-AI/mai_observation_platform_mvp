import { pool } from '../db/client.js';
import {
  applyReplyEvidence,
  previewReplyEvidence,
  type CoverageRow,
  type ProposedMapping,
} from '../analytics/replyEvidenceMappings.js';

/**
 * data-3 — configure the bot-reply evidence roles of ONE workflow and see the coverage they give.
 *
 *   npm run reply-evidence:mappings -- --tenant=<uuid> --workflow=<n8n workflow id> \
 *     --from=<ISO> --to=<ISO> \
 *     [--record="<node name>:<path>"] [--channel="<node name>:<path>"] [--fallback="<node name>:<path>"] \
 *     [--apply]
 *
 *   --record    reply_record_id: the platform message id the workflow got back when it reported the reply
 *   --channel   reply_channel_id: the channel's id for the delivered reply (WhatsApp wamid)
 *   --fallback  conversation_id_fallback: the conversation id when conversation_id is empty
 *   (the path is the dotted path inside that node's output; the LAST ':' separates node and path)
 *
 * DRY-RUN by default: a READ ONLY transaction — the current mappings, the coverage now, and the
 * coverage the value dashboard would show with the proposed mappings. Writes nothing.
 * --apply upserts the given roles (the settings screen's writer). Reads DATABASE_URL. Prints ids
 * and counts only — never message text, names or phone numbers.
 */
function arg(name: string): string | undefined {
  const hit = process.argv.find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (!hit) return undefined;
  return hit.includes('=') ? hit.slice(hit.indexOf('=') + 1) : 'true';
}

function target(): string {
  try {
    const u = new URL(process.env.DATABASE_URL ?? '');
    return `${u.hostname}:${u.port || '5432'}${u.pathname}`;
  } catch {
    return '(DATABASE_URL not parseable)';
  }
}

function nodePath(role: ProposedMapping['role'], v: string | undefined): ProposedMapping | null {
  if (v === undefined) return null;
  const i = v.lastIndexOf(':');
  if (i <= 0 || i === v.length - 1) throw new Error(`${role}: expected "<node name>:<path>"`);
  return { role, nodeName: v.slice(0, i), jsonPath: v.slice(i + 1) };
}

const fmt = (c: CoverageRow | null): string =>
  c === null
    ? 'unknown (no reply-id role mapped, or no reply sent in the period)'
    : `${c.respuestas_registradas} of ${c.respuestas_enviadas} sent replies registered = ${c.p_respuesta_bot === null ? 'unknown' : `${(c.p_respuesta_bot * 100).toFixed(1)} %`}`;

async function main(): Promise<void> {
  const apply = arg('apply') === 'true';
  const tenantId = arg('tenant');
  const workflowId = arg('workflow');
  const from = arg('from');
  const to = arg('to');
  if (!tenantId || !/^[0-9a-f-]{36}$/i.test(tenantId)) throw new Error('--tenant=<uuid> is required');
  if (!workflowId) throw new Error('--workflow=<n8n workflow id> is required');
  if (!from || !to || Number.isNaN(Date.parse(from)) || Number.isNaN(Date.parse(to))) throw new Error('--from and --to (ISO datetimes) are required');
  const proposed = [
    nodePath('reply_record_id', arg('record')),
    nodePath('reply_channel_id', arg('channel')),
    nodePath('conversation_id_fallback', arg('fallback')),
  ].filter((p): p is ProposedMapping => p !== null);

  const out: string[] = [`=== data-3 reply evidence mappings — ${apply ? 'APPLY' : 'DRY-RUN (read-only)'} — ${target()} — workflow ${workflowId} ===`];
  const before = await previewReplyEvidence({ tenantId, workflowId, from, to, proposed });
  out.push(`client: ${before.clientId}`, 'current conversation mappings:');
  for (const m of before.current) out.push(`  ${m.role.padEnd(26)} ${m.node_name ?? '(none)'} → ${m.json_path}`);
  out.push('proposed:');
  for (const p of proposed) out.push(`  ${p.role.padEnd(26)} ${p.nodeName} → ${p.jsonPath}`);
  if (proposed.length === 0) out.push('  (none)');
  out.push(`period [${from}, ${to})`, `bot-reply coverage now:            ${fmt(before.coverageNow)}`, `with the proposed mappings:        ${fmt(before.coverageWithProposed)}`);
  if (apply) {
    const n = await applyReplyEvidence({ tenantId, workflowId, proposed });
    const after = await previewReplyEvidence({ tenantId, workflowId, from, to, proposed: [] });
    out.push(`written: ${n} mapping(s)`, `bot-reply coverage after apply:    ${fmt(after.coverageNow)}`);
  } else {
    out.push('nothing written (dry-run). Re-run with --apply to write the proposed mappings.');
  }
  // eslint-disable-next-line no-console
  console.log(out.join('\n'));
}

main()
  .catch((err: unknown) => {
    // eslint-disable-next-line no-console
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
