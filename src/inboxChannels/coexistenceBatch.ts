import {metaObject as obj,metaList as list,type MetaCoexistenceEvent} from './coexistenceWebhook.js';

/** A checkpoint contains only the unprocessed remainder. Original event identity stays in the queue.
 * Provider progress is exposed after the corresponding chunk has actually been imported. */
export function takeCoexistenceBatch(field:MetaCoexistenceEvent['field'],value:Record<string,unknown>,limit=100):{batch:Record<string,unknown>;remaining:Record<string,unknown>|null;count:number}{
  const size=Math.min(100,Math.max(1,limit));
  if(field==='smb_app_state_sync'){
    const all=list(value.state_sync),head=all.slice(0,size),tail=all.slice(size);
    return {batch:{...value,state_sync:head},remaining:tail.length?{...value,state_sync:tail}:null,count:head.length};
  }
  if(field!=='history')return {batch:value,remaining:null,count:1};
  const head:Record<string,unknown>[]=[],tail:Record<string,unknown>[]=[];let count=0;
  for(const rawChunk of list(value.history)){
    const chunk=obj(rawChunk),used:Record<string,unknown>[]=[],left:Record<string,unknown>[]=[];
    for(const rawThread of list(chunk.threads)){
      const thread=obj(rawThread),messages=list(thread.messages),n=Math.min(messages.length,size-count);
      if(n>0||messages.length===0)used.push({...thread,messages:messages.slice(0,n)});
      if(n<messages.length)left.push({...thread,messages:messages.slice(n)});
      count+=n;
    }
    if(used.length||!list(chunk.threads).length)head.push({...chunk,metadata:{...obj(chunk.metadata),...(left.length?{progress:0}:{})},threads:used});
    if(left.length)tail.push({...chunk,threads:left});
  }
  return {batch:{...value,history:head},remaining:tail.length?{...value,messages:[],history:tail}:null,count};
}
