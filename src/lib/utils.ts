import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

/** Selected row in a side list (scan queue, settings rail): lifts off the
 *  rail as a raised card in both light and dark themes so it stays distinct
 *  from the hover state without sacrificing contrast. */
export const ACTIVE_ROW =
  "bg-white dark:bg-surface-overlay text-foreground shadow-[0_0_0_1px_hsl(var(--border)/0.75),0_1px_3px_rgb(0_0_0/0.07)] dark:shadow-[0_0_0_1px_hsl(var(--border-strong)/0.65),0_1px_3px_rgb(0_0_0/0.35)]";
