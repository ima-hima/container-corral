/**
 * Container Corral
 * ================
 *
 * Built on Firefox's native tab groups + containers:
 *
 *  1. Grouping            - keeps one native tab group per container, across
 *                           all windows. Because tab groups cannot span
 *                           windows, a tab is moved to the window that holds
 *                           its container's group; if that tab was the active
 *                           one, focus follows it there.
 *
 *  2. New-tab inheritance - a blank new tab opens in the current tab's
 *                           container.
 *
 * Pure decision logic lives in core.js so it can be unit-tested without a
 * browser; this file is the wiring around it.
 */

import {
  DEFAULT_SETTINGS,
  COLOR_MAP,
  DEFAULT_STORE,
  DEFAULT_GROUP_TITLE,
  DEFAULT_GROUP_COLOR,
  normTitle,
  describe,
  eligible as isEligible,
  homeWindowFor,
  groupPositionMoves,
  containerToInherit,
} from "./core.js";

let settings = { ...DEFAULT_SETTINGS };

const eligible = (tab) => isEligible(tab, settings);

/* ------------------------------------------------------------------ *
 * Tiny async mutex: overlapping tab events must not race each other
 * into creating two groups for the same container.
 * ------------------------------------------------------------------ */
let queue = Promise.resolve();
function serialize(task) {
  queue = queue.then(() =>
    Promise.resolve()
      .then(task)
      .catch((err) => console.error("[CTG]", err))
  );
  return queue;
}

/* ------------------------------------------------------------------ *
 * Boot gate. Firefox suspends an idle event page and wakes it with the very
 * event that needs handling, so that event reaches us before `settings` and
 * `activeStore` have been loaded. Handlers that depend on them wait here;
 * finishBoot() is always called (see `ready`), so nothing can wait forever.
 * ------------------------------------------------------------------ */
let booted = false;
const bootWaiters = [];
let resolveBootDone;
const bootDone = new Promise((resolve) => (resolveBootDone = resolve));

function afterBoot(fn) {
  if (booted) fn();
  else bootWaiters.push(fn);
}

function finishBoot() {
  booted = true;
  for (const fn of bootWaiters.splice(0)) {
    try {
      fn();
    } catch (err) {
      console.error("[CTG]", err);
    }
  }
  resolveBootDone();
}

/* ================================================================== *
 * Shared helpers
 * ================================================================== */

async function getContainers() {
  const list = await browser.contextualIdentities.query({});
  const map = new Map();
  for (const c of list) map.set(c.cookieStoreId, c);
  return map;
}

/**
 * Reopen `tab` at `url` in `cookieStoreId`, then close the original.
 * No-op if the tab is already in that container. Returns true if it acted.
 */
async function reopenInContainer(tab, cookieStoreId, url = tab.url) {
  const current = tab.cookieStoreId || DEFAULT_STORE;
  if (current === cookieStoreId || tab.incognito || !url) return false;

  if (cookieStoreId !== DEFAULT_STORE) {
    try {
      await browser.contextualIdentities.get(cookieStoreId);
    } catch {
      return false;
    }
  }

  recentlyRouted.set(url, Date.now());
  try {
    await browser.tabs.create({
      url,
      cookieStoreId,
      windowId: tab.windowId,
      index: tab.index + 1,
      active: tab.active,
    });
    await browser.tabs.remove(tab.id);
    return true;
  } catch (err) {
    console.error("[CTG] reopen failed", err);
    recentlyRouted.delete(url);
    return false;
  }
}

/* ================================================================== *
 * Feature 1: container -> tab group
 * ================================================================== */

/**
 * cookieStoreId -> { groupId, windowId }. Persisted in storage.local so it
 * survives event-page suspension and browser restarts. This is what lets a
 * container rename reach the right group, and what stops a second same-named
 * group being spawned after the background page has been unloaded. Entries are
 * validated on use (tabGroups.get) and dropped when stale.
 */
let groupMap = {};

async function loadGroupMap() {
  try {
    const s = await browser.storage.local.get("groupMap");
    groupMap = s.groupMap || {};
  } catch {
    groupMap = {};
  }
}

