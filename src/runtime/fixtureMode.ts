export function fixturesRequested(search: string, development: boolean): boolean {
  const query = new URLSearchParams(search);
  if (query.get("stream")?.trim()) return true;
  const devtools = query.get("devtools")?.trim();
  return development && (devtools === "1" || devtools === "true");
}
