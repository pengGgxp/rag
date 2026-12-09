"use client";

import { Suspense } from "react";
import { ExtensionDirectory, ExtensionDirectoryFallback } from "../../features/extensions/extension-list/extension-directory";

export default function ExtensionsPage() {
  return <Suspense fallback={<ExtensionDirectoryFallback />}>
    <ExtensionDirectory />
  </Suspense>;
}