async function rememberGroup(store, groupId, windowId) {
  const prev = groupMap[store];
  if (prev && prev.groupId === groupId && prev.windowId === windowId) return;
  groupMap[store] = { groupId, windowId };
  try {
    await browser.storage.local.set({ groupMap });
  } catch {
    /* storage unavailable; fall back to in-memory only */
  }
}

async function forgetGroup(store) {
  if (!groupMap[store]) return;
  delete groupMap[store];
  try {
    await browser.storage.local.set({ groupMap });
  } catch {
    /* ignore */
  }
}

/** Set of ids of normal, non-incognito windows. */
async function normalWindowIds() {
  const wins = await browser.windows.getAll({ windowTypes: ["normal"] });
  return new Set(wins.filter((w) => !w.incognito).map((w) => w.id));
}

/**
 * The canonical group for `desc` across all normal windows, as
 * { groupId, windowId }, or null if none exists.
 *
 * Several groups can share the name: a per-window group in each of several
 * windows, or a session-restore duplicate. The oldest group id wins as
 * canonical. Duplicates in the SAME window as the canonical group are merged
 * into it now; cross-window duplicates are drained by reconcile (which we nudge).
 */
async function findContainerGroup(store, desc, winIds) {
  // 1. Trust the remembered mapping if it still points at a live group.
  const remembered = groupMap[store];
  if (remembered != null) {
    try {
      const g = await browser.tabGroups.get(remembered.groupId);
      if (winIds.has(g.windowId)) {
        if (g.windowId !== remembered.windowId) {
          await rememberGroup(store, g.id, g.windowId);
        }
        return { groupId: g.id, windowId: g.windowId };
      }
    } catch {
      await forgetGroup(store);
    }
  }

  // 2. Otherwise match by (normalized) title across every normal window.
  const key = normTitle(desc.title);
  if (!key) return null;

  const groups = (await browser.tabGroups.query({})).filter(
    (g) => normTitle(g.title) === key && winIds.has(g.windowId)
  );
  if (groups.length === 0) return null;
  groups.sort((a, b) => a.id - b.id);
  const canonical = groups[0];

  let sameWindowDupes = 0;
  let crossWindowDupes = 0;
  for (const g of groups.slice(1)) {
    if (g.windowId === canonical.windowId) {
      sameWindowDupes++;
      const t = await browser.tabs.query({ groupId: g.id });
      if (t.length) {
        await browser.tabs.group({
          groupId: canonical.id,
          tabIds: t.map((x) => x.id),
        });
      }
    } else {
      crossWindowDupes++;
    }
  }
  if (crossWindowDupes > 0) scheduleReconcile();

  await rememberGroup(store, canonical.id, canonical.windowId);
  return { groupId: canonical.id, windowId: canonical.windowId };
}

/** Name/color a group. `force` names even when the sync setting is off. */
async function setGroupMeta(groupId, desc, force = false) {
  if (!force && !settings.syncTitleAndColor) return;
  try {
    const g = await browser.tabGroups.get(groupId);
    if (g.title !== desc.title || g.color !== desc.color) {
      await browser.tabGroups.update(groupId, {
        title: desc.title,
        color: desc.color,
      });
    }
  } catch {
    /* group vanished between calls; next reconcile will fix it */
  }
}

/**
 * Move `tab` into `groupWindowId`. Skipped only when it would empty the very
 * last window (Firefox would have nowhere to put the browser). Consolidating a
 * lone tab out of one of several windows is fine — the empty window closes,
 * which is the point. Returns the window the tab ended up in.
 */
async function moveTabToWindow(tab, groupWindowId, windowCount) {
  if (tab.windowId === groupWindowId) return tab.windowId;
  if (windowCount <= 1) return tab.windowId;
  await browser.tabs.move(tab.id, { windowId: groupWindowId, index: -1 });
  return groupWindowId;
}

/**
 * Slide `tabIds` (already members of `groupId`) to the configured end of the
 * group, keeping their relative order. The group's span doesn't change, so the
 * anchor index is stable across the individual moves.
 */
