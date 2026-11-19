import type { ChannelKind } from '@worker/inboxChannels/types.js';

export const CHANNEL_LABEL:Record<ChannelKind,string> = {whatsapp:'WhatsApp',instagram:'Instagram',messenger:'Messenger'};
export function ChannelIcon({kind,className='size-4'}:{kind:ChannelKind;className?:string}) {
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden>
    {kind==='instagram'?<><rect x="3.5" y="3.5" width="17" height="17" rx="5"/><circle cx="12" cy="12" r="4"/><circle cx="17.2" cy="6.8" r=".6" fill="currentColor"/></>:kind==='messenger'?<><path d="M4 19.5l.8-4A8.5 8.5 0 1 1 8 20z"/><path d="m6.5 14 4-5 3 3 4-2-4 5-3-3z"/></>:<><path d="M4 20l1-4A8.5 8.5 0 1 1 8 20z"/><path d="m9 7-1 1c-.8 3 3.5 7.2 6.4 6.4l1.1-1-2.4-1.3-1 1c-1.5-.7-2.5-1.7-3.2-3.2l1-1z"/></>}
  </svg>;
}
export function ChannelBadge({kind}:{kind:ChannelKind}) {
  // The channel seal on the avatar: the 16 px brand mark inside a 2 px ring of the surface.
  return <span title={CHANNEL_LABEL[kind]} aria-label={CHANNEL_LABEL[kind]} className="absolute -bottom-0.5 -right-1 inline-flex rounded-full bg-surface p-[2px]"><ChannelMark kind={kind} size={16}/></span>;
}
/** Brand mark of each channel (filled tile + white glyph), as in the design handoff: WhatsApp
 *  #25D366, Instagram #FEC053→#F2203E→#5258CF, Messenger #0866FF→#A033FF. Decorative only:
 *  every use sits next to the channel's name or carries its own label. */
export function ChannelMark({kind,size=18,className=''}:{kind:ChannelKind;size?:number;className?:string}) {
  const id=`cm-${kind}`;
  return <svg aria-hidden width={size} height={size} viewBox="0 0 24 24" className={`shrink-0 ${className}`}>
    {kind==='whatsapp'?<><rect width="24" height="24" rx="12" fill="#25D366"/><path d="M6.2 17.8l.9-2.9A6.3 6.3 0 1 1 9.4 17z" fill="none" stroke="#fff" strokeWidth="1.6" strokeLinejoin="round"/><path d="M9.7 9.3c.2 1.8 1.8 3.7 3.8 4.3l.9-.9 1.2.6-.3 1.1c-2.9 0-5.8-2.9-5.8-5.7l1.1-.3.6 1.2z" fill="#fff"/></>
    :kind==='instagram'?<><defs><linearGradient id={id} x1="0" y1="1" x2="1" y2="0"><stop offset="0" stopColor="#FEC053"/><stop offset=".5" stopColor="#F2203E"/><stop offset="1" stopColor="#5258CF"/></linearGradient></defs><rect width="24" height="24" rx="7" fill={`url(#${id})`}/><rect x="6" y="6" width="12" height="12" rx="3.6" fill="none" stroke="#fff" strokeWidth="1.6"/><circle cx="12" cy="12" r="2.8" fill="none" stroke="#fff" strokeWidth="1.6"/><circle cx="15.6" cy="8.4" r=".9" fill="#fff"/></>
    :<><defs><linearGradient id={id} x1="0" y1="1" x2="1" y2="0"><stop offset="0" stopColor="#0866FF"/><stop offset="1" stopColor="#A033FF"/></linearGradient></defs><rect width="24" height="24" rx="12" fill={`url(#${id})`}/><path d="M12 5.5c-3.7 0-6.5 2.7-6.5 6.2 0 1.9.8 3.5 2.2 4.6v2.2l2-1.1c.7.2 1.5.3 2.3.3 3.7 0 6.5-2.7 6.5-6.2S15.7 5.5 12 5.5z" fill="#fff"/><path d="M8.3 13.6l2.4-2.5 1.4 1.3 2.2-1.3-2.4 2.5-1.4-1.3z" fill="#0866FF" stroke="#0866FF" strokeWidth=".6" strokeLinejoin="round"/></>}
  </svg>;
}
/** The channel's name in its colour (never colour alone: the text is the name). */
export const CHANNEL_TEXT:Record<ChannelKind,string>={whatsapp:'text-[#128C4A] dark:text-[#3BD07A]',instagram:'text-[#D62976] dark:text-[#F06AAE]',messenger:'text-[#0866FF] dark:text-[#5B9BFF]'};
