"use client";

import { Suspense } from "react";
import { ExtensionDirectory, ExtensionDirectoryFallback } from "../../../../features/extensions/extension-list/extension-directory";

export default function SkillMarketPage() {
  return <Suspense fallback={<ExtensionDirectoryFallback />}>
    <ExtensionDirectory initialView="market" marketRoute />
  </Suspense>;
}