async function positionInGroup(tabIds, groupId) {
  const groupTabs = await browser.tabs.query({ groupId });
  const plan = groupPositionMoves(
    groupTabs,
    tabIds,
    settings.newTabPosition === "leftmost"
  );
  if (!plan) return;
  for (const id of plan.orderedIds) {
    try {
      await browser.tabs.move(id, { index: plan.anchor });
    } catch {
      /* tab moved/closed underneath us; ignore */
    }
  }
}

async function createGroupInWindow(store, tabIds, windowId, desc) {
  const groupId = await browser.tabs.group({
    tabIds,
    createProperties: { windowId },
  });
  await rememberGroup(store, groupId, windowId);
  await setGroupMeta(groupId, desc, true);
  return groupId;
}

/**
 * The window a brand-new group for `tab` should be created in. With the
 * `newGroupWindow: "new"` setting this pops the tab out into its own window
 * first; a tab that's already alone in its window is left where it is (a new
 * window would just churn). Returns the window id to group in.
 */
async function windowForNewGroup(tab) {
  if (settings.newGroupWindow !== "new") return tab.windowId;

  const siblings = await browser.tabs.query({ windowId: tab.windowId });
  if (siblings.length <= 1) return tab.windowId;

  try {
    const win = await browser.windows.create({
      tabId: tab.id,
      focused: Boolean(tab.active),
    });
    return win.id;
  } catch (err) {
    console.error("[CTG] new window for group failed", err);
    return tab.windowId;
  }
}

/*
 * Extensions can't give the address bar focus, and moving a tab to another
 * window throws away the focus a new tab starts with. So a new tab the user is
 * looking at but hasn't used yet is never moved. If it belongs elsewhere, a
 * fresh one is created there instead (which does focus the address bar) as soon
 * as it's known to be an idle new-tab page; until then it waits. A tab that
 * navigates first is simply moved.
 */
const isUnusedNewTab = (tab) => tab.active && isBlankNewTab(tab.url);
// about:blank doesn't count: a tab opened for a URL reports it before loading.
const isIdleNewTabPage = (tab) =>
  tab.status === "complete" && /^about:(newtab|home)$/i.test(tab.url || "");
const awaitingPlacement = new Set(); // tabIds

// windowId -> number of no-container tabs we are creating there ourselves, which
// must not be mistaken for the user's and swapped into a container.
const ownNewTabs = new Map();
function expectOwnTab(windowId, delta) {
  const n = (ownNewTabs.get(windowId) || 0) + delta;
  if (n > 0) ownNewTabs.set(windowId, n);
  else ownNewTabs.delete(windowId);
}

/**
 * Replace the idle new tab `tab` with one in `target`'s window, or in a new
 * window when the container has no group yet.
 */
async function recreateElsewhere(tab, store, target) {
  const container = store === DEFAULT_STORE ? {} : { cookieStoreId: store };
  if (target) {
    if (store === DEFAULT_STORE) expectOwnTab(target.windowId, 1);
    try {
      await browser.tabs.create({
        ...container,
        windowId: target.windowId,
        active: true,
      });
    } catch (err) {
      if (store === DEFAULT_STORE) expectOwnTab(target.windowId, -1);
      throw err;
    }
    await browser.windows.update(target.windowId, { focused: true });
  } else {
    await browser.windows.create({ ...container, focused: true });
  }
  await browser.tabs.remove(tab.id);
}

/** Would grouping `tab` take it out of its window? */
async function wouldLeaveWindow(tab, target) {
  if (target) return target.windowId !== tab.windowId;
  if (settings.newGroupWindow !== "new") return false;
  const siblings = await browser.tabs.query({ windowId: tab.windowId });
  return siblings.length > 1;
}

