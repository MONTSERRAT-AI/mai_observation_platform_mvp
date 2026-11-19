import type { ChannelKind } from '@worker/inboxChannels/types.js';

export const CHANNEL_LABEL:Record<ChannelKind,string> = {whatsapp:'WhatsApp',instagram:'Instagram',messenger:'Messenger'};
export function ChannelIcon({kind,className='size-4'}:{kind:ChannelKind;className?:string}) {
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden>
    {kind==='instagram'?<><rect x="3.5" y="3.5" width="17" height="17" rx="5"/><circle cx="12" cy="12" r="4"/><circle cx="17.2" cy="6.8" r=".6" fill="currentColor"/></>:kind==='messenger'?<><path d="M4 19.5l.8-4A8.5 8.5 0 1 1 8 20z"/><path d="m6.5 14 4-5 3 3 4-2-4 5-3-3z"/></>:<><path d="M4 20l1-4A8.5 8.5 0 1 1 8 20z"/><path d="m9 7-1 1c-.8 3 3.5 7.2 6.4 6.4l1.1-1-2.4-1.3-1 1c-1.5-.7-2.5-1.7-3.2-3.2l1-1z"/></>}
  </svg>;
}
export function ChannelBadge({kind}:{kind:ChannelKind}) {
  return <span title={CHANNEL_LABEL[kind]} aria-label={CHANNEL_LABEL[kind]} className={`absolute -bottom-1 -right-1 inline-flex size-[19px] items-center justify-center rounded-full border-2 border-surface text-white ${kind==='whatsapp'?'bg-[#289b58]':kind==='instagram'?'bg-[#b53b91]':'bg-[#3478e5]'}`}><ChannelIcon kind={kind} className="size-3"/></span>;
}
