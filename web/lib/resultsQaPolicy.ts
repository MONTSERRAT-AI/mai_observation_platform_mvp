/** A visual fixture can only run in the deliberately-created disposable local DB.
 * This is never selected by a public query parameter or a deployed environment. */
export function isResultsQaEnvironment(env: Record<string,string|undefined>): boolean {
  if(env.RESULTS_QA!=='1'||!env.DATABASE_URL||env.DATABASE_URL!==env.TEST_DATABASE_URL) return false;
  if(env.RAILWAY_ENVIRONMENT_ID||env.VERCEL_ENV||env.RENDER) return false;
  try {
    const db=new URL(env.DATABASE_URL),app=new URL(env.BETTER_AUTH_URL??'');
    const local=(host:string)=>['127.0.0.1','localhost','[::1]'].includes(host);
    return ['postgres:','postgresql:'].includes(db.protocol)&&local(db.hostname)&&/^\/montserrat_ui_[a-f0-9]{8}$/.test(db.pathname)&&local(app.hostname);
  } catch {return false;}
}
export type ResultsQaState='normal'|'empty'|'partial'|'error'|'loading';
export function parseResultsQaState(value:unknown):ResultsQaState {
  return ['empty','partial','error','loading'].includes(String(value))?value as ResultsQaState:'normal';
}