async function placeTab(tabId, { force = false } = {}) {
  let tab;
  try {
    tab = await browser.tabs.get(tabId);
  } catch {
    return;
  }
  if (!tab || !eligible(tab) || tab.incognito) return;

  const originWindow = tab.windowId;
  const wasActive = tab.active;

  const containers = await getContainers();
  const store = tab.cookieStoreId || DEFAULT_STORE;
  const desc = describe(store, containers);
  if (!desc) return;

  // Already in a correctly-named group? Adopt it and stop.
  if (typeof tab.groupId === "number" && tab.groupId >= 0) {
    try {
      const g = await browser.tabGroups.get(tab.groupId);
      if (normTitle(g.title) === normTitle(desc.title)) {
        await rememberGroup(store, g.id, g.windowId);
        await setGroupMeta(g.id, desc);
        return;
      }
    } catch {
      /* fall through */
    }
  }

  const winIds = await normalWindowIds();
  const target = await findContainerGroup(store, desc, winIds);

  if (
    !force &&
    isUnusedNewTab(tab) &&
    (await wouldLeaveWindow(tab, target))
  ) {
    // Look again: it may have finished loading, or navigated, meanwhile.
    let latest;
    try {
      latest = await browser.tabs.get(tabId);
    } catch {
      return;
    }
    if (isUnusedNewTab(latest)) {
      if (isIdleNewTabPage(latest)) {
        awaitingPlacement.delete(tabId);
        await recreateElsewhere(latest, store, target);
      } else {
        awaitingPlacement.add(tabId);
      }
      return;
    }
  }

  if (target == null) {
    const windowId = await windowForNewGroup(tab);
    await createGroupInWindow(store, [tabId], windowId, desc);
    return;
  }

  const landed = await moveTabToWindow(tab, target.windowId, winIds.size);
  if (landed !== target.windowId) {
    // Only reachable when this is the last window -> keep a local group.
    await createGroupInWindow(store, [tabId], tab.windowId, desc);
    return;
  }

  const fresh = await browser.tabs.get(tabId);
  if (fresh.groupId !== target.groupId) {
    await browser.tabs.group({ groupId: target.groupId, tabIds: [tabId] });
    await positionInGroup([tabId], target.groupId);
  }
  await rememberGroup(store, target.groupId, target.windowId);
  await setGroupMeta(target.groupId, desc);

  // If we pulled the tab out of the window the user was looking at, follow it:
  // raise the destination window and select the tab there.
  if (landed !== originWindow && wasActive) {
    try {
      await browser.tabs.update(tabId, { active: true });
      await browser.windows.update(target.windowId, { focused: true });
    } catch {
      /* window/tab gone; not worth chasing */
    }
  }
}

async function reconcileAll() {
  const wins = (
    await browser.windows.getAll({ windowTypes: ["normal"] })
  ).filter((w) => !w.incognito);
  const winIds = new Set(wins.map((w) => w.id));
  const containers = await getContainers();

  // eligible tabs bucketed by store, across every normal window
  const byStore = new Map();
  for (const w of wins) {
    for (const tab of await browser.tabs.query({ windowId: w.id })) {
      if (!eligible(tab) || isUnusedNewTab(tab)) continue;
      const store = tab.cookieStoreId || DEFAULT_STORE;
      if (!byStore.has(store)) byStore.set(store, []);
      byStore.get(store).push(tab);
    }
  }

  for (const [store, tabs] of byStore) {
    const desc = describe(store, containers);
    if (!desc) continue;

    let groupId;
    let groupWindowId;

    const target = await findContainerGroup(store, desc, winIds);
    if (target) {
      groupId = target.groupId;
      groupWindowId = target.windowId;
    } else {
      groupWindowId = homeWindowFor(tabs);
      const seed = tabs
        .filter((t) => t.windowId === groupWindowId)
        .map((t) => t.id);
      groupId = await createGroupInWindow(store, seed, groupWindowId, desc);
    }

    for (const t of tabs) {
      await moveTabToWindow(t, groupWindowId, winIds.size);
    }

    // group everything for this store that now sits in the group's window
    const here = await browser.tabs.query({ windowId: groupWindowId });
    const ids = here
      .filter((t) => {
        const s = t.cookieStoreId || DEFAULT_STORE;
        return (
          eligible(t) &&
          !isUnusedNewTab(t) &&
          s === store &&
          t.groupId !== groupId
        );
      })
      .map((t) => t.id);
    if (ids.length) {
      await browser.tabs.group({ groupId, tabIds: ids });
      await positionInGroup(ids, groupId);
    }
    await setGroupMeta(groupId, desc);
  }
}

