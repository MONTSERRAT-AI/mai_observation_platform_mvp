import { isStagingEnv } from "@worker/egress.js";

/** The visible half of the staging kill switch (src/egress.ts): drawn on EVERY page — app, auth and
 *  the public booking page — whenever this process is staging, so nobody mistakes the copy for the
 *  real thing. Renders nothing in production. Server component: reads the env per request. */
export const STAGING_BANNER_TEXT = "Entorno de pruebas — los datos son una copia; nada sale de aquí";

export function StagingBanner() {
  if (!isStagingEnv()) return null;
  return (
    <div
      role="status"
      data-staging-banner
      className="shrink-0 bg-[var(--warn-rule)] px-4 py-1.5 text-center text-[13px] font-semibold leading-snug text-black"
    >
      {STAGING_BANNER_TEXT}
    </div>
  );
}
