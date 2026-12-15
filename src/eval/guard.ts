/**
 * saas-3.5 — WHERE THE EVALUATION MAY RUN (plan §1). Pure and free of database imports: the script
 * calls it BEFORE anything opens a connection, then points DATABASE_URL at mai_eval.
 *
 *  - only in staging (MAI_ENV=staging and Railway's environment not «production»);
 *  - only against a database named exactly mai_eval, on the same server as staging's own;
 *  - the evaluation's own OpenAI key (EVAL_OPENAI_API_KEY, the project with its 10 USD limit), never
 *    the engine's.
 */

export const EVAL_DATABASE = 'mai_eval';
export const EVAL_KEY_VAR = 'EVAL_OPENAI_API_KEY';

export class EvalRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EvalRefused';
  }
}

type Env = Record<string, string | undefined>;

export function assertStaging(env: Env): void {
  const mai = (env.MAI_ENV ?? '').trim().toLowerCase();
  const railway = (env.RAILWAY_ENVIRONMENT_NAME ?? '').trim().toLowerCase();
  if (mai !== 'staging') throw new EvalRefused('La evaluación solo corre con MAI_ENV=staging.');
  if (railway === 'production') throw new EvalRefused('La evaluación nunca corre en el entorno production de Railway.');
}

/** The staging server's URL with the database swapped for mai_eval. */
export function evalDatabaseUrl(mainUrl: string | undefined): string {
  let u: URL;
  try { u = new URL(mainUrl ?? ''); } catch { throw new EvalRefused('DATABASE_URL no es una URL válida.'); }
  if (!/^postgres(ql)?:$/.test(u.protocol)) throw new EvalRefused('DATABASE_URL no es de Postgres.');
  if (u.pathname.replace(/^\//, '') === EVAL_DATABASE) throw new EvalRefused('DATABASE_URL ya apunta a mai_eval: se espera la de staging.');
  u.pathname = `/${EVAL_DATABASE}`;
  return u.toString();
}

/** A URL the evaluation may write to: database mai_eval and nothing else. */
export function assertEvalTarget(url: string): void {
  let name = '';
  try { name = new URL(url).pathname.replace(/^\//, ''); } catch { /* refused below */ }
  if (name !== EVAL_DATABASE) throw new EvalRefused('El destino no es la base mai_eval.');
}

export function evalApiKey(env: Env): string {
  const key = (env[EVAL_KEY_VAR] ?? '').trim();
  if (!key) throw new EvalRefused(`Falta ${EVAL_KEY_VAR} (la clave del proyecto de OpenAI de la evaluación, con su límite de 10 USD).`);
  const engineKeys = [env.ENGINE_OPENAI_API_KEY, env.OPENAI_API_KEY].map((k) => (k ?? '').trim()).filter(Boolean);
  if (engineKeys.includes(key)) throw new EvalRefused(`${EVAL_KEY_VAR} es la misma clave del motor: se exige la del proyecto aparte.`);
  return key;
}