/** Re-apply titles/colors after a container is renamed or recolored. */
async function syncAllGroupMeta() {
  if (!settings.syncTitleAndColor) return;
  const containers = await getContainers();
  const winIds = await normalWindowIds();

  for (const c of containers.values()) {
    const desc = { title: c.name, color: COLOR_MAP[c.color] || "grey" };
    const target = await findContainerGroup(c.cookieStoreId, desc, winIds);
    if (target) await setGroupMeta(target.groupId, desc, true);
  }
  const defDesc = { title: DEFAULT_GROUP_TITLE, color: DEFAULT_GROUP_COLOR };
  const defTarget = await findContainerGroup(DEFAULT_STORE, defDesc, winIds);
  if (defTarget) await setGroupMeta(defTarget.groupId, defDesc, true);
}

/* ================================================================== *
 * Feature 2: reopening a pending-inherit tab into its container
 * ================================================================== */

// Guard against re-handling the tab we just opened for a given navigation.
const recentlyRouted = new Map(); // url -> timestamp
const ROUTE_TTL_MS = 4000;

function wasJustRouted(url) {
  const t = recentlyRouted.get(url);
  if (t == null) return false;
  if (Date.now() - t > ROUTE_TTL_MS) {
    recentlyRouted.delete(url);
    return false;
  }
  return true;
}

async function handleRequest(details) {
  if (details.tabId < 0 || details.frameId !== 0) return {};
  if (wasJustRouted(details.url)) return {};

  // On a cold wake this request can arrive before boot has decided which new
  // tabs are waiting to inherit; answering early would let the link through.
  if (!booted) await bootDone;

  // A blank new tab that was waiting to inherit a container is now navigating
  // somewhere — send it into that container *carrying this URL* (an external
  // link, tabs.create({url}), etc.).
  const targetStore = pendingInherit.get(details.tabId);
  if (!targetStore) return {};

  pendingInherit.delete(details.tabId);

  let tab;
  try {
    tab = await browser.tabs.get(details.tabId);
  } catch {
    return {};
  }

  const acted = await reopenInContainer(tab, targetStore, details.url);
  if (!acted) onTabSettled(details.tabId);
  return acted ? { cancel: true } : {};
}

browser.webRequest.onBeforeRequest.addListener(
  handleRequest,
  { urls: ["http://*/*", "https://*/*"], types: ["main_frame"] },
  ["blocking"]
);

/* ================================================================== *
 * Settings storage
 * ================================================================== */

async function loadSettings() {
  const stored = await browser.storage.local.get("settings");
  settings = { ...DEFAULT_SETTINGS, ...(stored.settings || {}) };
}

browser.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if (changes.settings) {
    settings = { ...DEFAULT_SETTINGS, ...(changes.settings.newValue || {}) };
    serialize(reconcileAll);
  }
});

/* ================================================================== *
 * Feature 3: tab context menu
 * ================================================================== */

const MENU_DECONTAIN = "ctg-decontain";
const MENU_REGROUP = "ctg-regroup";

// Shown next to each top-level entry so the menu is recognizably ours.
const MENU_ICONS = { 16: "icons/icon-16.png", 32: "icons/icon-32.png" };

async function buildMenus() {
  await browser.menus.removeAll();

  browser.menus.create({
    id: MENU_DECONTAIN,
    title: "Reopen tab without a container",
    contexts: ["tab"],
    visible: false,
    icons: MENU_ICONS,
  });
  browser.menus.create({
    id: MENU_REGROUP,
    title: "Move tab to its container’s group",
    contexts: ["tab"],
    icons: MENU_ICONS,
  });
}

browser.menus.onShown.addListener(async (info, tab) => {
  if (!info.contexts.includes("tab") || !tab) return;

  const store = tab.cookieStoreId || DEFAULT_STORE;

  try {
    await browser.menus.update(MENU_DECONTAIN, {
      visible: store !== DEFAULT_STORE && !store.startsWith("firefox-private"),
    });
  } catch {
    // Menu items briefly out of sync (event page just woke, container just
    // added/removed). buildMenus() will rebuild; nothing to do here.
    return;
  }

  browser.menus.refresh();
});

