import {test} from 'node:test';
import assert from 'node:assert/strict';
import {isResultsQaEnvironment,parseResultsQaState} from '../../web/lib/resultsQaPolicy.js';
const local={RESULTS_QA:'1',DATABASE_URL:'postgresql://fixture:fixture@127.0.0.1:5432/montserrat_ui_a1b2c3d4',TEST_DATABASE_URL:'postgresql://fixture:fixture@127.0.0.1:5432/montserrat_ui_a1b2c3d4',BETTER_AUTH_URL:'http://localhost:3010'};
test('visual fixtures require an explicit flag and the matching disposable loopback database',()=>{
  assert.equal(isResultsQaEnvironment(local),true);
  for(const override of [{RESULTS_QA:undefined},{DATABASE_URL:'postgresql://fixture:fixture@example.test/real'},{TEST_DATABASE_URL:undefined},{BETTER_AUTH_URL:'https://app.example.test'},{RAILWAY_ENVIRONMENT_ID:'deployed'},{VERCEL_ENV:'production'},{DATABASE_URL:local.DATABASE_URL.replace('montserrat_ui_a1b2c3d4','production'),TEST_DATABASE_URL:local.TEST_DATABASE_URL.replace('montserrat_ui_a1b2c3d4','production')}])assert.equal(isResultsQaEnvironment({...local,...override}),false);
});
test('visual states are a closed set; arbitrary public inputs never enable a fixture',()=>{
  assert.equal(parseResultsQaState('partial'),'partial');assert.equal(parseResultsQaState('error'),'error');assert.equal(parseResultsQaState('anything'),'normal');
  assert.equal(isResultsQaEnvironment({qaState:'normal',qaMoney:'1'}),false);
});
