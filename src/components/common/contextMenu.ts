export function isTouchContextMenu(event: MouseEvent): boolean {
  if ("pointerType" in event && event.pointerType) return event.pointerType === "touch";
  return window.matchMedia("(hover: none) and (pointer: coarse)").matches;
}
