import { test } from "node:test";
import assert from "node:assert/strict";

import { installFakeBrowser } from "./fake-browser.js";

let loadCounter = 0;

/** Fresh fake browser + fresh background.js module instance per call. */
async function loadBackground(init) {
  const harness = installFakeBrowser(init);
  const bg = await import(
    new URL(`../background.js?${++loadCounter}`, import.meta.url)
  );
  await bg.ready;
  return { ...harness, bg };
}

const WORK = { cookieStoreId: "c-work", name: "Work", color: "blue" };
const SHOP = { cookieStoreId: "c-shop", name: "Shopping", color: "red" };

test("new container tab creates a group named after its container", async () => {
  const h = await loadBackground({ containers: [WORK] });
  const t = h.addTab({ windowId: 1, cookieStoreId: "c-work" });

  await h.bg.placeTab(t.id);

  const groups = h.snapshotGroups();
  assert.equal(groups.length, 1);
  assert.equal(groups[0].title, "Work");
  assert.equal(groups[0].color, "blue");
  assert.equal(h.snapshotTabs().find((x) => x.id === t.id).g, groups[0].id);
});

test("a second tab in the same container reuses the group", async () => {
  const h = await loadBackground({ containers: [WORK] });
  const a = h.addTab({ windowId: 1, cookieStoreId: "c-work" });
  const b = h.addTab({ windowId: 1, cookieStoreId: "c-work" });

  await h.bg.placeTab(a.id);
  await h.bg.placeTab(b.id);

  assert.equal(h.snapshotGroups().length, 1);
  const tabs = h.snapshotTabs();
  assert.equal(tabs.find((x) => x.id === a.id).g, tabs.find((x) => x.id === b.id).g);
});

test("reconcile consolidates a stray tab into the container's existing window", async () => {
  const h = await loadBackground({ containers: [WORK] });
  // window 1: a Work group; window 2: an unrelated tab + a stray Work tab
  const w1 = h.addTab({ windowId: 1, cookieStoreId: "c-work" });
  await h.bg.placeTab(w1.id);
  h.addTab({ windowId: 2, cookieStoreId: "firefox-default" });
  const stray = h.addTab({ windowId: 2, cookieStoreId: "c-work" });

  await h.bg.reconcileAll();

  const s = h.snapshotTabs().find((x) => x.id === stray.id);
  assert.equal(s.w, 1, "stray tab moved to window 1");
  assert.equal(h.snapshotGroups().length, 1);
  assert.equal(s.g, h.snapshotGroups()[0].id);
});

test("reconcile merges two same-named groups across windows into the oldest", async () => {
  const h = await loadBackground({ containers: [WORK] });
  const a = h.addTab({ windowId: 1, cookieStoreId: "c-work" });
  h.addTab({ windowId: 1, cookieStoreId: "firefox-default" });
  await h.bg.placeTab(a.id); // group #1 in window 1

  // Independently make a second "Work" group in window 2.
  const b = h.addTab({ windowId: 2, cookieStoreId: "c-work" });
  h.addTab({ windowId: 2, cookieStoreId: "firefox-default" });
  const g2 = await h.browser.tabs.group({
    tabIds: [b.id],
    createProperties: { windowId: 2 },
  });
  await h.browser.tabGroups.update(g2, { title: "Work" });
  assert.equal(h.snapshotGroups().length, 2);

  await h.bg.reconcileAll();

  const groups = h.snapshotGroups();
  assert.equal(groups.length, 1, "duplicate group drained and dropped");
  assert.equal(groups[0].title, "Work");
  for (const id of [a.id, b.id]) {
    assert.equal(h.snapshotTabs().find((x) => x.id === id).g, groups[0].id);
  }
});

test("newTabPosition: leftmost vs rightmost placement in the group", async () => {
  for (const [pos, expectFirst] of [
    ["rightmost", false],
    ["leftmost", true],
  ]) {
    const h = await loadBackground({
      containers: [WORK],
      storageLocal: { settings: { newTabPosition: pos } },
    });
    const a = h.addTab({ windowId: 1, cookieStoreId: "c-work" });
    const b = h.addTab({ windowId: 1, cookieStoreId: "c-work" });
    await h.bg.placeTab(a.id);
    await h.bg.placeTab(b.id);
    // newcomer arrives: an ungrouped Work tab created "in the middle"
    const c = h.addTab({ windowId: 1, cookieStoreId: "c-work" });
    await h.bg.placeTab(c.id);

    const groupId = h.snapshotGroups()[0].id;
    const inGroup = h
      .snapshotTabs()
      .filter((x) => x.g === groupId)
      .sort((x, y) => x.i - y.i)
      .map((x) => x.id);
    if (expectFirst) {
      assert.equal(inGroup[0], c.id, `${pos}: newcomer is first`);
    } else {
      assert.equal(inGroup[inGroup.length - 1], c.id, `${pos}: newcomer is last`);
    }
  }
});

