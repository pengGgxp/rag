"use client";

import { AnimatePresence, motion } from "motion/react";
import { ReactNode } from "react";

export const springPress = {
  whileTap: { scale: 0.97 },
  transition: { type: "spring", stiffness: 550, damping: 30 },
} as const;

export const springChoice = {
  whileTap: { scale: 0.985 },
  transition: { type: "spring", stiffness: 450, damping: 28 },
} as const;

export const springToast = {
  type: "spring",
  stiffness: 280,
  damping: 24,
} as const;

export const springPop = {
  type: "spring",
  stiffness: 420,
  damping: 30,
} as const;

export function PageReveal({
  children,
  className,
  delay = 0,
}: {
  children: ReactNode;
  className?: string;
  delay?: number;
}) {
  return (
    <motion.div
      className={className}
      initial={{ opacity: 0, y: 10 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.3, delay, ease: [0.22, 1, 0.36, 1] }}
    >
      {children}
    </motion.div>
  );
}

export const Motion = motion;
export { AnimatePresence };
