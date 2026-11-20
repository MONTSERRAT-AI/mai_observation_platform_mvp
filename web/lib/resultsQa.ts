import 'server-only';
import { isResultsQaEnvironment,parseResultsQaState } from './resultsQaPolicy';
export type {ResultsQaState} from './resultsQaPolicy';

export function resultsQaEnabled():boolean {return isResultsQaEnvironment(process.env);}
export function resultsQaState(params:Record<string,unknown>={} ) {return resultsQaEnabled()?parseResultsQaState(params.qaState):'normal';}
/** QA may reduce an existing capability, never grant it. Real access gates still run. */
export function resultsQaCanMoney(actual:boolean,params:Record<string,unknown>={}):boolean {
  return actual&&!(resultsQaEnabled()&&params.qaMoney==='0');
}
