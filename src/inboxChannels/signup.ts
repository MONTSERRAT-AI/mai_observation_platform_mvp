/** Safe browser contract. Tokens and OAuth codes never enter a session-info event. */
export type EmbeddedSignupVersion = 'v4' | 'v5';
const obj=(v:unknown):Record<string,unknown>=>v&&typeof v==='object'&&!Array.isArray(v)?v as Record<string,unknown>:{};
export function embeddedSignupExtras(version:EmbeddedSignupVersion,coexistence:boolean):Record<string,unknown>{
  return version==='v5'
    ?{version:'v5',...(coexistence?{}:{features:[{name:'whatsapp_business_app_onboarding',enabled:false}]})}
    :{version:'v4',setup:{},sessionInfoVersion:'3',...(coexistence?{featureType:'whatsapp_business_app_onboarding'}:{})};
}
export function parseEmbeddedSignupAssets(payload:unknown):{wabaId:string;phoneNumberId:string;businessApp:boolean}|null{
  const data=obj(payload),assets=obj(data.data);
  if(data.type!=='WA_EMBEDDED_SIGNUP'||!['FINISH','FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING'].includes(String(data.event)))return null;
  const ids=Array.isArray(assets.messaging_account_ids)?assets.messaging_account_ids:[];
  const wabaId=typeof assets.waba_id==='string'?assets.waba_id:ids.length===1?ids[0]:null;
  if(typeof wabaId!=='string'||!/^\d{1,80}$/.test(wabaId)||typeof assets.phone_number_id!=='string'||!/^\d{1,80}$/.test(assets.phone_number_id))return null;
  return {wabaId,phoneNumberId:assets.phone_number_id,businessApp:data.event==='FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING'||assets.is_on_biz_app===true};
}
