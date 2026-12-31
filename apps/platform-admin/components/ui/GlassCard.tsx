import type { HTMLAttributes } from "react";

/** A see-through card with a blurred background (the "glass" style). */
export function GlassCard({ className = "", ...rest }: HTMLAttributes<HTMLDivElement>) {
  return <div className={`glass p-6 ${className}`} {...rest} />;
}
