"use client";

import Link from "next/link";
import type { ReactNode } from "react";
import { buttonClass } from "@/components/ui/controls";

/** A quiet header link styled as a button. A client component because `buttonClass` lives in the
 *  client-only controls module (a server page cannot call it). */
export function HeaderLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <Link href={href} className={buttonClass({ size: "sm", variant: "tertiary" })}>
      {children}
    </Link>
  );
}
