'use server';
import {revalidatePath} from 'next/cache';
import {requireFullAccessForAction} from './access';
import {nativeCostRecordSchema} from '@worker/analytics/nativeAssistantCostRecords.js';
import {allocateNativeAssistantSharedCost,reconcileNativeAssistantCharge,registerNativeAssistantMetaTariff} from '@worker/db/repositories/nativeAssistantUsage.js';

/** Append verified evidence only. An owner of a business cannot edit tariffs or allocate pools. */
export async function registerNativeAssistantCostRecord(raw:string):Promise<{ok:true}|{ok:false;error:string}>{
  const scope=await requireFullAccessForAction();
  if(typeof raw!=='string'||Buffer.byteLength(raw)>32768)return{ok:false,error:'El registro es demasiado grande.'};
  let value:unknown;try{value=JSON.parse(raw);}catch{return{ok:false,error:'Revisa el formato JSON del registro.'};}
  const parsed=nativeCostRecordSchema.safeParse(value);
  if(!parsed.success)return{ok:false,error:'El registro está incompleto o contiene campos inválidos. Usa el formato de la guía de operación.'};
  const {kind,...data}=parsed.data;
  try{
    const context={tenantId:scope.tenantId,actorUserId:scope.userId};
    if(kind==='meta_tariff')await registerNativeAssistantMetaTariff({...data,...context} as Parameters<typeof registerNativeAssistantMetaTariff>[0]);
    else if(kind==='charge')await reconcileNativeAssistantCharge({...data,...context} as Parameters<typeof reconcileNativeAssistantCharge>[0]);
    else await allocateNativeAssistantSharedCost({...data,...context} as Parameters<typeof allocateNativeAssistantSharedCost>[0]);
    revalidatePath('/costos-ia');return{ok:true};
  }catch{return{ok:false,error:'No se guardó. Comprueba el negocio y la cuenta, las fechas y la fuente. Una tarifa solapada o un fondo ya repartido no se vuelven a registrar.'};}
}