browser.menus.onClicked.addListener((info, tab) => {
  if (!tab) return;
  const id = info.menuItemId;

  if (id === MENU_REGROUP) {
    serialize(() => placeTab(tab.id, { force: true }));
    return;
  }

  if (id === MENU_DECONTAIN) {
    serialize(() => reopenInContainer(tab, DEFAULT_STORE));
    return;
  }
});

/* ================================================================== *
 * Feature 4: inherit the current tab's container for blank new tabs
 * ================================================================== */

// windowId -> cookieStoreId of the currently-active tab. onCreated fires before
// onActivated, so when a foreground new tab appears this still holds the tab the
// user was on. Mirrored into storage.session (cleared on browser restart) so the
// container you were on survives the event page being suspended; a cold wake
// triggered by Ctrl+T can't recover it from the open tabs, because by then the
// new tab is the active one.
const activeStore = new Map();

async function persistActiveStore() {
  try {
    await browser.storage.session.set({
      activeStore: Object.fromEntries(activeStore),
    });
  } catch {
    /* session storage unavailable; in-memory only */
  }
}

async function loadActiveStore() {
  try {
    const s = await browser.storage.session.get("activeStore");
    for (const [windowId, store] of Object.entries(s.activeStore || {})) {
      activeStore.set(Number(windowId), store);
    }
  } catch {
    /* seeded from the open tabs instead */
  }
}

async function trackActive(windowId, tabId) {
  try {
    const t = await browser.tabs.get(tabId);
    activeStore.set(windowId, t.cookieStoreId || DEFAULT_STORE);
    await persistActiveStore();
  } catch {
    /* tab gone */
  }
}

async function maybeInheritContainer(tabId, inheritFrom) {
  let newTab;
  try {
    newTab = await browser.tabs.get(tabId);
  } catch {
    return; // tab already gone
  }

  // Re-check: if the tab has picked up a real URL since we queued this, it
  // wasn't an idle new tab after all — containerToInherit rejects a non-blank
  // URL, so leave it alone.
  const target = containerToInherit(newTab, {
    enabled: settings.newTabInheritsContainer,
    now: Date.now(),
    settleUntil,
    inheritFrom,
  });
  if (!target) {
    onTabSettled(tabId);
    return;
  }

  // Create the replacement straight in the window that holds the container's
  // group. tabs.create() with no url focuses the address bar, but moving a tab
  // to another window afterwards throws that focus away. Every round trip here
  // is time the user spends looking at the tab we're about to close, so the
  // common case (group in this window) skips the lookups entirely.
  const destWindow = await windowHoldingGroup(target, newTab.windowId);
  const sameWindow = destWindow === newTab.windowId;

  try {
    // No `url`: about:newtab/about:home are privileged pages that tabs.create()
    // refuses to navigate to directly ("Illegal URL"). Omitting it makes
    // Firefox open the container's own default new-tab page instead, which is
    // exactly the tab we're replacing.
    await browser.tabs.create({
      cookieStoreId: target,
      windowId: destWindow,
      ...(sameWindow ? { index: newTab.index } : {}),
      active: newTab.active,
    });
  } catch (err) {
    // Also how a container deleted since we last looked shows up.
    console.error("[CTG] inherit-container failed", err);
    onTabSettled(tabId);
    return;
  }

  if (newTab.active && !sameWindow) {
    try {
      await browser.windows.update(destWindow, { focused: true });
    } catch {
      /* window gone; nothing to raise */
    }
  }
  try {
    await browser.tabs.remove(newTab.id);
  } catch {
    /* already closed */
  }
}

/**
 * The window that already holds `store`'s group, else `fallbackWindowId`. Trusts
 * the in-memory group map to say "same window as the fallback" without asking
 * Firefox; only a group remembered elsewhere is worth verifying.
 */
async function windowHoldingGroup(store, fallbackWindowId) {
  const remembered = groupMap[store];
  if (!remembered || remembered.windowId === fallbackWindowId) {
    return fallbackWindowId;
  }
  try {
    const desc = describe(store, await getContainers());
    if (!desc) return fallbackWindowId;
    const target = await findContainerGroup(
      store,
      desc,
      await normalWindowIds()
    );
    return target ? target.windowId : fallbackWindowId;
  } catch {
    return fallbackWindowId;
  }
}

