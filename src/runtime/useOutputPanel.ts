import { useCallback, useState } from "react";
import type { OutputPanelItem } from "../components/agent-preview/outputframe/panelItem";
import type { OutputPanelSource } from "../components/agent-preview/outputframe/types";
import { isVersionedArtifactId } from "./artifactVersions.ts";

function isVersionedItem(item: OutputPanelItem): boolean {
  const identity = item.versionOriginArtifactId ?? item.artifactId ?? item.id;
  return isVersionedArtifactId(identity.startsWith("artifact:") ? identity.slice("artifact:".length) : identity);
}

/** Open tabs share a path only for ordinary live files; preserved identities stay separate. */
export function sameOutputPanelItem(entry: OutputPanelItem, item: OutputPanelItem): boolean {
  return entry.id === item.id
    || (!isVersionedItem(entry) && !isVersionedItem(item) && Boolean(item.workspacePath && entry.workspacePath === item.workspacePath));
}

/** Remove every tab matching `predicate`, keeping the active tab valid when others remain. */
export function removeOutputPanelItems(
  items: readonly OutputPanelItem[],
  activeItemId: string | undefined,
  predicate: (item: OutputPanelItem) => boolean,
): { items: OutputPanelItem[]; activeItemId: string | undefined; changed: boolean } {
  const next = items.filter((entry) => !predicate(entry));
  if (next.length === items.length) return { items: items as OutputPanelItem[], activeItemId, changed: false };
  const nextActive = next.length === 0
    ? undefined
    : activeItemId && next.some((entry) => entry.id === activeItemId)
      ? activeItemId
      : next[0].id;
  return { items: next, activeItemId: nextActive, changed: true };
}

export function useOutputPanel(initialSource: OutputPanelSource) {
  // Closed until asked for, matching the configurator: a run with nothing to show should not
  // hand half the canvas to an empty output panel. Opens on the drawer toggle or on clicking an
  // artifact in the conversation.
  const [rightCollapsed, setRightCollapsed] = useState(true);
  const [items, setItems] = useState<OutputPanelItem[]>([]);
  const [activeItemId, setActiveItemId] = useState<string>();
  const [outputModalOpen, setOutputModalOpen] = useState(false);
  const [workspaceModalOpen, setWorkspaceModalOpen] = useState(false);
  const [toolLogTarget, setToolLogTarget] = useState<{ id: string; nonce: number }>();
  const [source, setSource] = useState<OutputPanelSource>(initialSource);
  const [browserAvailable, setBrowserAvailable] = useState(false);

  const openItem = useCallback((item: OutputPanelItem, rightPanelAvailable: boolean) => {
    setItems((current) => {
      const index = current.findIndex((entry) => sameOutputPanelItem(entry, item));
      if (index >= 0) {
        const next = [...current];
        next[index] = item;
        return next;
      }
      return [...current, item];
    });
    setWorkspaceModalOpen(false);
    setActiveItemId(item.id);
    setSource("artifact");
    if (rightPanelAvailable) {
      setOutputModalOpen(false);
      setRightCollapsed(false);
      return;
    }
    setOutputModalOpen(true);
  }, []);

  const closeItems = useCallback((predicate: (item: OutputPanelItem) => boolean) => {
    setItems((current) => {
      const next = current.filter((entry) => !predicate(entry));
      if (next.length === current.length) return current;
      if (next.length === 0) {
        setOutputModalOpen(false);
        setActiveItemId(undefined);
      } else {
        setActiveItemId((currentActive) => removeOutputPanelItems(current, currentActive, predicate).activeItemId);
      }
      return next;
    });
  }, []);

  const closeItem = useCallback((id: string) => {
    closeItems((entry) => entry.id === id);
  }, [closeItems]);

  const showSource = useCallback((nextSource: OutputPanelSource, rightPanelAvailable: boolean) => {
    setSource(nextSource);
    setOutputModalOpen(false);
    if (rightPanelAvailable) setRightCollapsed(false);
    else setWorkspaceModalOpen(true);
  }, []);

  const showConsole = useCallback((id: string, rightPanelAvailable: boolean) => {
    setToolLogTarget((previous) => ({ id, nonce: (previous?.nonce ?? 0) + 1 }));
    showSource("console", rightPanelAvailable);
  }, [showSource]);

  // Conversation navigation clears artifact selection and its modal; other surface choices persist.
  const reset = useCallback(() => {
    setItems([]);
    setActiveItemId(undefined);
    setOutputModalOpen(false);
  }, []);

  return {
    rightCollapsed,
    setRightCollapsed,
    items,
    activeItemId,
    setActiveItemId,
    outputModalOpen,
    setOutputModalOpen,
    workspaceModalOpen,
    setWorkspaceModalOpen,
    toolLogTarget,
    source,
    selectSource: setSource,
    browserAvailable,
    setBrowserAvailable,
    openItem,
    closeItem,
    closeItems,
    showSource,
    showConsole,
    reset,
  };
}
