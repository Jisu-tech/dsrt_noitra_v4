/** Describe the persisted outcome without claiming task-level quality or savings. */
export function releasedAmplificationStatusV1(resultReleased: boolean): string | null {
  return resultReleased ? "Evaluated answer released" : null;
}