test("reopenInContainer moves a container tab back to no container", async () => {
  const h = await loadBackground({ containers: [WORK] });
  const t = h.addTab({
    windowId: 1,
    cookieStoreId: "c-work",
    url: "https://example.com/",
  });

  const acted = await h.bg.reopenInContainer(await h.browser.tabs.get(t.id), "firefox-default");

  assert.equal(acted, true);
  assert.equal(h.state.tabs.length, 1);
  assert.equal(h.state.tabs[0].cookieStoreId, "firefox-default");
  assert.equal(h.state.tabs[0].url, "https://example.com/");
  assert.ok(!h.state.tabs.some((x) => x.id === t.id), "original tab closed");

  // already in no container -> no-op
  const again = await h.bg.reopenInContainer(await h.browser.tabs.get(h.state.tabs[0].id), "firefox-default");
  assert.equal(again, false);
});

test("new-tab inheritance: blank tab adopts the active tab's container", async () => {
  const h = await loadBackground({
    containers: [WORK],
    storageLocal: { settings: { newTabInheritsContainer: true } },
  });
  const current = h.addTab({ windowId: 1, cookieStoreId: "c-work", active: true });
  await h.bg.trackActive(1, current.id);

  const blank = h.addTab({
    windowId: 1,
    cookieStoreId: "firefox-default",
    url: "about:newtab",
    active: true,
  });
  await h.bg.maybeInheritContainer(blank.id, "c-work");

  const stores = h.state.tabs.map((t) => t.cookieStoreId).sort();
  assert.deepEqual(stores, ["c-work", "c-work"]);
  assert.ok(!h.state.tabs.some((t) => t.id === blank.id), "blank tab replaced");
});

test("new-tab inheritance: a link-opened tab (has opener) is left alone", async () => {
  const h = await loadBackground({
    containers: [WORK],
    storageLocal: { settings: { newTabInheritsContainer: true } },
  });
  const blank = h.addTab({
    windowId: 1,
    cookieStoreId: "firefox-default",
    url: "about:blank",
    openerTabId: 42,
  });
  await h.bg.maybeInheritContainer(blank.id, "c-work");
  assert.equal(h.state.tabs.length, 1);
  assert.equal(h.state.tabs[0].cookieStoreId, "firefox-default");
});

test("new-tab inheritance: a tab that navigates on its own (Open and Fill) is left alone", async () => {
  const h = await loadBackground({
    containers: [WORK],
    storageLocal: { settings: { newTabInheritsContainer: true } },
  });
  h.addTab({ windowId: 1, cookieStoreId: "c-work", active: true });
  const t = h.addTab({
    windowId: 1,
    cookieStoreId: "firefox-default",
    url: "about:blank",
    active: true,
  });
  // by the time the deferred check runs, the tab has committed a real URL
  await h.browser.tabs.update(t.id, { url: "https://vault.example.com/" });

  await h.bg.maybeInheritContainer(t.id, "c-work");

  assert.equal(h.state.tabs.length, 2);
  const still = h.state.tabs.find((x) => x.id === t.id);
  assert.ok(still, "the created tab survives");
  assert.equal(still.cookieStoreId, "firefox-default");
});

test("new-tab inheritance event flow: a finished blank tab is inherited", async () => {
  const h = await loadBackground({
    containers: [WORK],
    storageLocal: { settings: { newTabInheritsContainer: true } },
  });
  const cur = h.addTab({ windowId: 1, cookieStoreId: "c-work", active: true });
  await h.bg.trackActive(1, cur.id);

  const blank = h.addTab({
    windowId: 1,
    cookieStoreId: "firefox-default",
    url: "about:newtab",
    active: true,
  });
  h.emit("tabs.onCreated", blank);
  h.emit("tabs.onUpdated", blank.id, { status: "complete" }, {
    ...blank,
    url: "about:newtab",
  });
  await h.bg.settled();

  assert.ok(!h.state.tabs.some((x) => x.id === blank.id), "blank tab replaced");
  assert.deepEqual(
    h.state.tabs.map((x) => x.cookieStoreId).sort(),
    ["c-work", "c-work"]
  );
});

