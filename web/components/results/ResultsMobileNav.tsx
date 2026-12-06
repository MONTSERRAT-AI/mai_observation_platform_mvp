'use client';
import Link from 'next/link';
import {useSidebar} from '@/components/SidebarContext';
export type ResultsPage='my-day'|'pipeline'|'occupancy'|'sales'|'performance';
const screens:Record<ResultsPage,{label:string;path:string}>={'my-day':{label:'Mi día',path:'/scheduling/mi-dia'},pipeline:{label:'Pipeline',path:'/pipeline'},occupancy:{label:'Ocupación',path:'/scheduling/ocupacion'},sales:{label:'Ventas',path:'/scheduling/ventas'},performance:{label:'Rendimiento',path:'/scheduling/rendimiento'}};
export function ResultsMobileNav({clientId,current,pages}:{clientId:string;current:ResultsPage;pages:ResultsPage[]}) {
  const {setMobileOpen}=useSidebar();
  return <nav className="rs-mobile-nav" aria-label="Resultados del negocio">
    <button className="rs-menu" type="button" aria-label="Abrir menú lateral" onClick={()=>setMobileOpen(true)}><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden><path d="M4 7h16M4 12h16M4 17h16"/></svg></button>
    <div className="rs-mobile-tabs">{pages.map(page=><Link key={page} href={`/clients/${clientId}${screens[page].path}`} aria-current={page===current?'page':undefined}>{screens[page].label}</Link>)}</div>
  </nav>;
}
