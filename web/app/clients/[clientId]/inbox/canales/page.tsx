import {connection} from 'next/server';
import {ChannelsPanel} from '@/components/inbox/ChannelsPanel';
import {requireClientModulePage} from '@/lib/clientModuleAccess';
import {can} from '@/lib/access';
import {listChannelAccounts} from '@worker/db/repositories/inboxChannels.js';
import {channelAvailability} from '@worker/inboxChannels/meta.js';

export default async function ChannelsPage({params}:{params:Promise<{clientId:string}>}){
  await connection();
  const {clientId}=await params;
  const {scope}=await requireClientModulePage(clientId,'inbox','inbox.view');
  return <ChannelsPanel clientId={clientId} initialAccounts={await listChannelAccounts(scope.tenantId,clientId)}
    initialAvailability={channelAvailability()} canManage={can(scope,'inbox.channels.manage',clientId)}/>;
}