test("new-tab inheritance: a pending tab that navigates is reopened in the container, carrying its URL", async () => {
  // Covers the external-link and tabs.create({url}) / "Open and Fill" shapes:
  // a blank tab that then navigates should end up in the container AT that URL.
  const h = await loadBackground({
    containers: [WORK],
    storageLocal: { settings: { newTabInheritsContainer: true } },
  });
  const cur = h.addTab({ windowId: 1, cookieStoreId: "c-work", active: true });
  await h.bg.trackActive(1, cur.id);

  const t = h.addTab({
    windowId: 1,
    cookieStoreId: "firefox-default",
    url: "about:blank",
    active: true,
  });
  h.emit("tabs.onCreated", t);
  // about:blank may even "complete" before the navigation — must not matter
  h.emit("tabs.onUpdated", t.id, { status: "complete" }, { ...t, url: "about:blank" });

  const res = await h.bg.handleRequest({
    tabId: t.id,
    frameId: 0,
    url: "https://mail.example.com/message/42",
  });
  await h.bg.settled();

  assert.deepEqual(res, { cancel: true });
  assert.equal(h.state.tabs.length, 2);
  const reopened = h.state.tabs.find((x) => x.id !== cur.id);
  assert.equal(reopened.cookieStoreId, "c-work");
  assert.equal(reopened.url, "https://mail.example.com/message/42");
  assert.ok(!h.state.tabs.some((x) => x.id === t.id), "original blank tab closed");
});

test("new-tab inheritance: a blank tab left idle stays put until it navigates", async () => {
  const h = await loadBackground({
    containers: [WORK],
    storageLocal: { settings: { newTabInheritsContainer: true } },
  });
  const cur = h.addTab({ windowId: 1, cookieStoreId: "c-work", active: true });
  await h.bg.trackActive(1, cur.id);
  const blank = h.addTab({
    windowId: 1,
    cookieStoreId: "firefox-default",
    url: "about:blank",
    active: true,
  });
  h.emit("tabs.onCreated", blank);
  h.emit("tabs.onUpdated", blank.id, { status: "complete" }, {
    ...blank,
    url: "about:blank",
  });
  await h.bg.settled();

  assert.equal(h.state.tabs.length, 2);
  const still = h.state.tabs.find((x) => x.id === blank.id);
  assert.ok(still, "blank tab still there");
  assert.equal(still.cookieStoreId, "firefox-default");
});

test("container rename propagates to the existing group", async () => {
  const h = await loadBackground({ containers: [WORK] });
  const t = h.addTab({ windowId: 1, cookieStoreId: "c-work" });
  await h.bg.placeTab(t.id);
  assert.equal(h.snapshotGroups()[0].title, "Work");

  h.setContainer({ cookieStoreId: "c-work", name: "Job", color: "green" });
  await h.bg.syncAllGroupMeta();

  const g = h.snapshotGroups()[0];
  assert.equal(g.title, "Job");
  assert.equal(g.color, "green");
});

test("last window is never emptied by consolidation", async () => {
  const h = await loadBackground({ containers: [WORK] });
  // Only one window, one tab.
  const only = h.addTab({ windowId: 1, cookieStoreId: "c-work" });
  await h.bg.reconcileAll();
  assert.equal(h.snapshotTabs().find((x) => x.id === only.id).w, 1);
  assert.equal(h.state.tabs.length, 1);
});

test("two containers get two independent groups", async () => {
  const h = await loadBackground({
    containers: [WORK, SHOP],
    storageLocal: { settings: { newGroupWindow: "current" } },
  });
  const a = h.addTab({ windowId: 1, cookieStoreId: "c-work" });
  const b = h.addTab({ windowId: 1, cookieStoreId: "c-shop" });
  await h.bg.placeTab(a.id);
  await h.bg.placeTab(b.id);

  const groups = h.snapshotGroups();
  assert.equal(groups.length, 2);
  assert.deepEqual(groups.map((g) => g.title).sort(), ["Shopping", "Work"]);
});

