/// <reference lib="dom" />
import type { LogEntry } from '../types.ts';
import type { LogStore } from '../store.ts';
import { copyText } from './clipboard.ts';
import { ensureStyles, PREFIX } from './styles.ts';
import { formatTime } from './format.ts';
import { buildGroups, entryMatchesQuery, isBridgeEvent, countUnseen } from './groups.ts';
import { makeDraggable } from './drag.ts';
import type { PanelSendFn, PanelState } from './row.ts';
import { renderEntryRow } from './row.ts';

export type { PanelSendFn } from './row.ts';

const MAX_VISIBLE = 200;

/** Poll interval used while waiting for document.body. */
const BODY_POLL_MS = 50;

/** Give-up horizon for the body wait; the panel stays unmounted after it. */
const BODY_WAIT_CAP_MS = 5000;

/**
 * Invokes `onReady` exactly once, as soon as `doc.body` becomes available:
 * synchronously when the body already exists; when the document is still
 * parsing (a script executing from `<head>`), on `DOMContentLoaded` — with a
 * capped timer poll as the universal fallback (covers documents where
 * DOMContentLoaded has already fired, or never will).
 *
 * Parameterized by `doc` so the scheduling logic is unit-testable without a DOM.
 */
export function whenBodyReady(onReady: () => void, doc: Document): void {
  if (doc.body) {
    onReady();
    return;
  }
  const started = Date.now();
  let done = false;
  const tryMount = (): void => {
    if (done) {
      return;
    }
    if (doc.body) {
      done = true;
      onReady();
      return;
    }
    if (Date.now() - started > BODY_WAIT_CAP_MS) {
      // Give up silently — a document this exotic simply gets no panel.
      done = true;
      return;
    }
    setTimeout(tryMount, BODY_POLL_MS);
  };
  if (doc.readyState === 'loading') {
    // Fast path: the body is guaranteed to exist by DOMContentLoaded.
    doc.addEventListener('DOMContentLoaded', tryMount, { once: true });
  }
  tryMount();
}

/**
 * Mounts the overlay panel into the document body and wires it to the store.
 * If `document.body` does not exist yet (e.g. a CDN-loaded script executing
 * from `<head>`), the actual DOM insertion is deferred until the body is
 * parsed; `show()` called before the mount is remembered and applied then.
 *
 * Returns a control handle (`show`/`hide`).
 */
