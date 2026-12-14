import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { createMatch, step, enqueueCommand, snapshotFor, canonicalState, RULES, COMMAND_COSTS } from "../shared/sim.mjs";
import { NetworkCoordinator } from "../public/network-coordinator.mjs";

// This exercises the real controller, with a small DOM/Canvas stand-in.
// It does not establish browser rendering, focus behavior or visual acceptance.
const appSource = (await readFile(new URL("../public/app.mjs", import.meta.url), "utf8"))
  .replace(/^import .+;\n/gm, "");

function controller(fetchReply = async () => { throw new Error("Unexpected network request"); }) {
  const elements = new Map();
  const storage = new Map();
  const timers = new Map();
  const requests = [];
  const animationFrames = [];
  let timerId = 0;
  let clock = 0;
  let document;
  const drawing = new Proxy({}, {
    get(target, key) {
      if (key in target) return target[key];
      if (key === "createLinearGradient" || key === "createRadialGradient") return () => ({ addColorStop() {} });
      return () => {};
    },
    set(target, key, value) { target[key] = value; return true; }
  });
  function element(id = "") {
    const classes = new Set();
    const listeners = new Map();
    const captures = new Set();
    return {
      id, hidden: false, inert: false, open: false, value: "", textContent: "", innerHTML: "", disabled: false,
      checked: false, children: [], dataset: {}, style: {}, listeners, captures, attributes: {},
      classList: {
        add: (...items) => items.forEach((item) => classes.add(item)),
        remove: (...items) => items.forEach((item) => classes.delete(item)),
        contains: (item) => classes.has(item),
        toggle(item, force) {
          const present = force === undefined ? !classes.has(item) : force;
          if (present) classes.add(item); else classes.delete(item);
          return present;
        }
      },
      get firstElementChild() { return this.children[0]; },
      append(...items) { this.children.push(...items); },
      replaceChildren(...items) { this.children = items; },
      addEventListener(type, listener) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(listener);
      },
      setAttribute(name, value) { this.attributes[name] = value; },
      getContext: () => drawing,
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 1200, height: 600 }),
      focus() { document.activeElement = this; },
      matches(selector) { return selector.includes("input") && ["player-name", "join-code"].includes(id); },
      showModal() { this.open = true; },
      close() { this.open = false; },
      setPointerCapture(pointerId) { captures.add(pointerId); },
      releasePointerCapture(pointerId) { captures.delete(pointerId); }
    };
  }
  const get = (id) => {
    if (!elements.has(id)) elements.set(id, element(id));
    return elements.get(id);
  };
  document = {
    getElementById: get,
    createElement: () => element(),
    body: element("body"),
    hidden: false,
    addEventListener() {},
    activeElement: null
  };
  get("player-name").value = "Commander";
  get("selection-health").append(element());
  get("tutorial-progress").append(...Array.from({ length: 6 }, () => element()));
  for (const id of ["waiting", "game", "result-overlay", "battle-toast", "command-hint", "boot-error"]) get(id).hidden = true;
  const sandbox = {
    createMatch, step, enqueueCommand, snapshotFor, RULES, COMMAND_COSTS, NetworkCoordinator,
    document,
    window: { matchMedia: () => ({ matches: false }), devicePixelRatio: 1, addEventListener() {} },
    navigator: { clipboard: { async writeText() {} } },
    performance: { now: () => clock },
    sessionStorage: {
      getItem: (key) => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, value),
      removeItem: (key) => storage.delete(key)
    },
    requestAnimationFrame: (callback) => animationFrames.push(callback),
    setTimeout: (callback, delay) => { const id = ++timerId; timers.set(id, { callback, delay }); return id; },
    clearTimeout: (id) => timers.delete(id),
    AbortController,
    fetch: async (path, options) => {
      const body = options.body ? JSON.parse(options.body) : undefined;
      requests.push({ path, body });
      const reply = await fetchReply(path, body);
      return { ok: true, status: 200, json: async () => reply };
    }
  };
  vm.createContext(sandbox);
  vm.runInContext(appSource + "\nglobalThis.testController = {" +
    "startPractice, playAgain, leaveMatch, resumeRoom, applyRoom, applySnapshot, sendCommand, frame, showTerminalResult, " +
    "state: () => localMatch, snapshot: () => view, mode: () => mode, room: () => roomCode, " +
    "selectHall: () => chooseEntities(ownEntities('hall')), " +
    "seedOldInteraction: () => { keys.add('arrowright'); drag = {pointerId:7}; canvas.setPointerCapture(7); hoveredId='e2'; pointer.inside=true; activeCommand='build'; buildKind='tower'; commandMarkers.push({x:1,y:1,at:0}); toast('Old match notice'); }, " +
    "interaction: () => ({keys:[...keys],drag,hoveredId,pointerInside:pointer.inside,activeCommand,buildKind,markers:commandMarkers.length,toastTimer})" +
    "};", sandbox, { filename: "app.mjs" });
  return {
    app: sandbox.testController, get, storage, requests, timers,
    click: async (id) => { for (const listener of get(id).listeners.get("click") || []) await listener({}); },
    setClock: (value) => { clock = value; }
  };
}

