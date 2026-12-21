/** The thread menu's «Passar para o TK Code» entry, kept free of app imports for the menu logic. */
import type { ContextMenuItem } from "@t3tools/contracts";

export const TKCODE_PASS_LABEL = "Passar para o TK Code";
export const TKCODE_PASS_MENU_ID = "pass-tkcode";

export function tkCodePassMenuItems<Id extends string>(
  available: boolean | undefined,
  icon?: string,
): ReadonlyArray<ContextMenuItem<Id>> {
  if (!available) return [];
  return [{ id: TKCODE_PASS_MENU_ID as Id, label: TKCODE_PASS_LABEL, ...(icon ? { icon } : {}) }];
}