/* ================================================================== *
 * Event wiring
 * ================================================================== */

// Coalesce bursts of triggers into a single reconcile.
let reconcileTimer = null;
function scheduleReconcile(delay = 500) {
  if (reconcileTimer) clearTimeout(reconcileTimer);
  reconcileTimer = setTimeout(() => {
    reconcileTimer = null;
    serialize(reconcileAll);
  }, delay);
  reconcileTimer.unref?.(); // don't hold Node alive under test
}

// During session restore, Firefox creates tabs and re-creates their groups in
// no fixed order. Acting on each tab as it appears would race group restoration
// and spawn duplicates, so for a short window we only do (debounced) full
// reconciles, which merge by title.
let settleUntil = 0;
function onTabSettled(tabId) {
  if (Date.now() < settleUntil) {
    scheduleReconcile(1500);
    return;
  }
  serialize(() => placeTab(tabId));
}

browser.runtime.onInstalled.addListener(() => serialize(reconcileAll));
browser.runtime.onStartup.addListener(() => {
  // Let session restore finish re-creating windows/tabs/groups before we start
  // moving things around, then reconcile a couple of times as it settles.
  settleUntil = Date.now() + 12000;
  for (const delay of [1500, 5000, 12000]) {
    setTimeout(() => serialize(reconcileAll), delay).unref?.();
  }
});

browser.tabs.onActivated.addListener(({ tabId, windowId }) => {
  afterBoot(() => trackActive(windowId, tabId));
});

// Blank, opener-less, default-container new tabs opened while a container was
// active. We don't touch them immediately (Firefox reports about:blank at
// onCreated even for a tab opened *for a URL* — tabs.create({url}), an
// external-app link, window.open — and re-creating it then would drop the URL).
// Instead we wait for a signal:
//   - the tab settles on the actual new-tab page  -> it's an idle new tab, so
//     re-create it in the container now (see onUpdated);
//   - the tab makes a top-level navigation        -> reopen it in the container
//     carrying that URL (see handleRequest).
// tabId -> cookieStoreId
const pendingInherit = new Map();
const dropPendingInherit = (tabId) => pendingInherit.delete(tabId);

const isBlankNewTab = (url) =>
  !url || /^about:(blank|newtab|home|privatebrowsing)$/i.test(url);

browser.tabs.onCreated.addListener((tab) => {
  const coldStart = !booted;
  afterBoot(() => {
    handleCreated(tab);
    if (coldStart) catchUpSettled(tab.id);
  });
});

function handleCreated(tab) {
  // Capture the active container synchronously, before onActivated for this new
  // tab overwrites it. (Both go through afterBoot, so on a cold wake they still
  // run in event order.)
  const inheritFrom = activeStore.get(tab.windowId);
  const ours =
    ownNewTabs.has(tab.windowId) &&
    (tab.cookieStoreId || DEFAULT_STORE) === DEFAULT_STORE;
  if (ours) expectOwnTab(tab.windowId, -1);
  if (
    !ours &&
    settings.newTabInheritsContainer &&
    inheritFrom &&
    inheritFrom !== DEFAULT_STORE &&
    tab.openerTabId == null &&
    (tab.cookieStoreId || DEFAULT_STORE) === DEFAULT_STORE &&
    !tab.incognito &&
    isBlankNewTab(tab.url)
  ) {
    // Don't group it yet: it's about to be replaced by a tab in the container,
    // and grouping the doomed one would flash a "No Container" group. Whoever
    // resolves the pending entry places the tab if it turns out to stay.
    pendingInherit.set(tab.id, inheritFrom);
    return;
  }
  onTabSettled(tab.id);
}

/**
 * After a cold wake the tab's "finished loading" event can already have come
 * and gone before it was marked pending, and nothing else would resolve it.
 */
async function catchUpSettled(tabId) {
  let t;
  try {
    t = await browser.tabs.get(tabId);
  } catch {
    return;
  }
  const inheritFrom = pendingInherit.get(tabId);
  if (
    inheritFrom !== undefined &&
    t.status === "complete" &&
    /^about:(newtab|home)$/i.test(t.url || "")
  ) {
    pendingInherit.delete(tabId);
    serialize(() => maybeInheritContainer(tabId, inheritFrom));
  }
}