export function mountPanel(store: LogStore, onSend?: PanelSendFn): PanelHandle {
  if (typeof document === 'undefined') {
    return { show() {}, hide() {} };
  }
  ensureStyles();

  const root = document.createElement('div');
  root.className = `${PREFIX}-root`;
  // Start hidden — the panel is opened via the floating button.
  root.style.display = 'none';

  // Floating action button (FAB) — shown when the panel is closed.
  const fab = document.createElement('button');
  fab.className = `${PREFIX}-fab`;
  fab.type = 'button';
  fab.title = 'VK Bridge Log';
  fab.textContent = '🪵';
  const fabBadge = document.createElement('span');
  fabBadge.className = `${PREFIX}-fab-badge`;
  fabBadge.textContent = '0';
  fab.append(fabBadge);

  const head = document.createElement('div');
  head.className = `${PREFIX}-head`;

  const title = document.createElement('span');
  title.className = `${PREFIX}-title`;
  title.textContent = 'VK Bridge Log';

  const count = document.createElement('span');
  count.className = `${PREFIX}-count`;
  count.textContent = '0';

  const filter = document.createElement('input');
  filter.className = `${PREFIX}-filter`;
  filter.type = 'text';
  filter.placeholder = 'filter…';
  filter.value = '';

  const exportBtn = document.createElement('button');
  exportBtn.className = `${PREFIX}-btn`;
  exportBtn.type = 'button';
  exportBtn.textContent = 'export';

  const sortBtn = document.createElement('button');
  sortBtn.className = `${PREFIX}-btn`;
  sortBtn.type = 'button';

  const clearBtn = document.createElement('button');
  clearBtn.className = `${PREFIX}-btn`;
  clearBtn.type = 'button';
  clearBtn.textContent = 'clear';

  const hideBtn = document.createElement('button');
  hideBtn.className = `${PREFIX}-btn`;
  hideBtn.type = 'button';
  hideBtn.textContent = '×';

  head.append(title, count, filter, sortBtn, exportBtn, clearBtn, hideBtn);

  const list = document.createElement('div');
  list.className = `${PREFIX}-list`;

  root.append(head, list);

  // The panel can be created before document.body exists (e.g. a CDN script
  // in <head>): defer the DOM insertion instead of throwing. show()/hide()
  // before the mount are remembered and applied once the body appears.
  let mounted = false;
  let showRequested = false;
  let destroyed = false;

  function mount(): void {
    if (mounted || destroyed || !document.body) {
      return;
    }
    mounted = true;
    document.body.appendChild(root);
    document.body.appendChild(fab);
    if (showRequested) {
      showPanel();
    }
  }

  const state: PanelState = {
    expanded: new Set<number>(),
    // Entries whose data is shown pretty-printed (toggled per row).
    prettyIds: new Set<number>(),
    // Display order: newest entries at the top by default.
    newestFirst: true,
    filterQuery: '',
  };
  // Max entry id at the moment the panel was last opened; entries with a
  // greater id count as unseen. Id-based (not length-based) so the ring
  // buffer evicting old entries cannot reset the counter.
  let lastSeenId = 0;

  function renderEntryRowFor(entry: LogEntry, indent: boolean): HTMLElement {
    return renderEntryRow(store, state, onSend, render, entry, indent);
  }

  function render(): void {
    const all = store.all();
    count.textContent = String(all.length);
    // FAB badge: show count of entries since the panel was last opened.
    const unseen = countUnseen(all, lastSeenId);
    if (unseen > 0) {
      fabBadge.textContent = String(unseen);
      fabBadge.style.display = 'block';
    } else {
      fabBadge.style.display = 'none';
    }

    // Apply filters, then cap to the most recent MAX_VISIBLE entries.
    const q = state.filterQuery.trim().toLowerCase();
    const filtered = all.filter((e) => isBridgeEvent(e) && (!q || entryMatchesQuery(e, q)));
    const visible = filtered.slice(-MAX_VISIBLE);
    const groups = buildGroups(visible);
    // Reverse only the group order; items inside a group stay chronological
    // (request above response) in both modes.
    if (state.newestFirst) {
      groups.reverse();
    }

    list.replaceChildren();

    if (groups.length === 0) {
      const empty = document.createElement('div');
      empty.className = `${PREFIX}-empty`;
      empty.textContent = state.filterQuery ? 'no matches' : 'no messages yet';
      list.appendChild(empty);
      return;
    }

    for (const group of groups) {
      const isGroup = group.items.length > 1;
      const head = group.items[0];

      if (!isGroup) {
        list.appendChild(renderEntryRowFor(head, false));
        continue;
      }

      // Group header row — click toggles child visibility.
      const row = document.createElement('div');
      row.className = `${PREFIX}-row`;

      const caret = document.createElement('span');
      caret.className = `${PREFIX}-caret`;
      caret.textContent = state.expanded.has(group.key) ? '▾' : '▸';

      const body = document.createElement('div');
      body.className = `${PREFIX}-body`;

      const method = document.createElement('div');
      method.className = `${PREFIX}-method`;
      method.textContent = head.method;

      const meta = document.createElement('div');
      meta.className = `${PREFIX}-meta`;
      const reqId = head.requestId;
      const dirs = group.items.map((i) => (i.dir === 'out' ? '↑' : '↓')).join(' ');
      meta.textContent = `${formatTime(head.ts)} · #${reqId} · ${dirs}`;

      body.append(method, meta);

      const copyBtn = document.createElement('button');
      copyBtn.className = `${PREFIX}-btn ${PREFIX}-copy`;
      copyBtn.type = 'button';
      copyBtn.textContent = 'copy';
      copyBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        copyText(store.serialize(group.items));
      });

      row.append(caret, body, copyBtn);

      const toggleExpand = () => {
        if (state.expanded.has(group.key)) {
          state.expanded.delete(group.key);
        } else {
          state.expanded.add(group.key);
        }
        render();
      };
      row.addEventListener('click', toggleExpand);

      list.appendChild(row);

      if (state.expanded.has(group.key)) {
        const children = document.createElement('div');
        children.className = `${PREFIX}-group-children`;
        for (const item of group.items) {
          children.appendChild(renderEntryRowFor(item, true));
        }
        list.appendChild(children);
      }
    }
  }

  let renderTimer: ReturnType<typeof setTimeout> | undefined;
  function scheduleRender(): void {
    if (renderTimer) {
      return;
    }
    renderTimer = setTimeout(() => {
      renderTimer = undefined;
      render();
    }, 50);
  }

  let filterTimer: ReturnType<typeof setTimeout> | undefined;
  filter.addEventListener('input', () => {
    if (filterTimer) {
      clearTimeout(filterTimer);
    }
    filterTimer = setTimeout(() => {
      state.filterQuery = filter.value;
      render();
    }, 150);
  });

  clearBtn.addEventListener('click', () => {
    state.expanded.clear();
    store.clear();
  });

  exportBtn.addEventListener('click', () => {
    const q = state.filterQuery.trim().toLowerCase();
    copyText(
      store.serialize(
        store.all().filter((e) => isBridgeEvent(e) && (!q || entryMatchesQuery(e, q))),
      ),
    );
  });

  function updateSortBtn(): void {
    sortBtn.textContent = state.newestFirst ? '↓' : '↑';
    sortBtn.title = state.newestFirst ? 'Newest first' : 'Oldest first';
  }
  sortBtn.addEventListener('click', () => {
    state.newestFirst = !state.newestFirst;
    updateSortBtn();
    render();
  });
  updateSortBtn();

  // Toggle logic: FAB opens the panel, hide button closes it back to the FAB.
  function showPanel(): void {
    if (!mounted) {
      // Body not parsed yet: open the panel as soon as it mounts.
      showRequested = true;
      return;
    }
    root.style.display = 'flex';
    fab.style.display = 'none';
    const all = store.all();
    lastSeenId = all.length > 0 ? all[all.length - 1].id : 0;
    fabBadge.style.display = 'none';
    render();
  }

  function hidePanel(): void {
    if (!mounted) {
      // Not mounted yet: just drop the pending show request, if any.
      showRequested = false;
      return;
    }
    root.style.display = 'none';
    fab.style.display = 'flex';
  }

  hideBtn.addEventListener('click', hidePanel);

  // Dragging the FAB (Pointer Events cover both mouse and touch). A tap
  // without movement still opens the panel; a real drag does not.
  const FAB_POS_KEY = 'vk-bridge-log-fab-pos';
  const DRAG_THRESHOLD = 5;
  let suppressFabClick = false;
  let fabGrabOffsetX = 0;
  let fabGrabOffsetY = 0;

  function clampFab(left: number, top: number): { left: number; top: number } {
    const width = fab.offsetWidth || 44;
    const height = fab.offsetHeight || 44;
    const maxLeft = Math.max(0, window.innerWidth - width);
    const maxTop = Math.max(0, window.innerHeight - height);
    return {
      left: Math.min(Math.max(0, left), maxLeft),
      top: Math.min(Math.max(0, top), maxTop),
    };
  }

  function setFabPosition(left: number, top: number): void {
    const pos = clampFab(left, top);
    // Inline !important declarations beat the !important ones in the
    // stylesheet (needed because the class also uses !important).
    fab.style.setProperty('left', `${pos.left}px`, 'important');
    fab.style.setProperty('top', `${pos.top}px`, 'important');
    fab.style.setProperty('right', 'auto', 'important');
    fab.style.setProperty('bottom', 'auto', 'important');
  }

  function restoreFabPosition(): void {
    try {
      const raw = localStorage.getItem(FAB_POS_KEY);
      if (!raw) {
        return;
      }
      const parsed = JSON.parse(raw) as { left?: unknown; top?: unknown };
      if (typeof parsed.left !== 'number' || typeof parsed.top !== 'number') {
        return;
      }
      // Clamped, in case the viewport changed since the position was saved.
      setFabPosition(parsed.left, parsed.top);
    } catch {
      // ignore — keep the default position
    }
  }

  makeDraggable(fab, {
    threshold: DRAG_THRESHOLD,
    onStart(e) {
      const rect = fab.getBoundingClientRect();
      fabGrabOffsetX = e.clientX - rect.left;
      fabGrabOffsetY = e.clientY - rect.top;
    },
    onMove(e) {
      setFabPosition(e.clientX - fabGrabOffsetX, e.clientY - fabGrabOffsetY);
    },
    onEnd(moved) {
      if (!moved) {
        return;
      }
      suppressFabClick = true;
      const rect = fab.getBoundingClientRect();
      try {
        localStorage.setItem(FAB_POS_KEY, JSON.stringify({ left: rect.left, top: rect.top }));
      } catch {
        // ignore — the position just won't persist
      }
    },
  });

  fab.addEventListener('click', () => {
    if (suppressFabClick) {
      suppressFabClick = false;
      return;
    }
    showPanel();
  });

  restoreFabPosition();

  // Dragging the panel by its header.
  let startRight = 0;
  let startBottom = 0;
  makeDraggable(head, {
    onStart(e) {
      // Skip interactive elements: capturing the pointer here would retarget
      // the subsequent click to the header, breaking the buttons' handlers.
      const target = e.target as HTMLElement | null;
      if (target === filter || target?.closest('button')) {
        return false;
      }
      const rect = root.getBoundingClientRect();
      startRight = window.innerWidth - rect.right;
      startBottom = window.innerHeight - rect.bottom;
    },
    onMove(_e, deltaX, deltaY) {
      const right = Math.max(0, startRight - deltaX);
      const bottom = Math.max(0, startBottom - deltaY);
      root.style.right = `${right}px`;
      root.style.bottom = `${bottom}px`;
    },
  });

  const unsub = store.onChange(scheduleRender);
  render();

  // Mounted last: by now every closure the mount path can touch (showPanel,
  // render, state) is initialized, so a synchronous mount (body already
  // present) cannot observe a half-built panel.
  whenBodyReady(mount, document);

  return {
    show() {
      showPanel();
    },
    hide() {
      hidePanel();
    },
    destroy() {
      // Prevent a deferred mount (body still absent) from inserting the nodes
      // after destroy.
      destroyed = true;
      unsub();
      root.remove();
      fab.remove();
    },
  };
}

export interface PanelHandle {
  show(): void;
  hide(): void;
  destroy?(): void;
}
