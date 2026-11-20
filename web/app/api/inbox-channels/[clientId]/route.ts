import { readChannelSettings, withChannelAccess } from '@/lib/channelAccess';

export async function GET(req:Request,{params}:{params:Promise<{clientId:string}>}){
  const {clientId}=await params;
  return withChannelAccess(req,clientId,{mutation:false},async(ctx)=>Response.json(
    await readChannelSettings(ctx.scope, clientId), {headers:{'Cache-Control':'private, no-store'}}));
}
