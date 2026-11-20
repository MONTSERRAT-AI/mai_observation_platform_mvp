import {connection} from 'next/server';
import {ChannelsPanel} from '@/components/inbox/ChannelsPanel';
import {requireClientModulePage} from '@/lib/clientModuleAccess';
import {readChannelSettings} from '@/lib/channelAccess';

export default async function ChannelsPage({params}:{params:Promise<{clientId:string}>}){
  await connection();
  const {clientId}=await params;
  const {scope,client}=await requireClientModulePage(clientId,'inbox','inbox.view');
  const settings=await readChannelSettings(scope,clientId);
  return <ChannelsPanel key={clientId} clientId={clientId} clientName={client.name}
    initialAccounts={settings.accounts} initialAvailability={settings.availability}
    initialLegacyLines={settings.legacyLines} canManage={settings.canManage} canDeclareLegacy={settings.canDeclareLegacy}/>;
}
