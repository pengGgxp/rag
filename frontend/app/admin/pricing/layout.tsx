"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import type { ReactNode } from "react";

const sections = [
  { href: "/admin/pricing", label: "模型定价" },
  { href: "/admin/pricing/template", label: "平台价格" },
];

export default function PricingLayout({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  return <>
    <nav className="admin-section-nav" aria-label="定价管理">
      {sections.map(({ href, label }) => <Link key={href} href={href}
        aria-current={pathname === href ? "page" : undefined}>{label}</Link>)}
    </nav>
    {children}
  </>;
}