test("practice result settles old UI input and Play again recreates the original treasury, counters and world", async () => {
  const h = controller();
  await h.click("start-practice");
  const initial = canonicalState(h.app.state());
  h.app.selectHall();
  const hall = h.app.snapshot().entities.find((e) => e.kind === "hall");
  await h.app.sendCommand({ kind: "train", buildingId: hall.id, unitKind: "worker" });
  step(h.app.state(), 65);
  assert.equal(h.app.state().players[0].food, 90);
  h.app.seedOldInteraction();
  const oldToast = h.app.interaction().toastTimer;
  h.get("help-dialog").showModal();
  h.get("menu-dialog").showModal();
  h.app.state().players[0].score = RULES.scoreToWin;
  step(h.app.state());
  h.app.applySnapshot(snapshotFor(h.app.state(), "p1"));
  assert.equal(h.get("result-overlay").hidden, false);
  assert.equal(h.get("result-heading").textContent, "Victory.");
  assert.equal(h.get("help-dialog").open, false, "a native help dialog must not cover the result");
  assert.equal(h.get("menu-dialog").open, false, "a native menu dialog must not cover the result");
  assert.equal(h.get("game").inert, true, "finished background controls must not receive focus");
  assert.equal(h.get("battlefield").captures.size, 0);
  assert.equal(h.get("action-buttons").children.every((button) => button.disabled), true);
  const stopped = canonicalState(h.app.state());
  await h.app.sendCommand({ kind: "train", buildingId: hall.id, unitKind: "worker" });
  h.app.frame(1000);
  assert.equal(canonicalState(h.app.state()), stopped, "terminal controller must not step or submit an order");
  await h.click("rematch");
  assert.equal(canonicalState(h.app.state()), initial);
  assert.equal(h.get("result-overlay").hidden, true);
  assert.equal(h.get("game").inert, false);
  assert.equal(h.get("food-count").textContent, 120);
  assert.equal(h.get("timber-count").textContent, 160);
  assert.equal(h.get("population-count").textContent, "4/24");
  assert.equal(h.get("clock").textContent, "08:00");
  const interaction = h.app.interaction();
  assert.equal(interaction.keys.length, 0);
  assert.equal(interaction.drag, null);
  assert.equal(interaction.hoveredId, null);
  assert.equal(interaction.pointerInside, false);
  assert.equal(interaction.activeCommand, null);
  assert.equal(interaction.markers, 0);
  assert.equal(h.timers.has(oldToast), false, "an old toast callback must not affect the next match");
});

test("resumed authoritative name survives the online result and fresh-room rematch", async () => {
  const seats = [
    { id: "p1", name: "BrowserQA", team: 1, bot: false },
    { id: "p2", name: "Friend", team: 2, bot: false }
  ];
  const first = createMatch({ seed: 256, seats });
  const waiting = { ok: true, code: "ABCD2345", playerId: "p1", epoch: 1, phase: "waiting", snapshot: snapshotFor(first, "p1") };
  const h = controller(async (path, body) => {
    if (path.startsWith("/api/state?")) return waiting;
    if (path === "/api/leave") return { ok: true };
    if (path === "/api/create") {
      const second = createMatch({ seed: 256, seats: [{ ...seats[0], name: body.name }, seats[1]] });
      return { ...waiting, code: "BCDE3456", snapshot: snapshotFor(second, "p1") };
    }
    throw new Error("Unexpected endpoint " + path);
  });
  assert.equal(h.get("player-name").value, "Commander");
  await h.app.resumeRoom("ABCD2345");
  assert.equal(h.get("waiting-name").textContent, "BrowserQA");
  assert.equal(h.get("player-name").value, "BrowserQA", "the next room must retain the recovered display name");
  h.app.applyRoom({ ...waiting, phase: "playing" });
  first.players[0].score = RULES.scoreToWin;
  step(first);
  h.app.applyRoom({ ...waiting, phase: "ended", snapshot: snapshotFor(first, "p1") });
  const before = h.requests.length;
  const hall = h.app.snapshot().entities.find((e) => e.kind === "hall");
  await h.app.sendCommand({ kind: "train", buildingId: hall.id, unitKind: "worker" });
  assert.equal(h.requests.length, before, "finished online match must not submit more commands");
  await h.click("rematch");
  assert.deepEqual(h.requests.slice(-2), [
    { path: "/api/leave", body: { code: "ABCD2345" } },
    { path: "/api/create", body: { name: "BrowserQA" } }
  ]);
  assert.equal(h.app.room(), "BCDE3456");
  assert.equal(h.storage.get("rts256-room"), "BCDE3456");
  assert.equal(h.get("waiting").hidden, false);
  assert.equal(h.get("waiting-name").textContent, "BrowserQA");
  assert.equal(h.get("result-overlay").hidden, true);
});

test("aborted online result disables background actions and returning to lobby clears the room", async () => {
  const state = createMatch({ seats: [
    { id: "p1", name: "BrowserQA", team: 1, bot: false },
    { id: "p2", name: "Friend", team: 2, bot: false }
  ] });
  const h = controller(async (path) => path.startsWith("/api/state?") ?
    { ok: true, code: "ABCD2345", playerId: "p1", epoch: 1, phase: "playing", snapshot: snapshotFor(state, "p1") } :
    { ok: true });
  await h.app.resumeRoom("ABCD2345");
  h.app.selectHall();
  h.get("menu-dialog").showModal();
  h.app.showTerminalResult("request_gap");
  assert.equal(h.get("menu-dialog").open, false);
  assert.equal(h.get("game").inert, true);
  assert.equal(h.get("action-buttons").children.every((button) => button.disabled), true);
  const before = h.requests.length;
  await h.app.sendCommand({ kind: "stop", unitIds: ["e2"] });
  assert.equal(h.requests.length, before);
  await h.click("result-lobby");
  assert.equal(h.app.mode(), null);
  assert.equal(h.app.snapshot(), null);
  assert.equal(h.storage.has("rts256-room"), false);
  assert.equal(h.get("lobby").hidden, false);
  assert.equal(h.get("lobby").inert, false);
});
