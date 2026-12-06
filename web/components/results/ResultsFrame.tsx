import {can,getAccessScope} from '@/lib/access';
import {isClientModuleEnabled} from '@worker/db/repositories/clientModules.js';
import {ResultsMobileNav,type ResultsPage} from './ResultsMobileNav';
import './results.css';

/** The latest application sidebar stays intact. Only the content's mobile strip
 * comes from the reference; links mirror the actual pages' server permissions. */
export async function ResultsFrame({clientId,current,children}:{clientId:string;current:ResultsPage;children:React.ReactNode}) {
  const scope=await getAccessScope();
  // Navigation is optional once the page has authorized its own content. A
  // failed module lookup must not replace its recoverable calculation error.
  const modules=await Promise.allSettled([
    isClientModuleEnabled(scope.tenantId,clientId,'crm'),
    isClientModuleEnabled(scope.tenantId,clientId,'scheduling'),
  ]);
  const [crm,scheduling]=modules.map(r=>r.status==='fulfilled'&&r.value);
  const pages:ResultsPage[]=[];
  // fase-4b: a professional's home first (web/lib/myDayData.ts: bound + performance.own + agenda.view).
  if(scheduling&&scope.schedulingStaffId&&can(scope,'performance.own',clientId)&&can(scope,'agenda.view',clientId)) pages.push('my-day');
  if(crm&&can(scope,'pipeline.view',clientId)) pages.push('pipeline');
  if(scheduling&&can(scope,'agenda.view',clientId)) pages.push('occupancy','sales');
  // fase-4: the same rule as web/lib/performanceAccess.ts (a bound professional: performance.own).
  if(scheduling&&(scope.schedulingStaffId?can(scope,'performance.own',clientId):can(scope,'analytics.view',clientId))) pages.push('performance');
  return <div className="rs-frame rs-surface" data-integrated-nav="">
    <ResultsMobileNav clientId={clientId} current={current} pages={pages}/>
    <div className="rs-slot">{children}</div>
  </div>;
}