test("newGroupWindow: a brand-new group opens in a new window by default", async () => {
  const h = await loadBackground({ containers: [WORK] });
  h.addTab({ windowId: 1, cookieStoreId: "firefox-default" }); // a sibling
  const t = h.addTab({ windowId: 1, cookieStoreId: "c-work" });

  await h.bg.placeTab(t.id);

  const moved = h.snapshotTabs().find((x) => x.id === t.id);
  assert.notEqual(moved.w, 1, "tab popped out to a new window");
  const groups = h.snapshotGroups();
  assert.equal(groups.length, 1);
  assert.equal(groups[0].w, moved.w, "group is in the new window");
});

test("newGroupWindow 'current': a brand-new group stays put", async () => {
  const h = await loadBackground({
    containers: [WORK],
    storageLocal: { settings: { newGroupWindow: "current" } },
  });
  h.addTab({ windowId: 1, cookieStoreId: "firefox-default" });
  const t = h.addTab({ windowId: 1, cookieStoreId: "c-work" });

  await h.bg.placeTab(t.id);

  assert.equal(h.snapshotTabs().find((x) => x.id === t.id).w, 1);
  assert.equal(h.snapshotGroups()[0].w, 1);
});

test("newGroupWindow: a tab alone in its window is not moved", async () => {
  const h = await loadBackground({ containers: [WORK] });
  const t = h.addTab({ windowId: 1, cookieStoreId: "c-work" }); // the only tab

  await h.bg.placeTab(t.id);

  assert.equal(h.snapshotTabs().find((x) => x.id === t.id).w, 1);
  assert.equal(h.snapshotGroups()[0].w, 1);
});

/** Record every tabs.group / tabs.move / windows.create call the extension makes. */
function spyOnPlacement(h) {
  const calls = { group: [], move: [], createWindow: [] };
  const wrap = (obj, name, bucket) => {
    const orig = obj[name].bind(obj);
    obj[name] = (...args) => {
      calls[bucket].push(args[0]);
      return orig(...args);
    };
  };
  wrap(h.browser.tabs, "group", "group");
  wrap(h.browser.tabs, "move", "move");
  wrap(h.browser.windows, "create", "createWindow");
  return calls;
}

test("new-tab inheritance: replacement is created in the window holding the group, never grouped as a default tab", async () => {
  const h = await loadBackground({
    containers: [WORK],
    storageLocal: {
      settings: {
        newTabInheritsContainer: true,
        groupDefaultContainer: true,
        newGroupWindow: "current",
      },
    },
  });
  // The Work group lives in window 2; the user is on a Work tab in window 1.
  const inGroup = h.addTab({ windowId: 2, cookieStoreId: "c-work" });
  await h.bg.placeTab(inGroup.id);
  const workGroup = h.snapshotGroups()[0].id;
  const cur = h.addTab({ windowId: 1, cookieStoreId: "c-work", active: true });
  await h.bg.trackActive(1, cur.id);

  const blank = h.addTab({
    windowId: 1,
    cookieStoreId: "firefox-default",
    url: "about:newtab",
    active: true,
  });
  const calls = spyOnPlacement(h);
  h.emit("tabs.onCreated", blank);
  h.emit("tabs.onUpdated", blank.id, { status: "complete" }, {
    ...blank,
    url: "about:newtab",
  });
  await h.bg.settled();

  assert.ok(!h.state.tabs.some((x) => x.id === blank.id), "blank tab replaced");
  const fresh = h.state.tabs.find(
    (x) => ![blank.id, cur.id, inGroup.id].includes(x.id)
  );
  assert.equal(fresh.cookieStoreId, "c-work");
  assert.equal(fresh.windowId, 2, "created directly in the group's window");
  // Real Firefox fires onCreated for the tab we just made; the fake doesn't.
  h.emit("tabs.onCreated", fresh);
  await h.bg.settled();
  assert.equal(fresh.groupId, workGroup);
  assert.ok(fresh.active, "replacement is the active tab");
  assert.equal(h.state.focusedWindowId, 2, "group's window raised");

  assert.ok(
    calls.group.every((c) => !c.tabIds.includes(blank.id)),
    "the doomed default tab was never grouped"
  );
  assert.ok(
    calls.move.every((c) => c.windowId == null),
    "no cross-window move (it would drop address-bar focus)"
  );
  assert.equal(calls.createWindow.length, 0);
});

