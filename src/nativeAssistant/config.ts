/** Optional configuration is deliberately separate from Gallery's runtime config/logging. */
export interface NativeAssistantConfiguration {
  webhookUrl:string;webhookSecret:string;jobSecret:string;engineId:string;model:string;n8nConnectionId:string|null;
}
export function readNativeAssistantConfiguration(env:Record<string,string|undefined>=process.env):NativeAssistantConfiguration|null {
  if(env.NATIVE_ASSISTANT_ENABLED!=='true')return null;
  const webhookSecret=env.NATIVE_ASSISTANT_N8N_AUTH_TOKEN??'',jobSecret=env.NATIVE_ASSISTANT_JOB_SECRET??'';
  const model=env.NATIVE_ASSISTANT_MODEL??'',engineId=env.NATIVE_ASSISTANT_ENGINE_ID??'';
  if(webhookSecret.length<32||jobSecret.length<32||!/^[-a-zA-Z0-9_.:/]{1,120}$/.test(model)||!/^[-a-zA-Z0-9_.]{1,100}$/.test(engineId))return null;
  try{
    const u=new URL(env.NATIVE_ASSISTANT_N8N_WEBHOOK_URL??'');
    const local=env.NODE_ENV==='test'&&['127.0.0.1','localhost','[::1]'].includes(u.hostname);
    if((u.protocol!=='https:'&&!local)||u.username||u.password||u.hash||u.search||u.port&&!local&&u.port!=='443')return null;
    const connection=env.NATIVE_ASSISTANT_N8N_CONNECTION_ID??null;
    if(connection&&!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(connection))return null;
    return {webhookUrl:u.href,webhookSecret,jobSecret,engineId,model,n8nConnectionId:connection};
  }catch{return null;}
}
