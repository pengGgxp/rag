"use client";

import { AnimatePresence, motion } from "motion/react";
import { scale, spring, transition } from "@animate-ui/react/utils/motion";
import { ReactNode } from "react";

/**
 * 项目统一的按压反馈。
 *
 * 数值直接取自 Animate UI 的动效令牌，避免在业务组件里散落临时弹簧参数
 * （见 docs/design-system.md 4.1）。
 */
export const springPress = {
  whileTap: { scale: scale.press },
  transition: spring.press,
} as const;

/** 整行或整张卡片的按压反馈，使用 `scale.choice`。 */
export const springChoice = {
  whileTap: { scale: scale.choice },
  transition: spring.selection,
} as const;

/** 提示通知的入场弹簧。 */
export const springToast = spring.toast;

/** 悬浮卡、气泡的入场弹簧。 */
export const springPop = spring.pop;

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
      transition={{ ...transition.reveal, delay }}
    >
      {children}
    </motion.div>
  );
}

export const Motion = motion;
export { AnimatePresence };