test("new-tab inheritance: a pending tab that leaves for a non-routed URL is grouped after all", async () => {
  const h = await loadBackground({
    containers: [WORK],
    storageLocal: {
      settings: {
        newTabInheritsContainer: true,
        groupDefaultContainer: true,
        newGroupWindow: "current",
      },
    },
  });
  const cur = h.addTab({ windowId: 1, cookieStoreId: "c-work", active: true });
  await h.bg.trackActive(1, cur.id);
  const t = h.addTab({
    windowId: 1,
    cookieStoreId: "firefox-default",
    url: "about:blank",
    active: true,
  });

  h.emit("tabs.onCreated", t);
  await h.bg.settled();
  assert.equal(
    h.snapshotGroups().filter((g) => g.title === "No Container").length,
    0,
    "not grouped while it might still be replaced"
  );

  h.emit("tabs.onUpdated", t.id, { url: "file:///tmp/x" }, {
    ...t,
    url: "file:///tmp/x",
  });
  await h.bg.settled();

  const group = h.snapshotGroups().find((g) => g.title === "No Container");
  assert.ok(group, "now placed in the No Container group");
  assert.equal(h.snapshotTabs().find((x) => x.id === t.id).g, group.id);
});

test("new-tab inheritance: with the group in the same window, no lookups delay the swap", async () => {
  const h = await loadBackground({
    containers: [WORK],
    storageLocal: {
      settings: { newTabInheritsContainer: true, newGroupWindow: "current" },
    },
  });
  const cur = h.addTab({ windowId: 1, cookieStoreId: "c-work", active: true });
  await h.bg.placeTab(cur.id); // Work group in window 1, remembered
  await h.bg.trackActive(1, cur.id);
  const blank = h.addTab({
    windowId: 1,
    cookieStoreId: "firefox-default",
    url: "about:newtab",
    active: true,
  });

  // Anything beyond tabs.get -> tabs.create -> tabs.remove is latency the user
  // sees as the doomed tab lingering.
  const lookups = [];
  for (const [obj, name] of [
    [h.browser.contextualIdentities, "get"],
    [h.browser.contextualIdentities, "query"],
    [h.browser.windows, "getAll"],
    [h.browser.tabGroups, "get"],
    [h.browser.tabGroups, "query"],
  ]) {
    const orig = obj[name].bind(obj);
    obj[name] = (...a) => {
      lookups.push(name);
      return orig(...a);
    };
  }

  await h.bg.maybeInheritContainer(blank.id, "c-work");

  assert.deepEqual(lookups, []);
  assert.ok(!h.state.tabs.some((x) => x.id === blank.id), "blank tab replaced");
  assert.equal(
    h.state.tabs.filter((x) => x.cookieStoreId === "c-work").length,
    2
  );
});

/**
 * Firefox suspends an idle MV3 event page and wakes it with the very event that
 * needs handling. Storage is held back until `wake()` is called, so events fired
 * before then are guaranteed to arrive ahead of boot.
 */
async function coldWake(init) {
  const harness = installFakeBrowser(init);
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  const get = harness.browser.storage.local.get;
  harness.browser.storage.local.get = async (keys) => {
    await gate;
    return get(keys);
  };
  harness.wake = release;
  /** By the time anyone asks, the tab has finished loading `url`. */
  harness.loaded = (id, url) =>
    Object.assign(
      harness.state.tabs.find((x) => x.id === id),
      { url, status: "complete" }
    );
  const bg = await import(
    new URL(`../background.js?${++loadCounter}`, import.meta.url)
  );
  return { ...harness, bg };
}

test("cold wake: the first Ctrl+T after the page was suspended is still inherited", async () => {
  const h = await coldWake({
    containers: [WORK],
    storageLocal: { settings: { newTabInheritsContainer: true } },
    storageSession: { activeStore: { 1: "c-work" } },
  });
  h.addTab({ windowId: 1, cookieStoreId: "c-work" });
  const blank = h.addTab({
    windowId: 1,
    cookieStoreId: "firefox-default",
    url: "about:blank",
    active: true,
  });

  h.emit("tabs.onCreated", blank);
  h.emit("tabs.onActivated", { tabId: blank.id, windowId: 1 });
  h.emit("tabs.onUpdated", blank.id, { status: "complete", url: "about:newtab" }, {
    ...blank,
    url: "about:newtab",
    status: "complete",
  });
  h.loaded(blank.id, "about:newtab");
  h.wake();
  await h.bg.ready;
  await h.bg.settled();

  assert.ok(!h.state.tabs.some((x) => x.id === blank.id), "blank tab replaced");
  assert.equal(
    h.state.tabs.filter((x) => x.cookieStoreId === "c-work").length,
    2
  );
});

