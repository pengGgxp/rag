"use client";

import { useId, useRef, type ComponentPropsWithoutRef } from "react";
import { Search, X } from "lucide-react";
import { useMotionTokens, useShouldReduceMotion } from "@animate-ui/react/utils/motion";
import { Motion, springPress } from "./motion";
import styles from "./search-input.module.css";

type SearchInputProps = Omit<ComponentPropsWithoutRef<"input">, "type" | "value" | "aria-label"> & {
  label: string;
  value: string;
  onClear: () => void;
};

export function SearchInput({ label, value, onClear, className, ...inputProps }: SearchInputProps) {
  const input = useRef<HTMLInputElement>(null);
  const generatedId = useId();
  const inputId = inputProps.id ?? generatedId;
  const reducedMotion = useShouldReduceMotion();
  const { transition } = useMotionTokens();
  return <div className={[styles.field, className].filter(Boolean).join(" ")}>
    <label htmlFor={inputId} className={styles.icon} aria-hidden="true"><Search size={16} /></label>
    <input {...inputProps} id={inputId} ref={input} type="search" data-search-input aria-label={label} value={value} className={styles.input} />
    <div className={styles.clearSlot}>
      {!!value && <Motion.button type="button" className={styles.clear} aria-label="清除搜索" title="清除搜索"
        {...springPress}
        initial={reducedMotion ? false : { opacity: 0 }} animate={{ opacity: 1 }}
        transition={{ ...springPress.transition, opacity: reducedMotion ? transition.instant : transition.fade }}
        onClick={() => { onClear(); input.current?.focus({ preventScroll: true }); }}>
        <X size={16} aria-hidden="true" />
      </Motion.button>}
    </div>
  </div>;
}
