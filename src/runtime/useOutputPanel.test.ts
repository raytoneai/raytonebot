import assert from "node:assert/strict";
import { test } from "node:test";
import { removeOutputPanelItems, sameOutputPanelItem } from "./useOutputPanel.ts";

const live = (id: string) => ({ id, kind: "file" as const, title: "report.md", workspacePath: "/work/report.md" });
const saved = (id: string) => ({ ...live("artifact:" + id), artifactId: id, versionSelection: "version" as const });

test("output tabs merge ordinary live paths but keep distinct saved versions", () => {
  assert.equal(sameOutputPanelItem(live("file:report.md"), live("file:report.md")), true);
  assert.equal(sameOutputPanelItem(live("file:old"), live("file:new")), true);
  assert.equal(sameOutputPanelItem(saved("published_version_11111111-1111-1111-1111-111111111111"), saved("published_version_11111111-1111-1111-1111-111111111111")), true);
  assert.equal(sameOutputPanelItem(saved("published_version_11111111-1111-1111-1111-111111111111"), saved("published_version_22222222-2222-2222-2222-222222222222")), false);
  assert.equal(sameOutputPanelItem(saved("published_version_11111111-1111-1111-1111-111111111111"), live("file:current")), false);
});

test("a current revision keeps its saved origin separate from an ordinary path tab", () => {
  const origin = "published_version_11111111-1111-1111-1111-111111111111";
  const current = {
    ...live("artifact:" + origin),
    artifactId: "ordinary_write",
    versionOriginArtifactId: origin,
    versionSelection: "current" as const,
  };
  assert.equal(sameOutputPanelItem(current, live("file:report.md")), false);
  assert.equal(sameOutputPanelItem(current, { ...current, artifactId: "ordinary_write-2" }), true);
});

test("removeOutputPanelItems closes all Observer items atomically while preserving ordinary tabs", () => {
  const observerReport = {
    id: "observer-finding:f1:1:follow-up:0",
    kind: "file" as const,
    ephemeral: true,
    title: "Finding.md",
    observerRef: { id: "f1", revision: 1, followUpRevision: 0, validity: "current" as const },
  };
  const observerEvidence = {
    id: "observer-evidence:f1:1:ref-1",
    kind: "review" as const,
    ephemeral: true,
    title: "secret.ts",
    observerRef: { id: "f1", revision: 1, validity: "current" as const },
  };
  const ordinary = live("file:ordinary.md");

  const kept = removeOutputPanelItems([observerReport, observerEvidence, ordinary], observerReport.id, item => Boolean(item.observerRef));
  assert.equal(kept.changed, true);
  assert.deepEqual(kept.items.map(item => item.id), [ordinary.id]);
  assert.equal(kept.activeItemId, ordinary.id, "active tab falls back to remaining ordinary tab when multiple Observer tabs close");

  const emptied = removeOutputPanelItems([observerReport, observerEvidence], observerEvidence.id, item => Boolean(item.observerRef));
  assert.equal(emptied.changed, true);
  assert.deepEqual(emptied.items, []);
  assert.equal(emptied.activeItemId, undefined);

  const unchanged = removeOutputPanelItems([ordinary], ordinary.id, item => Boolean(item.observerRef));
  assert.equal(unchanged.changed, false);
  assert.equal(unchanged.activeItemId, ordinary.id);
});