test("cold wake: an external link that navigates before boot finishes is still reopened in the container", async () => {
  const h = await coldWake({
    containers: [WORK],
    storageLocal: { settings: { newTabInheritsContainer: true } },
    storageSession: { activeStore: { 1: "c-work" } },
  });
  h.addTab({ windowId: 1, cookieStoreId: "c-work" });
  const t = h.addTab({
    windowId: 1,
    cookieStoreId: "firefox-default",
    url: "about:blank",
    active: true,
  });

  h.emit("tabs.onCreated", t);
  h.emit("tabs.onActivated", { tabId: t.id, windowId: 1 });
  const request = h.bg.handleRequest({
    tabId: t.id,
    frameId: 0,
    url: "https://mail.example.com/message/42",
  });
  h.wake();
  const res = await request;
  await h.bg.settled();

  assert.deepEqual(res, { cancel: true });
  const reopened = h.state.tabs.find((x) => x.url === "https://mail.example.com/message/42");
  assert.ok(reopened, "reopened carrying the URL");
  assert.equal(reopened.cookieStoreId, "c-work");
});

test("the active container is persisted so it survives suspension", async () => {
  const h = await loadBackground({ containers: [WORK] });
  const cur = h.addTab({ windowId: 1, cookieStoreId: "c-work", active: true });

  await h.bg.trackActive(1, cur.id);

  assert.deepEqual(h.state.storageSession.activeStore, { 1: "c-work" });
});

test("a failed boot never leaves a blocking request waiting", { timeout: 2000 }, async () => {
  const h = installFakeBrowser({ containers: [WORK] });
  h.browser.storage.local.get = async () => {
    throw new Error("storage unavailable");
  };
  const bg = await import(
    new URL(`../background.js?${++loadCounter}`, import.meta.url)
  );

  // If boot's failure were allowed to skip finishBoot(), this would hang and
  // every page load in the browser would stall behind it.
  const res = await bg.handleRequest({
    tabId: 5,
    frameId: 0,
    url: "https://example.com/",
  });
  assert.deepEqual(res, {});
});

const BOTH_ON = {
  settings: { newTabInheritsContainer: true, groupDefaultContainer: true },
};

test("a blank new tab is never moved to another window (that drops address-bar focus)", async () => {
  for (const newGroupWindow of ["current", "new"]) {
    for (const groupElsewhere of [true, false]) {
      const h = await loadBackground({
        containers: [WORK],
        storageLocal: { settings: { groupDefaultContainer: true, newGroupWindow } },
      });
      if (groupElsewhere) {
        const old = h.addTab({ windowId: 2, url: "https://example.com/" });
        await h.bg.placeTab(old.id); // "No Container" group lives in window 2
      }
      h.addTab({ windowId: 1, cookieStoreId: "c-work", url: "https://w.test/" });
      const blank = h.addTab({ windowId: 1, url: "about:newtab", active: true });

      await h.bg.placeTab(blank.id);
      await h.bg.reconcileAll();

      const after = h.state.tabs.find((x) => x.id === blank.id);
      assert.equal(after.windowId, 1, `${newGroupWindow}/${groupElsewhere}`);
    }
  }
});

test("a deferred new tab joins its group once it goes somewhere", async () => {
  const h = await loadBackground({
    containers: [WORK],
    storageLocal: { settings: { groupDefaultContainer: true } },
  });
  const old = h.addTab({ windowId: 2, url: "https://example.com/" });
  await h.bg.placeTab(old.id);
  h.addTab({ windowId: 1, cookieStoreId: "c-work", url: "https://w.test/" });
  const blank = h.addTab({ windowId: 1, url: "about:newtab", active: true });
  await h.bg.placeTab(blank.id);

  await h.browser.tabs.update(blank.id, { url: "https://there.test/" });
  h.emit("tabs.onUpdated", blank.id, { url: "https://there.test/" }, {
    ...blank,
    url: "https://there.test/",
  });
  await h.bg.settled();

  const tabs = h.snapshotTabs();
  const moved = tabs.find((x) => x.id === blank.id);
  assert.equal(moved.w, 2);
  assert.equal(moved.g, tabs.find((x) => x.id === old.id).g);
});

