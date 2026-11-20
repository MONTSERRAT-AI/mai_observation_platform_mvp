import { listChannelAccounts } from '@worker/db/repositories/inboxChannels.js';
import { channelAvailability } from '@worker/inboxChannels/meta.js';
import { can } from '@/lib/access';
import { withChannelAccess } from '@/lib/channelAccess';

export async function GET(req:Request,{params}:{params:Promise<{clientId:string}>}){
  const {clientId}=await params;
  return withChannelAccess(req,clientId,{mutation:false},async(ctx)=>Response.json({accounts:await listChannelAccounts(ctx.tenantId,clientId),
    availability:channelAvailability(),canManage:can(ctx.scope,'inbox.channels.manage',clientId)},{headers:{'Cache-Control':'private, no-store'}}));
}
