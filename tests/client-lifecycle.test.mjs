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

function controller(fetchReply = async () => { throw new Error("Unexpected network request"); }, options = {}) {
  const elements = new Map();
  const storage = new Map();
  const preferences = new Map(Object.entries(options.preferences || {}));
  const htmlWrites = [];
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
  function element(id = "", tagName = "div") {
    const classes = new Set();
    const listeners = new Map();
    const captures = new Set();
    let html = "";
    return {
      id, tagName, hidden: false, inert: false, open: false, value: "", textContent: "", disabled: false,
      get innerHTML() { return html; },
      set innerHTML(value) { html = value; htmlWrites.push(String(value)); this.children = []; },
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
    createElement: (tagName) => element("", tagName),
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
    localStorage: {
      getItem: (key) => { if (options.storageReadThrows) throw new Error("Storage unavailable"); return preferences.get(key) ?? null; },
      setItem: (key, value) => { if (options.storageWriteThrows) throw new Error("Storage unavailable"); preferences.set(key, value); }
    },
    requestAnimationFrame: (callback) => animationFrames.push(callback),
    setTimeout: (callback, delay) => { const id = ++timerId; timers.set(id, { callback, delay }); return id; },
    clearTimeout: (id) => timers.delete(id),
    AbortController,
    fetch: async (path, options) => {
      const body = options.body ? JSON.parse(options.body) : undefined;
      requests.push({ path, body });
      const reply = await fetchReply(path, body);
      const status = reply.status || 200;
      return { ok: status < 400, status, json: async () => reply };
    }
  };
  vm.createContext(sandbox);
  vm.runInContext(appSource + "\nglobalThis.testController = {" +
    "startPractice, playAgain, leaveMatch, resumeRoom, enterOnline, pollState, applyRoom, applySnapshot, sendCommand, frame, showTerminalResult, " +
    "state: () => localMatch, snapshot: () => view, mode: () => mode, room: () => roomCode, " +
    "preference: () => allowAgentsPreference, policy: () => roomPolicy, " +
    "selectHall: () => chooseEntities(ownEntities('hall')), " +
    "seedOldInteraction: () => { keys.add('arrowright'); drag = {pointerId:7}; canvas.setPointerCapture(7); hoveredId='e2'; pointer.inside=true; activeCommand='build'; buildKind='tower'; commandMarkers.push({x:1,y:1,at:0}); toast('Old match notice'); }, " +
    "interaction: () => ({keys:[...keys],drag,hoveredId,pointerInside:pointer.inside,activeCommand,buildKind,markers:commandMarkers.length,toastTimer})" +
    "};", sandbox, { filename: "app.mjs" });
  return {
    app: sandbox.testController, get, storage, preferences, requests, timers, htmlWrites,
    click: async (id) => { for (const listener of get(id).listeners.get("click") || []) await listener({}); },
    dispatch: async (id, type) => { for (const listener of get(id).listeners.get(type) || []) await listener({ preventDefault() {} }); },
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
  const waiting = { ok: true, code: "ABCD2345", playerId: "p1", epoch: 1, phase: "waiting", participantKind: "human", allowAgents: false, visibility: "private", snapshot: snapshotFor(first, "p1") };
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
    { path: "/api/create", body: { name: "BrowserQA", participantKind: "human", allowAgents: false, visibility: "private" } }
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

function onlineFixture({ code = "ABCD2345", allowAgents = true, visibility = "public", phase = "waiting", occupiedSeats = phase === "waiting" ? 1 : 2, name = "Commander", participantKind = "human", opponentKind = "human", opponentName = "Opponent" } = {}) {
  const state = createMatch({ seed: 256, seats: [
    { id: "p1", name, team: 1, bot: false, participantKind },
    { id: "p2", name: opponentName, team: 2, bot: false, participantKind: opponentKind }
  ] });
  const response = { ok: true, code, playerId: "p1", epoch: 1, phase, allowAgents, visibility, participantKind, occupiedSeats, snapshot: snapshotFor(state, "p1") };
  return { state, response };
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

test("Allow agents starts ON and the actual Find a match button explicitly requests a public match with agents", async () => {
  const fixture = onlineFixture();
  const h = controller(async () => fixture.response);
  assert.equal(h.get("allow-agents").checked, true);
  assert.equal(h.get("agent-preference-state").textContent, "ON");
  assert.equal(h.get("agent-preference-description").textContent, "Humans and agents");
  await h.click("find-match");
  assert.deepEqual(h.requests, [{ path: "/api/search", body: { name: "Commander", participantKind: "human", allowAgents: true } }]);
  assert.equal(h.get("waiting").hidden, false);
  assert.equal(h.get("waiting-title").textContent, "Finding your opponent.");
  assert.equal(h.get("waiting-policy").textContent, "Humans and agents");
  assert.equal(h.get("waiting-visibility").textContent, "Public match");
  assert.equal(h.get("waiting-opponent-name").textContent, "Waiting for an opponent");
  assert.equal(h.get("waiting-opponent-kind").hidden, true, "the simulation placeholder is not an admitted human opponent");
  assert.equal(h.get("waiting-opponent-kind").textContent, "");
  assert.equal(h.get("allow-agents").disabled, true, "the live room policy cannot be edited");
});

test("a persisted OFF choice is sent unchanged by search, private create and invitation join", async () => {
  for (const action of ["search", "create", "join"]) {
    const fixture = onlineFixture({ allowAgents: false, visibility: action === "search" ? "public" : "private" });
    const h = controller(async () => fixture.response, { preferences: { "rts256-allow-agents": "false" } });
    assert.equal(h.get("allow-agents").checked, false);
    assert.equal(h.get("agent-preference-state").textContent, "OFF");
    assert.equal(h.get("agent-preference-description").textContent, "Humans only");
    if (action === "join") {
      h.get("join-code").value = "abcd2345";
      await h.dispatch("join-form", "submit");
    } else await h.click(action === "search" ? "find-match" : "create-match");
    const expected = { name: "Commander", participantKind: "human", allowAgents: false };
    if (action === "create") expected.visibility = "private";
    if (action === "join") expected.code = "ABCD2345";
    assert.deepEqual(h.requests, [{ path: "/api/" + action, body: expected }]);
    assert.equal(h.get("waiting-policy").textContent, "Humans only");
    assert.equal(h.preferences.get("rts256-allow-agents"), "false");
  }
});

test("the switch saves a boolean preference and keeps OFF for this session when storage is unavailable", async () => {
  const h = controller();
  h.get("allow-agents").checked = false;
  await h.dispatch("allow-agents", "change");
  assert.equal(h.preferences.get("rts256-allow-agents"), "false");
  const reloaded = controller(undefined, { preferences: Object.fromEntries(h.preferences) });
  assert.equal(reloaded.get("allow-agents").checked, false);
  reloaded.get("allow-agents").checked = true;
  await reloaded.dispatch("allow-agents", "change");
  assert.equal(reloaded.preferences.get("rts256-allow-agents"), "true");
  for (const options of [{ storageReadThrows: true, storageWriteThrows: true }, { preferences: { "rts256-allow-agents": "invalid" }, storageWriteThrows: true }]) {
    const noStorage = controller(async () => onlineFixture({ allowAgents: false }).response, options);
    assert.equal(noStorage.get("allow-agents").checked, true, "missing or invalid storage uses the visible ON default");
    noStorage.get("allow-agents").checked = false;
    await noStorage.dispatch("allow-agents", "change");
    await noStorage.click("find-match");
    assert.equal(noStorage.requests[0].body.allowAgents, false, "failed persistence must not discard the current choice");
  }
});

test("search and invite errors never widen OFF, automatically retry search or create a fallback room", async () => {
  for (const [action, error, status] of [["search", "search_retry", 409], ["search", "capacity", 429], ["join", "agent_policy_mismatch", 409]]) {
    const h = controller(async () => ({ ok: false, error, status }), { preferences: { "rts256-allow-agents": "false" } });
    await h.app.enterOnline(action, "ABCD2345");
    assert.equal(h.requests.length, 1);
    assert.equal(h.requests[0].body.allowAgents, false);
    assert.equal(h.app.mode(), null);
    assert.equal(h.app.preference(), false);
    assert.equal(h.get("lobby-error").hidden, false);
    assert.equal(h.get("allow-agents").disabled, false);
    assert.equal(h.timers.size, 0, "an admission error must not schedule a broader retry");
    await h.app.enterOnline(action, "ABCD2345");
    assert.equal(h.requests.length, 2, "only a new user action retries admission");
    assert.equal(h.requests[1].body.allowAgents, false);
  }
});

test("canceling search clears its seat and ignores a late room poll without rejoining or changing OFF", async () => {
  const fixture = onlineFixture({ allowAgents: false });
  const poll = deferred();
  const h = controller(async (path) => {
    if (path === "/api/search") return fixture.response;
    if (path.startsWith("/api/state?")) return poll.promise;
    if (path === "/api/leave") return { ok: true };
    throw new Error("Unexpected endpoint " + path);
  }, { preferences: { "rts256-allow-agents": "false" } });
  await h.click("find-match");
  const pendingPoll = h.app.pollState();
  await h.click("cancel-room");
  poll.resolve({ ...fixture.response, phase: "playing" });
  await pendingPoll;
  assert.equal(h.app.room(), null);
  assert.equal(h.app.snapshot(), null);
  assert.equal(h.app.mode(), null);
  assert.equal(h.get("waiting").hidden, true);
  assert.equal(h.get("lobby").hidden, false);
  assert.equal(h.get("allow-agents").disabled, false);
  assert.equal(h.app.preference(), false);
  assert.equal(h.storage.has("rts256-room"), false);
  assert.equal(h.timers.size, 0);
  assert.deepEqual(h.requests.map(({ path }) => path), ["/api/search", "/api/state?code=ABCD2345", "/api/leave"]);
});

test("a canceled admission cannot replace a later practice session and its late seat is released", async () => {
  const search = deferred();
  const h = controller(async (path) => path === "/api/search" ? search.promise : { ok: true }, { preferences: { "rts256-allow-agents": "false" } });
  const pendingSearch = h.click("find-match");
  await h.app.leaveMatch();
  await h.click("start-practice");
  const initial = canonicalState(h.app.state());
  search.resolve(onlineFixture({ allowAgents: false }).response);
  await pendingSearch;
  assert.equal(h.app.mode(), "practice");
  assert.equal(h.app.room(), null);
  assert.equal(canonicalState(h.app.state()), initial);
  assert.equal(h.storage.has("rts256-room"), false);
  assert.deepEqual(h.requests.map(({ path }) => path), ["/api/search", "/api/leave"]);
  assert.deepEqual(h.requests[1].body, { code: "ABCD2345" });
});

test("joining a narrower public room shows its actual policy and rematches through search without widening it", async () => {
  const fixture = onlineFixture({ allowAgents: false, phase: "playing", name: "Recovered name" });
  let searches = 0;
  const h = controller(async (path) => {
    if (path === "/api/leave") return { ok: true };
    if (path === "/api/search") return { ...fixture.response, code: ++searches === 1 ? "ABCD2345" : "BCDE3456", phase: searches === 1 ? "playing" : "waiting", occupiedSeats: searches === 1 ? 2 : 1 };
    throw new Error("Unexpected endpoint " + path);
  });
  await h.click("find-match");
  assert.equal(h.requests[0].body.allowAgents, true);
  assert.equal(h.get("game-policy").textContent, "Humans only");
  assert.equal(h.get("allow-agents").checked, true, "a room policy must not rewrite the next-search preference");
  h.get("allow-agents").checked = false;
  await h.dispatch("allow-agents", "change");
  assert.equal(h.get("allow-agents").checked, true, "the disabled control cannot mutate an active match");
  fixture.state.players[0].score = RULES.scoreToWin;
  step(fixture.state);
  h.app.applyRoom({ ...fixture.response, phase: "ended", snapshot: snapshotFor(fixture.state, "p1") });
  assert.equal(h.get("result-policy").textContent, "Humans only");
  assert.equal(h.get("rematch").textContent, "Find another match →");
  await h.click("rematch");
  assert.deepEqual(h.requests.slice(-2), [
    { path: "/api/leave", body: { code: "ABCD2345" } },
    { path: "/api/search", body: { name: "Recovered name", participantKind: "human", allowAgents: false } }
  ]);
  assert.equal(h.app.room(), "BCDE3456");
  assert.equal(h.get("result-overlay").hidden, true);
  assert.equal(h.get("waiting-policy").textContent, "Humans only");
});

test("resume preserves the server's agent identity and room policy while the next search honors saved OFF", async () => {
  const fixture = onlineFixture({ name: "Saved agent seat", participantKind: "agent", allowAgents: true });
  const h = controller(async (path) => {
    if (path.startsWith("/api/state?")) return fixture.response;
    if (path === "/api/leave") return { ok: true };
    if (path === "/api/search") return onlineFixture({ code: "BCDE3456", allowAgents: false, name: "Saved agent seat" }).response;
    throw new Error("Unexpected endpoint " + path);
  }, { preferences: { "rts256-allow-agents": "false" } });
  await h.app.resumeRoom("ABCD2345");
  assert.equal(h.get("waiting-name").textContent, "Saved agent seat");
  assert.equal(h.get("waiting-kind").textContent, "AGENT");
  assert.equal(h.get("waiting-policy").textContent, "Humans and agents");
  assert.equal(h.get("allow-agents").checked, false);
  assert.equal(h.preferences.get("rts256-allow-agents"), "false");
  h.app.applyRoom({ ...fixture.response, phase: "playing", occupiedSeats: 2 });
  assert.equal(h.get("team-one-kind").textContent, "AGENT");
  h.app.showTerminalResult("request_gap");
  assert.equal(h.get("result-policy").textContent, "Humans and agents");
  assert.equal(h.get("result-scores").children[0].children[1].textContent, "AGENT");
  await h.click("rematch");
  assert.deepEqual(h.requests.at(-1), { path: "/api/search", body: { name: "Saved agent seat", participantKind: "human", allowAgents: false } });
  assert.equal(h.get("waiting-kind").textContent, "YOU", "a new browser seat is explicitly human; the resumed seat was not relabeled");
});

test("remote agent badges follow participantKind and names are always rendered as text in waiting, scores and results", async () => {
  const hostileName = "<img src=x onerror=1>";
  const fixture = onlineFixture({ name: "Agent-looking human", opponentKind: "agent", opponentName: hostileName });
  const h = controller(async () => fixture.response);
  await h.app.resumeRoom("ABCD2345");
  assert.equal(h.get("waiting-kind").textContent, "YOU", "a human name cannot turn its identity into an agent");
  assert.equal(h.get("waiting-opponent-name").textContent, "Waiting for an opponent");
  assert.equal(h.get("waiting-opponent-kind").hidden, true);
  h.app.applyRoom({ ...fixture.response, phase: "playing", occupiedSeats: 2 });
  assert.equal(h.get("team-two-name").textContent, hostileName);
  assert.equal(h.get("team-two-kind").textContent, "AGENT");
  assert.equal(h.app.snapshot().players[1].bot, false, "a remote agent must not require the built-in bot flag");
  fixture.state.players[1].score = RULES.scoreToWin;
  step(fixture.state);
  h.app.applyRoom({ ...fixture.response, phase: "ended", occupiedSeats: 2, snapshot: snapshotFor(fixture.state, "p1") });
  const result = h.get("result-scores").children[1];
  assert.equal(result.children[0].tagName, "small");
  assert.equal(result.children[0].textContent, hostileName);
  assert.equal(result.children[1].textContent, "AGENT");
  assert.equal(h.htmlWrites.some((value) => value.includes("onerror")), false, "untrusted names must never reach an HTML sink");
});

test("OFF never removes the explicit local BOT practice option or makes practice use matchmaking", async () => {
  const h = controller(undefined, { preferences: { "rts256-allow-agents": "false" } });
  await h.click("start-practice");
  assert.equal(h.get("team-two-kind").textContent, "BOT");
  assert.equal(h.get("game-policy").textContent, "One local bot");
  assert.equal(h.app.preference(), false);
  assert.equal(h.requests.length, 0);
  h.app.state().players[0].score = RULES.scoreToWin;
  step(h.app.state());
  h.app.applySnapshot(snapshotFor(h.app.state(), "p1"));
  assert.equal(h.get("result-scores").children[1].children[1].textContent, "BOT");
  assert.equal(h.get("result-policy").textContent, "One local bot");
  await h.click("rematch");
  assert.equal(h.get("team-two-kind").textContent, "BOT");
  assert.equal(h.app.preference(), false);
  assert.equal(h.requests.length, 0);
});

test("expired unstarted results and direct resumes show only occupied seats, with conservative legacy fallback", async () => {
  for (const scenario of ["waiting-to-expired", "resume-expired", "legacy-resume-expired"]) {
    const fixture = onlineFixture({ name: "Only admitted player", opponentName: "Waiting for opponent" });
    const ended = { ...fixture.response, phase: "ended", terminalReason: "waiting_timeout" };
    if (scenario === "legacy-resume-expired") delete ended.occupiedSeats;
    const h = controller(async () => scenario === "waiting-to-expired" ? fixture.response : ended);
    await h.app.resumeRoom("ABCD2345");
    if (scenario === "waiting-to-expired") h.app.applyRoom(ended);
    assert.equal(h.get("result-overlay").hidden, false, scenario);
    assert.equal(h.get("result-description").textContent, "This room expired before an opponent joined.");
    assert.equal(h.get("result-scores").children.length, 1, "an unoccupied placeholder must never become a terminal participant");
    assert.equal(h.get("result-scores").children[0].children[0].textContent, "Only admitted player");
    assert.equal(h.get("result-scores").children[0].children[1].textContent, "YOU");
    assert.equal(h.get("result-scores").classList.contains("single-participant"), true);
  }
  const admitted = onlineFixture({ phase: "ended", occupiedSeats: 2 });
  const h = controller(async () => ({ ...admitted.response, terminalReason: "player_left" }));
  await h.app.resumeRoom("ABCD2345");
  assert.equal(h.app.snapshot().tick, 0);
  assert.equal(h.get("result-scores").children.length, 2, "two actual seats remain visible even if the room ended before its first tick");
});