test("cold wake right after startup, before any tab switch, still inherits", async () => {
  // First life of the page: boots with a Work tab active; no onActivated fires.
  const first = installFakeBrowser({ containers: [WORK], storageLocal: BOTH_ON });
  first.addTab({ windowId: 1, cookieStoreId: "c-work", active: true });
  const bg1 = await import(
    new URL(`../background.js?${++loadCounter}`, import.meta.url)
  );
  await bg1.ready;

  // Suspended, then woken by Ctrl+T: only storage carries over.
  const h = await coldWake({
    containers: [WORK],
    storageLocal: BOTH_ON,
    storageSession: first.state.storageSession,
  });
  h.addTab({ windowId: 1, cookieStoreId: "c-work" });
  const blank = h.addTab({ windowId: 1, url: "about:newtab", active: true });
  h.emit("tabs.onCreated", blank);
  h.emit("tabs.onActivated", { tabId: blank.id, windowId: 1 });
  h.emit("tabs.onUpdated", blank.id, { status: "complete", url: "about:newtab" }, {
    ...blank,
    status: "complete",
  });
  h.loaded(blank.id, "about:newtab");
  h.wake();
  await h.bg.ready;
  await h.bg.settled();

  assert.ok(!h.state.tabs.some((x) => x.id === blank.id), "blank tab replaced");
  // Replaced is not enough: it has to have landed in the container.
  assert.equal(
    h.state.tabs.filter((x) => x.cookieStoreId === "c-work").length,
    2
  );
});

/** A blank tab that has finished loading the new-tab page. */
function openSettledTab(h, props) {
  const t = h.addTab({ url: "about:newtab", active: true, ...props });
  return Object.assign(h.state.tabs.find((x) => x.id === t.id), {
    status: "complete",
  });
}

test("a blank container tab whose group is elsewhere is recreated there, not moved", async () => {
  const h = await loadBackground({ containers: [WORK] });
  const member = h.addTab({ windowId: 2, cookieStoreId: "c-work", url: "https://w.test/" });
  await h.bg.placeTab(member.id);
  h.addTab({ windowId: 1, url: "https://plain.test/" });
  // "Open in New Container Tab" from window 1; still loading when first seen.
  const t = h.addTab({ windowId: 1, cookieStoreId: "c-work", url: "about:blank", active: true });
  const calls = spyOnPlacement(h);

  h.emit("tabs.onCreated", t);
  await h.bg.settled();
  const live = Object.assign(h.state.tabs.find((x) => x.id === t.id), {
    url: "about:newtab",
    status: "complete",
  });
  h.emit("tabs.onUpdated", t.id, { status: "complete" }, { ...live });
  await h.bg.settled();

  assert.ok(!h.state.tabs.some((x) => x.id === t.id), "original replaced");
  const fresh = h.state.tabs.find((x) => x.windowId === 2 && x.id !== member.id);
  assert.equal(fresh.cookieStoreId, "c-work");
  assert.ok(fresh.active);
  assert.equal(h.state.focusedWindowId, 2);
  h.emit("tabs.onCreated", fresh);
  await h.bg.settled();
  assert.equal(fresh.groupId, h.state.tabs.find((x) => x.id === member.id).groupId);
  assert.ok(calls.move.every((c) => c.windowId == null), "no cross-window move");
});

test("recreating a no-container tab doesn't make it inherit the other window's container", async () => {
  const h = await loadBackground({ containers: [WORK], storageLocal: BOTH_ON });
  const plain = h.addTab({ windowId: 2, url: "https://plain.test/" });
  await h.bg.placeTab(plain.id); // "No Container" group in window 2
  const work = h.addTab({ windowId: 2, cookieStoreId: "c-work", url: "https://w.test/", active: true });
  await h.bg.trackActive(2, work.id); // window 2 is "on" a Work tab
  h.addTab({ windowId: 1, url: "https://other.test/" });
  const t = openSettledTab(h, { windowId: 1 });

  await h.bg.placeTab(t.id);
  const fresh = h.state.tabs.find((x) => x.windowId === 2 && ![plain.id, work.id].includes(x.id));
  h.emit("tabs.onCreated", fresh);
  h.emit("tabs.onUpdated", fresh.id, { status: "complete" }, {
    ...fresh,
    url: "about:newtab",
    status: "complete",
  });
  await h.bg.settled();

  const after = h.state.tabs.find((x) => x.id === fresh.id);
  assert.ok(after, "replacement was not swapped again");
  assert.equal(after.cookieStoreId, "firefox-default");
  assert.equal(after.groupId, h.state.tabs.find((x) => x.id === plain.id).groupId);
});

