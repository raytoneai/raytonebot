// A referenced timer keeps node:test alive while production timers are unref'ed.
export async function withTestDeadline<T>(result: Promise<T>, label: string, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([result, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} did not settle within ${ms}ms`)), ms);
    })]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