browser.tabs.onUpdated.addListener(
  (tabId, changeInfo, tab) => {
    const inheritFrom = pendingInherit.get(tabId);
    if (inheritFrom === undefined) return;
    const url = changeInfo.url ?? tab?.url ?? "";

    if (changeInfo.status === "complete" && /^about:(newtab|home)$/i.test(url)) {
      // Settled on the real new-tab page → a genuine idle new tab.
      pendingInherit.delete(tabId);
      serialize(() => maybeInheritContainer(tabId, inheritFrom));
    } else if (
      changeInfo.url !== undefined &&
      !isBlankNewTab(url) &&
      !/^https?:/i.test(url)
    ) {
      // Navigated somewhere we don't route (file:, data:, …) — stop tracking.
      // An http(s) navigation is left for handleRequest, which keeps the URL.
      pendingInherit.delete(tabId);
      onTabSettled(tabId);
    }
  },
  { properties: ["status", "url"] }
);

browser.tabs.onUpdated.addListener(
  (tabId, changeInfo, tab) => {
    if (!awaitingPlacement.has(tabId)) return;
    const navigated =
      changeInfo.url !== undefined && !isBlankNewTab(changeInfo.url);
    const idle = changeInfo.status === "complete" && isIdleNewTabPage(tab);
    if (!navigated && !idle) return;
    awaitingPlacement.delete(tabId);
    onTabSettled(tabId);
  },
  { properties: ["status", "url"] }
);

browser.tabs.onRemoved.addListener((tabId) => {
  dropPendingInherit(tabId);
  awaitingPlacement.delete(tabId);
});
browser.tabs.onAttached.addListener((tabId) => onTabSettled(tabId));

browser.contextualIdentities.onCreated.addListener(() =>
  serialize(buildMenus)
);
browser.contextualIdentities.onUpdated.addListener(() =>
  serialize(async () => {
    await syncAllGroupMeta();
    await buildMenus();
  })
);
browser.contextualIdentities.onRemoved.addListener((info) =>
  serialize(async () => {
    await forgetGroup(info.contextualIdentity.cookieStoreId);
    await buildMenus();
    await reconcileAll();
  })
);

browser.tabGroups.onRemoved.addListener((group) =>
  serialize(async () => {
    for (const [store, entry] of Object.entries(groupMap)) {
      if (entry.groupId === group.id) await forgetGroup(store);
    }
  })
);

/* ================================================================== *
 * Boot
 * ================================================================== */

const ready = serialize(async () => {
  try {
    await Promise.all([loadSettings(), loadGroupMap(), loadActiveStore()]);
    // Only fill in windows the persisted map doesn't know about: after a cold
    // wake the open tabs show the brand-new tab as active, which is not the
    // container we want to inherit.
    for (const t of await browser.tabs.query({ active: true })) {
      if (!activeStore.has(t.windowId)) {
        activeStore.set(t.windowId, t.cookieStoreId || DEFAULT_STORE);
      }
    }
    // Save what was seeded too: the page may be suspended before any tab
    // switch, and the next wake could not recover it.
    await persistActiveStore();
  } finally {
    finishBoot();
  }
  await buildMenus();
});

// Deferred so that, on a cold browser start, session restore has a moment to
// finish before the first reconcile. Mid-session wake-ups just reconcile ~2s
// later. Tests import this module and drive functions directly, so they opt out.
if (!globalThis.__CTG_TEST__) {
  scheduleReconcile(2000);
}

/* ------------------------------------------------------------------ *
 * Test surface — used by test/*.test.js, ignored by the extension.
 * ------------------------------------------------------------------ */
export {
  ready,
  placeTab,
  reconcileAll,
  syncAllGroupMeta,
  handleRequest,
  reopenInContainer,
  maybeInheritContainer,
  buildMenus,
  trackActive,
  activeStore,
};
export function __setSettleUntil(t) {
  settleUntil = t;
}
/** Resolves when the current serialize() queue has drained. */
export const settled = () => queue;