test("a blank tab that needs a new group in a new window gets one at once", async () => {
  const h = await loadBackground({ containers: [WORK] });
  h.addTab({ windowId: 1, url: "https://plain.test/" });
  const t = openSettledTab(h, { windowId: 1, cookieStoreId: "c-work" });
  const calls = spyOnPlacement(h);

  await h.bg.placeTab(t.id);
  assert.ok(!h.state.tabs.some((x) => x.id === t.id), "original replaced");
  const fresh = h.state.tabs.find((x) => x.cookieStoreId === "c-work");
  assert.notEqual(fresh.windowId, 1);
  assert.equal(calls.createWindow[0].tabId, undefined, "tab not moved into it");
  h.emit("tabs.onCreated", fresh);
  await h.bg.settled();

  assert.equal(h.groupTitle(fresh.groupId), "Work");
  assert.equal(calls.createWindow.length, 1, "no further windows");
});

/** A Work group in window 2, plus an unrelated page in window 1. */
async function workGroupElsewhere(init = {}) {
  const h = await loadBackground({ containers: [WORK], ...init });
  const member = h.addTab({ windowId: 2, cookieStoreId: "c-work", url: "https://w.test/" });
  await h.bg.placeTab(member.id);
  h.addTab({ windowId: 1, url: "https://plain.test/" });
  return { h, member };
}

test("the menu's 'move to group' still moves an unused new tab", async () => {
  const { h, member } = await workGroupElsewhere();
  const t = h.addTab({ windowId: 1, cookieStoreId: "c-work", url: "about:blank", active: true });

  h.emit("menus.onClicked", { menuItemId: "ctg-regroup" }, { ...t });
  await h.bg.settled();

  const after = h.state.tabs.find((x) => x.id === t.id);
  assert.equal(after.windowId, 2);
  assert.equal(after.groupId, h.state.tabs.find((x) => x.id === member.id).groupId);
});

test("a tab that navigates while being placed is moved, not left waiting", async () => {
  const { h } = await workGroupElsewhere();
  const t = h.addTab({ windowId: 1, cookieStoreId: "c-work", url: "about:blank", active: true });
  // It commits a URL after placeTab's first look at it.
  const getAll = h.browser.windows.getAll;
  h.browser.windows.getAll = async (...a) => {
    h.state.tabs.find((x) => x.id === t.id).url = "https://late.test/";
    return getAll(...a);
  };

  await h.bg.placeTab(t.id);

  assert.equal(h.state.tabs.find((x) => x.id === t.id).windowId, 2);
});

test("a failed recreate doesn't exempt the user's next new tab from inheritance", async () => {
  const h = await loadBackground({ containers: [WORK], storageLocal: BOTH_ON });
  const plain = h.addTab({ windowId: 2, url: "https://plain.test/" });
  await h.bg.placeTab(plain.id); // "No Container" group in window 2
  const work = h.addTab({ windowId: 2, cookieStoreId: "c-work", url: "https://w.test/", active: true });
  await h.bg.trackActive(2, work.id);
  h.addTab({ windowId: 1, url: "https://other.test/" });
  const doomed = openSettledTab(h, { windowId: 1 });

  const create = h.browser.tabs.create;
  h.browser.tabs.create = async () => {
    throw new Error("window went away");
  };
  await assert.rejects(h.bg.placeTab(doomed.id));
  h.browser.tabs.create = create;

  const next = openSettledTab(h, { windowId: 2 }); // Ctrl+T on the Work tab
  h.emit("tabs.onCreated", next);
  h.emit("tabs.onUpdated", next.id, { status: "complete" }, { ...next });
  await h.bg.settled();

  assert.ok(!h.state.tabs.some((x) => x.id === next.id), "swapped as usual");
  assert.equal(h.state.tabs.filter((x) => x.cookieStoreId === "c-work").length, 2);
});
