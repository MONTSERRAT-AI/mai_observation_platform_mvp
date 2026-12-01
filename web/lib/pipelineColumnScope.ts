import type { LostReason, OpportunityStage, OpportunityStatus, PipelinePageFilters, PipelineTab } from "@worker/db/repositories/pipeline.js";
import { isOriginGroupKey, kindsForGroup } from "./originDisplay";
import { isUuid } from "./clientModuleValidation";

/**
 * pipeline-board-2 §1 — the exact scope a board column loads under. The page resolves the URL once
 * (period → ISO bounds in the business timezone, validated campaign/ad, tab, search…) and hands this
 * plain object to the board; every column request sends it back to the server action, which
 * re-validates it here. So the columns load the same set the header counts, and a rolling period
 * does not drift between the page render and a later "load more".
 */
export interface PipelineColumnScope {
  origin: string;
  campaign: string;
  ad: string;
  openedFrom: string;
  openedTo: string;
  status: string;
  q: string;
  stage: string;
  tab: PipelineTab;
  loss: string;
  test: boolean;
}

const STAGES: OpportunityStage[] = ["lead", "qualified", "booked", "attended", "paid"];
const STATUSES: OpportunityStatus[] = ["open", "won", "lost"];
const TABS: PipelineTab[] = ["all", "reply", "waiting", "lost"];
const REASONS: LostReason[] = ["precio", "horario", "no_respondio", "no_asistio", "otro"];
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

export function isBoardStage(v: unknown): v is OpportunityStage {
  return typeof v === "string" && (STAGES as string[]).includes(v);
}

/** Untrusted scope (from the client) → repository filters. Unknown/malformed values are dropped,
 *  never errors — the same "unknown → no filter" rule the page applies to the URL. */
export function parseColumnScope(input: unknown): PipelinePageFilters {
  const s = (input && typeof input === "object" ? input : {}) as Partial<Record<keyof PipelineColumnScope, unknown>>;
  const str = (v: unknown, max = 200) => (typeof v === "string" ? v.trim().slice(0, max) : "");
  const origin = str(s.origin);
  const search = str(s.q);
  return {
    originKinds: isOriginGroupKey(origin) ? kindsForGroup(origin) : undefined,
    campaignId: isUuid(s.campaign) ? s.campaign : undefined,
    adId: isUuid(s.ad) ? s.ad : undefined,
    openedFrom: typeof s.openedFrom === "string" && ISO.test(s.openedFrom) ? s.openedFrom : undefined,
    openedTo: typeof s.openedTo === "string" && ISO.test(s.openedTo) ? s.openedTo : undefined,
    status: (STATUSES as unknown[]).includes(s.status) ? (s.status as OpportunityStatus) : undefined,
    search: search || undefined,
    stage: isBoardStage(s.stage) ? s.stage : undefined,
    tab: (TABS as unknown[]).includes(s.tab) ? (s.tab as PipelineTab) : "all",
    lossReason: (REASONS as unknown[]).includes(s.loss) ? (s.loss as LostReason) : undefined,
    includeTest: s.test === true,
  };
}

/** A stable key for "the columns must start over" — any change of scope resets every column. */
export function columnScopeKey(scope: PipelineColumnScope): string {
  return JSON.stringify([scope.origin, scope.campaign, scope.ad, scope.openedFrom, scope.openedTo, scope.status, scope.q, scope.stage, scope.tab, scope.loss, scope.test]);
}
