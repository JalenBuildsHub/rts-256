import { createMatch, step, enqueueCommand, snapshotFor, RULES, COMMAND_COSTS } from "/shared/sim.mjs";
import { NetworkCoordinator } from "./network-coordinator.mjs";

const $ = (id) => document.getElementById(id);
const W = RULES.width || 1280;
const H = RULES.height || 800;
const HZ = RULES.tickRate || 20;
const COSTS = COMMAND_COSTS || RULES.costs;
const MOBILE = new Set(["worker", "spear", "archer", "scout"]);
const LABELS = { worker: "Worker", spear: "Spear squad", archer: "Ranged squad", scout: "Scout", hall: "Settlement hall", barracks: "Barracks", tower: "Watchtower" };
const SYMBOLS = { worker: "♟", spear: "⚑", archer: "◈", scout: "⌁", hall: "⌂", barracks: "▥", tower: "♜" };
const TEAM = {
  1: { main: "#297b6c", light: "#b6dac4", dark: "#215247", roof: "#3e7c69" },
  2: { main: "#b96248", light: "#e7bc94", dark: "#7e4535", roof: "#aa644a" }
};
const canvas = $("battlefield");
const ctx = canvas.getContext("2d");
const mini = $("minimap");
const miniCtx = mini.getContext("2d");
const preview = $("preview-canvas");
const previewCtx = preview.getContext("2d");
const camera = { x: 390, y: 400, zoom: 1.25 };
const viewport = { width: 1, height: 1, dpr: 1 };
const selection = new Set();
const keys = new Set();
const settings = { reducedMotion: window.matchMedia("(prefers-reduced-motion: reduce)").matches, tutorial: true, largeText: false };
let localMatch = null;
let view = null;
let mode = null;
let roomCode = null;
let roomPolicy = null;
let roomParticipantKind = null;
let roomPlayers = [];
let roomOccupiedSeats = null;
let allowAgentsPreference = readAgentPreference();
let playerId = "p1";
let epoch = 1;
let seq = 0;
let pollTimer = null;
let polling = false;
let requestGeneration = 0;
let pollFailures = 0;
let activeCommand = null;
let buildKind = null;
let drag = null;
let pointer = { x: 0, y: 0, worldX: 0, worldY: 0, inside: false };
let hoveredId = null;
let selectionSignature = "";
let actionDescriptors = [];
let commandMarkers = [];
let previousPositions = new Map();
let renderedPositions = new Map();
let viewAt = performance.now();
let lastFrame = performance.now();
let localAccumulator = 0;
let hudAt = 0;
let toastTimer = null;
let finishedShown = false;
let seenCommandResults = new Set();
let networkBusy = false;
let tutorial = freshTutorial();
let fogDirty = true;
const networkCoordinator = new NetworkCoordinator({
  onUncertain: () => {
    if (mode === "online") {
      setConnection("ORDER WAITING FOR CONNECTION", true);
      toast("An order is waiting for connection. Reconnecting before sending later orders.", true);
    }
  }
});

const fog = document.createElement("canvas");
fog.width = W;
fog.height = H;
const fogCtx = fog.getContext("2d");
const terrain = createTerrain();

function freshTutorial() {
  return { selectedWorker: false, gathered: false, built: false, trained: false, captured: false, scored: false, gatherOrdered: false, lastFood: null, lastTimber: null };
}
function storeRoom(code) {
  try { if (code) sessionStorage.setItem("rts256-room", code); else sessionStorage.removeItem("rts256-room"); } catch {}
}
function storedRoom() {
  try { return sessionStorage.getItem("rts256-room"); } catch { return null; }
}
function readAgentPreference() {
  try { return localStorage.getItem("rts256-allow-agents") !== "false"; } catch { return true; }
}
function policyText(allowAgents) {
  return allowAgents === true ? "Humans and agents" : allowAgents === false ? "Humans only" : "Room policy unavailable";
}
function syncAgentPreference() {
  $("allow-agents").checked = allowAgentsPreference;
  $("allow-agents").disabled = networkBusy || mode !== null;
  $("agent-preference-state").textContent = allowAgentsPreference ? "ON" : "OFF";
  $("agent-preference-description").textContent = policyText(allowAgentsPreference);
  $("search-description").textContent = "8-minute skirmish · " + policyText(allowAgentsPreference).toLowerCase();
}
function syncRoomPolicy() {
  const policy = mode === "practice" ? "One local bot" : policyText(roomPolicy?.allowAgents);
  const visibility = mode === "practice" ? "Local practice" : roomPolicy?.visibility === "public" ? "Public match" : roomPolicy?.visibility === "private" ? "Private invite" : "Online match";
  for (const id of ["waiting-policy", "game-policy", "result-policy"]) $(id).textContent = policy;
  for (const id of ["waiting-visibility", "result-visibility"]) $(id).textContent = visibility;
  $("menu-policy").textContent = policy + " · " + visibility;
  syncAgentPreference();
}
function participantLabel(player) {
  if (mode === "practice" && player?.bot) return "BOT";
  if (player?.participantKind === "agent") return "AGENT";
  if (player?.id === playerId) return "YOU";
  return player?.participantKind === "human" ? "HUMAN" : "PLAYER";
}
function labelParticipant(node, player) {
  const label = participantLabel(player);
  node.textContent = label;
  node.className = "participant-badge participant-" + label.toLowerCase();
}
function occupiedRoomPlayers(players) {
  if (mode !== "online") return players;
  // Snapshot players follow seat order. The unoccupied p2 simulation entry is
  // not an admitted participant, including after an unstarted room expires.
  if (roomOccupiedSeats !== null) return players.slice(0, roomOccupiedSeats);
  return players.filter((player) => player.id === playerId);
}
function playerName() {
  return ($("player-name").value.trim() || "Commander").slice(0, 24);
}
function teamColor(team) { return TEAM[team] || { main: "#9a9b76", light: "#dedcba", dark: "#737650", roof: "#8c9070" }; }
function clamp(n, min, max) { return Math.max(min, Math.min(max, n)); }
function distance(a, b) { return Math.hypot(a.x - b.x, a.y - b.y); }
function selectedEntities() {
  if (!view) return [];
  return view.entities.filter((e) => selection.has(e.id) && e.ownerId === playerId);
}
function selectedUnits() { return selectedEntities().filter((e) => MOBILE.has(e.kind)); }
function ownEntities(kind) { return view ? view.entities.filter((e) => e.ownerId === playerId && (!kind || e.kind === kind)) : []; }
function ownTeam() { return view?.self?.team || 1; }
function costText(cost) {
  if (!cost) return "";
  const parts = [];
  if (cost.food) parts.push(cost.food + " food");
  if (cost.timber) parts.push(cost.timber + " timber");
  return parts.join(" · ");
}
function canAfford(cost) { return view && view.self.food >= (cost?.food || 0) && view.self.timber >= (cost?.timber || 0); }
function errorText(code, message) {
  if (message) return message;
  const known = {
    insufficient_resources: "You need more food or timber for that order.",
    not_enough_resources: "You need more food or timber for that order.",
    insufficient_food: "Gather more food before giving that order.",
    insufficient_timber: "Gather more timber before giving that order.",
    population_cap: "Your army is at the 24-unit limit.",
    mobile_cap: "Your army is at the 24-unit limit.",
    building_cap: "Your settlement is at its building limit.",
    invalid_placement: "That building cannot be placed there. Try an open spot.",
    blocked_placement: "Leave room between buildings and resource deposits.",
    too_far: "Choose a location closer to your settlement.",
    not_owner: "You can only command your own units.",
    target_not_visible: "That target is no longer visible.",
    match_finished: "This skirmish has ended.",
    room_full: "That match already has two players. Create a new one.",
    room_not_found: "That invite code is not available. Check the code or create a match.",
    unknown_room: "That invite code is not available. Check the code or create a match.",
    session_missing: "This browser has no seat in that room. Join again with the code.",
    room_waiting: "Your opponent has not joined yet.",
    waiting_timeout: "This room expired before an opponent joined.",
    rate_limited: "Orders are arriving too quickly. Try again in a moment.",
    capacity: "The server is full right now. Practice locally or try again soon.",
    request_gap: "The room ended after a connection gap. Create a new match to play again.",
    server_restart: "The prototype server restarted. Create a new match to play again.",
    agent_policy_mismatch: "This invite allows agents. Choose a humans-only invite or change Allow agents in the lobby.",
    agent_not_allowed: "This match is for humans only.",
    participant_kind_mismatch: "This seat already belongs to a different participant type. Start a new match.",
    search_retry: "That seat was just taken. Find a match again when you’re ready."
  };
  return known[code] || (code ? String(code).replaceAll("_", " ").replace(/^./, (c) => c.toUpperCase()) + "." : "That order could not be completed.");
}
function toast(message, isError = false) {
  const node = $("battle-toast");
  node.textContent = message;
  node.classList.toggle("error", isError);
  node.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { node.hidden = true; }, 4200);
}
function lobbyError(message) {
  $("lobby-error").textContent = message;
  $("lobby-error").hidden = !message;
}
function setConnection(label, warning = false) {
  $("connection-label").textContent = label;
  $("connection-pill").classList.toggle("warning", warning);
}
function setNetworkBusy(busy) {
  networkBusy = busy;
  for (const id of ["find-match", "create-match", "join-match", "start-practice", "resume-room"]) $(id).disabled = busy;
  syncAgentPreference();
}

async function api(path, body) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 6000);
  try {
    const response = await fetch(path, {
      method: body === undefined ? "GET" : "POST",
      credentials: "same-origin",
      cache: "no-store",
      headers: body === undefined ? {} : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal
    });
    let data;
    try { data = await response.json(); } catch { throw new Error("The game server did not return a valid response."); }
    if (!response.ok || !data.ok) {
      const failure = new Error(errorText(data.error, data.message));
      failure.code = data.error;
      failure.status = response.status;
      throw failure;
    }
    return data;
  } catch (error) {
    if (error.name === "AbortError") throw new Error("The game server took too long to respond.");
    if (error instanceof TypeError) throw new Error("Could not reach the game server. Local practice is still available.");
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function clearMatchInteraction() {
  keys.clear();
  if (drag) {
    try { canvas.releasePointerCapture(drag.pointerId); } catch {}
  }
  drag = null;
  hoveredId = null;
  pointer.inside = false;
  commandMarkers = [];
  cancelCommand();
  clearTimeout(toastTimer);
  toastTimer = null;
  $("battle-toast").hidden = true;
  for (const id of ["menu-dialog", "help-dialog"]) {
    if ($(id).open) $(id).close();
  }
}
function setBackgroundInert(inert) {
  for (const id of ["game", "waiting", "lobby"]) $(id).inert = inert;
}
function resetSession() {
  clearTimeout(pollTimer);
  clearMatchInteraction();
  setBackgroundInert(false);
  lastFrame = performance.now();
  $("boot-error").hidden = true;
  requestGeneration = networkCoordinator.reset();
  polling = false;
  pollFailures = 0;
  localMatch = null;
  view = null;
  roomPolicy = null;
  roomParticipantKind = null;
  roomPlayers = [];
  roomOccupiedSeats = null;
  localAccumulator = 0;
  selection.clear();
  previousPositions.clear();
  renderedPositions.clear();
  commandMarkers = [];
  activeCommand = null;
  buildKind = null;
  seenCommandResults = new Set();
  finishedShown = false;
  selectionSignature = "";
  seq = 0;
  tutorial = freshTutorial();
  fogDirty = true;
  $("result-overlay").hidden = true;
  $("battle-toast").hidden = true;
  $("command-hint").hidden = true;
  $("battlefield-wrap").classList.remove("order-mode");
}
function showGame() {
  const wasHidden = $("game").hidden;
  $("lobby").hidden = true;
  $("waiting").hidden = true;
  $("game").hidden = false;
  $("tutorial-card").hidden = !settings.tutorial;
  if (wasHidden) requestAnimationFrame(resize);
}
function startPractice() {
  resetSession();
  roomCode = null;
  storeRoom(null);
  mode = "practice";
  setNetworkBusy(false);
  playerId = "p1";
  epoch = 1;
  localMatch = createMatch({
    seed: 256,
    seats: [
      { id: "p1", name: playerName(), team: 1, bot: false },
      { id: "p2", name: "Frontier bot", team: 2, bot: true }
    ],
    maxTicks: 8 * 60 * HZ
  });
  camera.x = 390;
  camera.y = 400;
  camera.zoom = 1.25;
  $("mode-label").textContent = "8-MIN PRACTICE · VS BOT";
  syncRoomPolicy();
  setConnection("LOCAL PRACTICE");
  showGame();
  applySnapshot(snapshotFor(localMatch, playerId));
  $("battlefield").focus({ preventScroll: true });
}
async function enterOnline(kind, code, allowAgents = allowAgentsPreference) {
  if (networkBusy) return;
  setNetworkBusy(true);
  lobbyError("");
  let generation = requestGeneration;
  try {
    const body = { name: playerName(), participantKind: "human", allowAgents: allowAgents === true };
    if (kind === "create") body.visibility = "private";
    if (kind === "join") body.code = code;
    const data = await api(kind === "search" ? "/api/search" : kind === "create" ? "/api/create" : "/api/join", body);
    if (generation !== requestGeneration) {
      if (data.code && data.code !== roomCode) await api("/api/leave", { code: data.code }).catch(() => {});
      return;
    }
    resetSession();
    generation = requestGeneration;
    mode = "online";
    roomCode = data.code;
    roomPolicy = { allowAgents: allowAgents === true, visibility: kind === "search" ? "public" : "private" };
    playerId = data.playerId;
    epoch = data.epoch || 1;
    storeRoom(roomCode);
    applyRoom(data);
    schedulePoll(200);
  } catch (error) {
    if (generation === requestGeneration) lobbyError(error.message);
  } finally {
    if (generation === requestGeneration) setNetworkBusy(false);
  }
}
async function resumeRoom(code) {
  if (networkBusy || !code) return;
  setNetworkBusy(true);
  lobbyError("");
  let generation = requestGeneration;
  try {
    const data = await api("/api/state?code=" + encodeURIComponent(code));
    if (generation !== requestGeneration) return;
    resetSession();
    generation = requestGeneration;
    mode = "online";
    roomCode = data.code;
    playerId = data.playerId;
    epoch = data.epoch || 1;
    storeRoom(roomCode);
    applyRoom(data);
    schedulePoll(200);
  } catch (error) {
    if (generation !== requestGeneration) return;
    lobbyError(error.message);
    if ([401, 404].includes(error.status)) {
      storeRoom(null);
      $("resume-room").hidden = true;
    }
  } finally {
    if (generation === requestGeneration) setNetworkBusy(false);
  }
}
function applyRoom(data) {
  if (data.playerId) playerId = data.playerId;
  if (data.epoch) epoch = data.epoch;
  if (typeof data.allowAgents === "boolean") {
    roomPolicy = { allowAgents: data.allowAgents, visibility: data.visibility === "public" ? "public" : "private" };
  }
  if (["human", "agent"].includes(data.participantKind)) roomParticipantKind = data.participantKind;
  if (Number.isInteger(data.occupiedSeats) && data.occupiedSeats >= 1 && data.occupiedSeats <= 2) roomOccupiedSeats = data.occupiedSeats;
  else if (data.phase === "playing" || data.snapshot?.phase === "finished" || data.snapshot?.tick > 0) roomOccupiedSeats = 2;
  else if (data.phase === "waiting") roomOccupiedSeats = 1;
  if (Array.isArray(data.snapshot?.players)) roomPlayers = occupiedRoomPlayers(data.snapshot.players);
  const selfPlayer = data.snapshot?.players?.find((player) => player.id === playerId);
  if (typeof selfPlayer?.name === "string" && selfPlayer.name) $("player-name").value = selfPlayer.name.slice(0, 24);
  syncRoomPolicy();
  if (data.phase === "waiting") {
    $("lobby").hidden = true;
    $("game").hidden = true;
    $("waiting").hidden = false;
    $("waiting-code").textContent = roomCode;
    $("waiting-name").textContent = selfPlayer?.name || "You";
    labelParticipant($("waiting-kind"), { ...selfPlayer, id: playerId, participantKind: roomParticipantKind || selfPlayer?.participantKind });
    // The waiting snapshot contains an unoccupied simulation placeholder.
    // A second admitted participant starts the match immediately.
    $("waiting-opponent-name").textContent = "Waiting for an opponent";
    $("waiting-opponent-kind").hidden = true;
    $("waiting-opponent-kind").textContent = "";
    const searching = roomPolicy?.visibility === "public";
    $("waiting-title").textContent = searching ? "Finding your opponent." : "One seat to fill.";
    $("waiting-description").textContent = searching ? "Your match starts when an opponent joins. You can also share this code." : "Share this invite code. The skirmish starts when your opponent joins.";
    $("waiting-status").textContent = searching ? "Searching · " + policyText(roomPolicy?.allowAgents) : "Connected. Waiting for your opponent.";
    $("cancel-room").textContent = searching ? "Cancel search · Return to lobby" : "← Return to lobby";
    $("copy-code").textContent = "Copy code";
    return;
  }
  if (data.snapshot) {
    const first = !view;
    if (first) {
      camera.x = data.snapshot.self?.team === 2 ? 890 : 390;
      camera.y = 400;
      camera.zoom = 1.25;
    }
    $("mode-label").textContent = "8-MIN ONLINE · " + (roomPolicy?.visibility === "public" ? "PUBLIC MATCH" : "PRIVATE INVITE");
    setConnection("ROOM " + roomCode);
    showGame();
    applySnapshot(data.snapshot);
  }
  if (["ended", "aborted"].includes(data.phase) && !finishedShown) {
    showTerminalResult(data.terminalReason || data.phase);
  }
}
function schedulePoll(delay = 200) {
  clearTimeout(pollTimer);
  if (mode !== "online" || !roomCode || finishedShown) return;
  pollTimer = setTimeout(pollState, delay);
}
async function pollState() {
  if (polling || mode !== "online" || !roomCode || finishedShown) return;
  polling = true;
  const code = roomCode;
  const generation = requestGeneration;
  try {
    const data = await api("/api/state?code=" + encodeURIComponent(code));
    if (generation !== requestGeneration || code !== roomCode) return;
    pollFailures = 0;
    applyRoom(data);
  } catch (error) {
    if (generation !== requestGeneration) return;
    pollFailures++;
    setConnection("RECONNECTING…", true);
    $("waiting-status").textContent = error.message + " Retrying…";
    if ([401, 404].includes(error.status)) {
      showTerminalResult(error.message);
      storeRoom(null);
    } else if (pollFailures === 2 && view) {
      toast("Connection interrupted. Trying to reconnect…", true);
    }
  } finally {
    if (generation === requestGeneration) {
      polling = false;
      schedulePoll(Math.min(2500, 200 * Math.pow(2, pollFailures)));
    }
  }
}
async function leaveMatch(showLobby = true) {
  const code = mode === "online" ? roomCode : null;
  resetSession();
  mode = null;
  roomCode = null;
  setNetworkBusy(false);
  storeRoom(null);
  if (showLobby) {
    $("game").hidden = true;
    $("waiting").hidden = true;
    $("lobby").hidden = false;
    $("resume-room").hidden = true;
    lobbyError("");
    requestAnimationFrame(drawPreview);
  }
  if (code) {
    try { await api("/api/leave", { code }); }
    catch (error) { if (showLobby) lobbyError("Left the battlefield. The server could not confirm the leave request: " + error.message); }
  }
}
async function playAgain() {
  if (mode === "practice") { startPractice(); return; }
  const nextKind = roomPolicy?.visibility === "public" ? "search" : "create";
  const nextPolicy = allowAgentsPreference && roomPolicy?.allowAgents !== false;
  const leaving = leaveMatch(false);
  const generation = requestGeneration;
  await leaving;
  if (generation !== requestGeneration || mode !== null) return;
  $("game").hidden = true;
  $("waiting").hidden = true;
  $("lobby").hidden = false;
  await enterOnline(nextKind, undefined, nextPolicy);
}

function applySnapshot(next, generation = requestGeneration) {
  if (!next || !next.self || !Array.isArray(next.entities)) return;
  if (!networkCoordinator.acceptSnapshot(next, generation)) return;
  previousPositions = new Map(renderedPositions);
  view = next;
  viewAt = performance.now();
  seq = Math.max(seq, Number(next.self.lastAppliedSeq) || 0, Number(next.self.lastQueuedSeq) || 0, networkCoordinator.sequence);
  const allowed = new Set(next.entities.filter((e) => e.ownerId === playerId).map((e) => e.id));
  for (const id of selection) if (!allowed.has(id)) selection.delete(id);
  for (const id of renderedPositions.keys()) if (!next.entities.some((e) => e.id === id)) renderedPositions.delete(id);
  fogDirty = true;
  for (const result of next.commandResults || []) {
    const key = result.seq + ":" + result.ok + ":" + result.error;
    if (seenCommandResults.has(key)) continue;
    seenCommandResults.add(key);
    if (!result.ok) toast(errorText(result.error), true);
  }
  updateTutorial();
  updateHUD();
  if (next.phase === "finished" && !finishedShown) showResult();
}
async function sendCommand(command) {
  if (!view || view.phase !== "playing" || finishedShown) return;
  if (command.kind === "gather") tutorial.gatherOrdered = true;
  if (mode === "practice") {
    const commandSeq = ++seq;
    const result = enqueueCommand(localMatch, {
      playerId,
      seq: commandSeq,
      executeTick: localMatch.tick + 1,
      command
    });
    if (!result.ok) toast(errorText(result.error), true);
    return;
  }
  if (mode === "online" && roomCode) {
    const code = roomCode;
    const generation = requestGeneration;
    const commandEpoch = epoch;
    try {
      const result = await networkCoordinator.enqueue((commandSeq) =>
        api("/api/command", { code, protocol: 1, epoch: commandEpoch, seq: commandSeq, command })
      );
      if (result.canceled || generation !== requestGeneration || code !== roomCode) return;
      if (result.data?.snapshot) applySnapshot(result.data.snapshot, result.generation);
    } catch (error) {
      if (generation === requestGeneration) toast(error.message, true);
    }
  }
}

function updateTutorial() {
  if (!view) return;
  const self = view.self;
  if (tutorial.gatherOrdered && tutorial.lastFood !== null && (self.food > tutorial.lastFood || self.timber > tutorial.lastTimber)) tutorial.gathered = true;
  tutorial.lastFood = self.food;
  tutorial.lastTimber = self.timber;
  tutorial.built ||= ownEntities("barracks").some((e) => e.complete);
  tutorial.trained ||= ownEntities().filter((e) => MOBILE.has(e.kind) && e.kind !== "worker").length >= 3;
  tutorial.captured ||= view.sites.some((s) => s.ownerTeam === ownTeam());
  tutorial.scored ||= (view.players.find((p) => p.id === playerId)?.score || 0) > 0;
  const done = [tutorial.selectedWorker, tutorial.gathered, tutorial.built, tutorial.trained, tutorial.captured, tutorial.scored];
  const index = done.findIndex((x) => !x);
  const instructions = [
    "Select a worker. Try the Workers button below.",
    "Choose Gather, then a food patch or timber grove.",
    "Build a barracks on an open patch near your hall.",
    "Select your barracks and train two spear squads.",
    "Move your army into a crossing ring to capture it.",
    "Hold the site. Your first point arrives after 5 seconds."
  ];
  $("tutorial-number").textContent = index < 0 ? "✓" : String(index + 1).padStart(2, "0");
  $("tutorial-text").textContent = index < 0 ? "Your frontier is growing. Hold sites, defend, and reach 60 points." : instructions[index];
  [...$("tutorial-progress").children].forEach((node, i) => { node.classList.toggle("done", done[i]); node.classList.toggle("current", i === index); });
}
function updateHUD() {
  if (!view) return;
  $("food-count").textContent = Math.floor(view.self.food);
  $("timber-count").textContent = Math.floor(view.self.timber);
  $("population-count").textContent = view.self.mobileCount + "/" + (view.self.mobileCap || 24);
  $("population-count").title = view.self.mobileCount + " active · " + (view.self.queuedMobileCount || 0) + " training · " + (view.self.mobileCap || 24) + " limit";
  const seconds = Math.max(0, Math.ceil(view.remainingTicks / HZ));
  $("clock").textContent = String(Math.floor(seconds / 60)).padStart(2, "0") + ":" + String(seconds % 60).padStart(2, "0");
  for (let team = 1; team <= 2; team++) {
    const p = view.players.find((v) => v.team === team);
    const prefix = team === 1 ? "team-one" : "team-two";
    $(prefix + "-name").textContent = p ? p.name : "Team " + team;
    labelParticipant($(prefix + "-kind"), p);
    $(prefix + "-score").textContent = p?.score || 0;
  }
  $("site-indicators").innerHTML = view.sites.map((s, i) => '<span class="site-indicator owned-' + s.ownerTeam + (s.contested ? " contested" : "") + '" title="Site ' + (i + 1) + ": " + (s.contested ? "contested" : s.ownerTeam ? "Team " + s.ownerTeam : "neutral") + '"></span>').join("");
  updateSelection();
  $("select-workers").disabled = !ownEntities("worker").length;
  $("select-army").disabled = !ownEntities().some((e) => MOBILE.has(e.kind) && e.kind !== "worker");
  $("select-hall").disabled = !ownEntities("hall").length;
}
function updateSelection() {
  const entities = selectedEntities();
  const signature = entities.map((e) => e.id + ":" + e.kind + ":" + !!e.complete).join(",") + "|" + activeCommand + "|" + buildKind;
  if (entities.length === 1) {
    const e = entities[0];
    $("selection-emblem").textContent = SYMBOLS[e.kind] || "⌖";
    $("selection-title").textContent = LABELS[e.kind] || e.kind;
    let detail = Math.ceil(e.hp) + " / " + e.maxHp + " health";
    if (!e.complete && !MOBILE.has(e.kind)) {
      const progress = e.buildTotal ? Math.round(100 * e.buildProgress / e.buildTotal) : 0;
      detail = "Under construction · " + progress + "%";
    } else if (e.queue?.length) {
      const q = e.queue[0];
      detail = "Training " + (LABELS[q.kind] || q.kind).toLowerCase() + " · " + Math.ceil(q.remainingTicks / HZ) + "s";
      if (e.queue.length > 1) detail += " · +" + (e.queue.length - 1) + " queued";
    } else if (e.order?.kind && e.order.kind !== "idle") {
      const orderLabels = { gather: "Gathering resources", move: "On the move", attack: "Engaging the enemy", build: "Constructing", return: "Returning resources", returning: "Returning resources" };
      detail = orderLabels[e.order.kind] || detail;
    }
    if (e.kind === "worker" && e.cargo?.amount > 0) detail = "Carrying " + e.cargo.amount + " / " + e.cargo.capacity + " " + e.cargo.kind;
    $("selection-detail").textContent = detail;
    $("selection-health").hidden = false;
    $("selection-health").firstElementChild.style.width = clamp(e.hp / e.maxHp * 100, 0, 100) + "%";
  } else if (entities.length > 1) {
    $("selection-emblem").textContent = "⚑";
    $("selection-title").textContent = entities.length + " units selected";
    const workers = entities.filter((e) => e.kind === "worker").length;
    $("selection-detail").textContent = (workers ? workers + " worker" + (workers === 1 ? "" : "s") : "") + (workers && workers < entities.length ? " · " : "") + (workers < entities.length ? (entities.length - workers) + " military" : "");
    $("selection-health").hidden = true;
  } else {
    $("selection-emblem").textContent = "⌖";
    $("selection-title").textContent = "Your settlement";
    $("selection-detail").textContent = "Choose a worker, army, or building.";
    $("selection-health").hidden = true;
  }
  if (signature !== selectionSignature) {
    selectionSignature = signature;
    rebuildActions(entities);
  }
  refreshActionAvailability();
}
function rebuildActions(entities) {
  actionDescriptors = [];
  const units = entities.filter((e) => MOBILE.has(e.kind));
  const workers = units.filter((e) => e.kind === "worker");
  if (units.length) {
    actionDescriptors.push({ action: "move", label: "Move", note: "M · ground" });
    if (workers.length) actionDescriptors.push({ action: "gather", label: "Gather", note: "G · resource" });
    actionDescriptors.push({ action: "attack", label: "Attack", note: "A · target" });
    actionDescriptors.push({ action: "stop", label: "Stop", note: "S" });
    if (workers.length) {
      actionDescriptors.push({ action: "build:barracks", label: "Barracks", note: costText(COSTS.build.barracks), cost: COSTS.build.barracks, building: true });
      actionDescriptors.push({ action: "build:tower", label: "Tower", note: costText(COSTS.build.tower), cost: COSTS.build.tower, building: true });
    }
  } else if (entities.length === 1 && entities[0].complete) {
    if (entities[0].kind === "hall") actionDescriptors.push({ action: "train:worker", label: "Train worker", note: costText(COSTS.train.worker), cost: COSTS.train.worker, unit: true });
    if (entities[0].kind === "barracks") {
      actionDescriptors.push({ action: "train:spear", label: "Spear squad", note: costText(COSTS.train.spear), cost: COSTS.train.spear, unit: true });
      actionDescriptors.push({ action: "train:archer", label: "Ranged squad", note: costText(COSTS.train.archer), cost: COSTS.train.archer, unit: true });
    }
  }
  $("action-buttons").replaceChildren();
  for (const descriptor of actionDescriptors) {
    const button = document.createElement("button");
    button.className = "action-button";
    button.dataset.action = descriptor.action;
    const label = document.createElement("strong");
    label.textContent = descriptor.label;
    const note = document.createElement("small");
    note.textContent = descriptor.note;
    button.append(label, note);
    button.classList.toggle("active", descriptor.action === activeCommand || descriptor.action === "build:" + buildKind);
    $("action-buttons").append(button);
  }
  $("action-note").textContent = !entities.length ? "Select your units above, or click them on the map." : entities.length === 1 && !entities[0].complete && !MOBILE.has(entities[0].kind) ? "A worker must finish this building before it can be used." : "Right click gives a context order. Buttons work with left click.";
}
function refreshActionAvailability() {
  if (!view) return;
  const buttons = [...$("action-buttons").children];
  actionDescriptors.forEach((descriptor, i) => {
    const button = buttons[i];
    if (!button) return;
    let reason = "";
    if (view.phase !== "playing" || finishedShown) reason = "This match has ended.";
    else if (descriptor.cost && !canAfford(descriptor.cost)) reason = "Requires " + costText(descriptor.cost);
    else if (descriptor.unit && view.self.mobileCount + (view.self.queuedMobileCount || 0) >= view.self.mobileCap) reason = "Population limit reached";
    else if (descriptor.building && view.self.buildingCount >= view.self.buildingCap) reason = "Building limit reached";
    button.disabled = !!reason;
    button.title = reason || descriptor.label + (descriptor.cost ? " · " + costText(descriptor.cost) : "");
    button.setAttribute("aria-label", descriptor.label + (descriptor.cost ? ", " + costText(descriptor.cost) : "") + (reason ? ". " + reason : ""));
  });
}
function chooseEntities(entities, additive = false) {
  if (!additive) selection.clear();
  for (const entity of entities) {
    if (entity.ownerId !== playerId) continue;
    selection.add(entity.id);
    if (entity.kind === "worker") tutorial.selectedWorker = true;
  }
  cancelCommand();
  updateTutorial();
  updateSelection();
}
function setCommand(kind, building = null) {
  const units = selectedUnits();
  if (!units.length) { toast("Select a worker or a military unit first."); return; }
  if (kind === "gather" && !units.some((e) => e.kind === "worker")) { toast("Select workers to gather resources."); return; }
  if (kind === "build" && !units.some((e) => e.kind === "worker")) { toast("Select a worker to construct a building."); return; }
  activeCommand = kind;
  buildKind = building;
  $("battlefield-wrap").classList.add("order-mode");
  const hints = { move: "Click the ground to move · Esc to cancel", gather: "Click a food patch or timber grove · Esc to cancel", attack: "Click a visible enemy · Esc to cancel", build: "Click an open patch to place your " + (building === "tower" ? "tower" : "barracks") + " · Esc to cancel" };
  $("command-hint").textContent = hints[kind] || "";
  $("command-hint").hidden = false;
  updateSelection();
}
function cancelCommand() {
  activeCommand = null;
  buildKind = null;
  $("command-hint").hidden = true;
  $("battlefield-wrap").classList.remove("order-mode");
}
function performAction(action) {
  if (!view || finishedShown) return;
  if (action.startsWith("build:")) { setCommand("build", action.split(":")[1]); return; }
  if (action.startsWith("train:")) {
    const building = selectedEntities()[0];
    const kind = action.split(":")[1];
    if (!building) return;
    sendCommand({ kind: "train", buildingId: building.id, unitKind: kind });
    return;
  }
  if (action === "stop") {
    sendCommand({ kind: "stop", unitIds: selectedUnits().map((e) => e.id) });
    cancelCommand();
    updateSelection();
    return;
  }
  setCommand(action);
}
function contextOrder(point, force = null) {
  const units = selectedUnits();
  if (!units.length) { toast("Select a worker or an army before giving an order."); return; }
  const target = hitEntity(point);
  const deposit = view.deposits.find((d) => distance(d, point) < 32);
  const unitIds = units.map((e) => e.id);
  const intent = force || activeCommand;
  const resumeFoundation = !intent && target && target.ownerId === playerId && !target.complete && COSTS.build[target.kind];
  if (intent === "build" || resumeFoundation) {
    const worker = units.find((e) => e.kind === "worker");
    if (worker) sendCommand({ kind: "build", workerId: worker.id, buildingKind: resumeFoundation ? target.kind : buildKind, x: Math.round(resumeFoundation ? target.x : point.x), y: Math.round(resumeFoundation ? target.y : point.y) });
  } else if (intent === "gather" || (!intent && deposit && units.some((e) => e.kind === "worker"))) {
    if (!deposit) { toast("Choose a food patch or timber grove."); return; }
    const workerIds = units.filter((e) => e.kind === "worker").map((e) => e.id);
    if (!workerIds.length) { toast("Only workers can gather resources."); return; }
    sendCommand({ kind: "gather", unitIds: workerIds, depositId: deposit.id });
  } else if (intent === "attack" || (!intent && target && target.team !== ownTeam())) {
    if (!target || target.team === ownTeam()) { toast("Choose a visible enemy to attack."); return; }
    sendCommand({ kind: "attack", unitIds, targetId: target.id });
  } else {
    sendCommand({ kind: "move", unitIds, x: Math.round(clamp(point.x, 10, W - 10)), y: Math.round(clamp(point.y, 10, H - 10)) });
  }
  commandMarkers.push({ x: point.x, y: point.y, at: performance.now(), color: intent === "attack" ? "#c76349" : "#ecf6c8" });
  cancelCommand();
  updateSelection();
}
function hitEntity(point) {
  if (!view) return null;
  let nearest = null;
  let best = Infinity;
  for (const e of view.entities) {
    const r = MOBILE.has(e.kind) ? 17 : e.kind === "hall" ? 36 : 29;
    const d = distance(e, point);
    if (d <= r && d < best) { best = d; nearest = e; }
  }
  return nearest;
}
function transform() {
  const fit = Math.min(viewport.width / W, viewport.height / H);
  const scale = fit * camera.zoom;
  return { scale, x: viewport.width / 2 - camera.x * scale, y: viewport.height / 2 - camera.y * scale };
}
function screenToWorld(x, y) {
  const t = transform();
  return { x: (x - t.x) / t.scale, y: (y - t.y) / t.scale };
}
function eventPoint(event) {
  const rect = canvas.getBoundingClientRect();
  return { x: event.clientX - rect.left, y: event.clientY - rect.top };
}
function resize() {
  if ($("game").hidden) return;
  const rect = $("battlefield-wrap").getBoundingClientRect();
  viewport.width = Math.max(1, rect.width);
  viewport.height = Math.max(1, rect.height);
  viewport.dpr = Math.min(2, window.devicePixelRatio || 1);
  const pixelWidth = Math.round(viewport.width * viewport.dpr);
  const pixelHeight = Math.round(viewport.height * viewport.dpr);
  if (canvas.width !== pixelWidth) canvas.width = pixelWidth;
  if (canvas.height !== pixelHeight) canvas.height = pixelHeight;
}
function cameraHome(select = false) {
  const hall = ownEntities("hall")[0] || ownEntities()[0];
  if (hall) {
    camera.x = clamp(hall.x + (ownTeam() === 1 ? 200 : -200), 0, W);
    camera.y = hall.y;
    if (select) chooseEntities([hall]);
  }
}
function zoomBy(delta) {
  camera.zoom = clamp(camera.zoom + delta, .8, 3);
}
function drawTeamShape(c, x, y, radius, team, fill) {
  c.fillStyle = fill || teamColor(team).main;
  c.beginPath();
  if (team === 2) {
    c.moveTo(x, y - radius); c.lineTo(x + radius, y); c.lineTo(x, y + radius); c.lineTo(x - radius, y); c.closePath();
  } else c.arc(x, y, radius, 0, Math.PI * 2);
  c.fill();
}
function roundRect(c, x, y, w, h, radius, fill, stroke = null) {
  c.beginPath();
  c.roundRect(x, y, w, h, radius);
  if (fill) { c.fillStyle = fill; c.fill(); }
  if (stroke) { c.strokeStyle = stroke; c.stroke(); }
}
function createTerrain() {
  const c = document.createElement("canvas"); c.width = W; c.height = H;
  const p = c.getContext("2d");
  let seed = 512;
  const random = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
  p.fillStyle = "#cbd6ae"; p.fillRect(0, 0, W, H);
  for (let i = 0; i < 42; i++) {
    const x = random() * W, y = random() * H, rx = 50 + random() * 180, ry = 25 + random() * 95;
    p.fillStyle = ["#c3d0a155", "#dce0b950", "#b6c89935", "#d8d6a629"][i % 4];
    p.beginPath(); p.ellipse(x, y, rx, ry, random() * Math.PI, 0, Math.PI * 2); p.fill();
  }
  p.lineCap = "round"; p.lineJoin = "round";
  const roads = [
    [[140,400],[420,390],[850,420],[1140,400]],
    [[170,400],[360,330],[510,210],[640,176]],
    [[1110,400],[930,330],[770,210],[640,176]],
    [[170,400],[370,480],[510,610],[640,624]],
    [[1110,400],[930,480],[770,610],[640,624]],
    [[640,150],[610,320],[680,450],[640,650]]
  ];
  for (const road of roads) {
    p.beginPath(); p.moveTo(...road[0]); p.bezierCurveTo(...road[1], ...road[2], ...road[3]);
    p.strokeStyle = "#b5ba8b25"; p.lineWidth = 38; p.stroke();
    p.strokeStyle = "#dcd4a8"; p.lineWidth = 24; p.stroke();
    p.strokeStyle = "#e1dab255"; p.lineWidth = 13; p.stroke();
  }
  for (let i = 0; i < 1200; i++) {
    const x = random() * W, y = random() * H;
    p.strokeStyle = i % 3 ? "#7d986623" : "#8c9e6a2b"; p.lineWidth = .8;
    p.beginPath(); p.moveTo(x - 2, y + 2); p.lineTo(x, y - 3); p.lineTo(x + 2, y + 2); p.stroke();
  }
  for (let i = 0; i < 95; i++) {
    const x = random() * W, y = random() * H;
    p.fillStyle = "#9ca98738"; p.beginPath(); p.ellipse(x, y, 2 + random() * 4, 1 + random() * 2, .3, 0, Math.PI * 2); p.fill();
  }
  p.strokeStyle = "#7e966431"; p.lineWidth = 2; p.strokeRect(9, 9, W - 18, H - 18);
  p.setLineDash([2, 10]); p.strokeStyle = "#7f98632a"; p.strokeRect(20, 20, W - 40, H - 40); p.setLineDash([]);
  return c;
}
function drawDeposit(c, d, detail = true) {
  c.save(); c.translate(d.x, d.y);
  c.fillStyle = "#6a7d4420"; c.beginPath(); c.ellipse(0, 8, 34, 18, 0, 0, Math.PI * 2); c.fill();
  if (d.kind === "timber") {
    const trees = [[-20, 2, .8], [-6,-10,1.1], [15,-5,.9], [3,9,.85], [23,10,.65]];
    for (const [x,y,s] of trees) {
      c.save(); c.translate(x,y); c.scale(s,s);
      c.fillStyle="#8b7850";c.fillRect(-2,-3,4,15);
      c.fillStyle="#567a4e";c.beginPath();c.moveTo(0,-28);c.lineTo(15,-2);c.lineTo(-15,-2);c.closePath();c.fill();
      c.fillStyle="#6b8a55";c.beginPath();c.moveTo(0,-34);c.lineTo(12,-12);c.lineTo(-12,-12);c.closePath();c.fill();
      c.fillStyle="#7d995e";c.beginPath();c.moveTo(0,-38);c.lineTo(8,-23);c.lineTo(-8,-23);c.closePath();c.fill();
      c.restore();
    }
  } else {
    for (let row = 0; row < 3; row++) for (let col = 0; col < 4; col++) {
      const x = -22 + col * 14, y = -11 + row * 12;
      c.fillStyle = "#8c9460";c.beginPath();c.ellipse(x,y+4,6,4,0,0,Math.PI*2);c.fill();
      c.fillStyle = "#b6ae64";c.beginPath();c.ellipse(x-1,y,5,5,.3,0,Math.PI*2);c.fill();
      c.fillStyle = "#d2ba72";c.beginPath();c.arc(x-2,y-2,2,0,Math.PI*2);c.fill();
    }
  }
  if (detail) {
    c.textAlign = "center";c.fillStyle="#4f6842";c.font="8px ui-monospace, monospace";
    c.fillText(d.kind === "timber" ? "TIMBER" : "FOOD",0,33);
  }
  c.restore();
}
function drawBuilding(c, e, options = {}) {
  const team = teamColor(e.team);
  const complete = e.complete !== false;
  c.save(); c.translate(e.x,e.y);
  if (!complete) c.globalAlpha = .6;
  c.fillStyle="#465a3830";c.beginPath();c.ellipse(3,17,e.kind==="hall"?42:31,13,0,0,Math.PI*2);c.fill();
  if (e.kind === "hall") {
    roundRect(c,-30,-6,60,35,2,"#b4ad82","#7c895d");
    roundRect(c,-27,-11,54,34,1,"#ece1b9");
    c.fillStyle="#d0c69b";c.fillRect(15,-11,12,34);
    c.fillStyle=team.roof;c.beginPath();c.moveTo(-37,-9);c.lineTo(0,-38);c.lineTo(37,-9);c.closePath();c.fill();
    c.fillStyle=team.dark;c.beginPath();c.moveTo(0,-38);c.lineTo(37,-9);c.lineTo(26,-9);c.lineTo(0,-30);c.closePath();c.fill();
    c.strokeStyle="#dae1b599";c.lineWidth=1;c.beginPath();c.moveTo(-27,-12);c.lineTo(0,-32);c.stroke();
    roundRect(c,-7,4,14,19,5,team.dark);
    c.fillStyle="#9aa77b";c.fillRect(-21,0,7,8);c.fillRect(15,0,7,8);
    c.strokeStyle="#69794f";c.lineWidth=2;c.beginPath();c.moveTo(23,-38);c.lineTo(23,-56);c.stroke();
    c.fillStyle=team.main;c.beginPath();c.moveTo(24,-55);c.lineTo(44,-51);c.lineTo(24,-44);c.closePath();c.fill();
    c.fillStyle="#efe4bb";c.fillRect(3,-34,8,5);
  } else if (e.kind === "barracks") {
    roundRect(c,-27,-2,54,29,1,"#c0b68d","#819064");
    c.fillStyle="#e3d6a8";c.fillRect(-25,-8,50,28);c.fillStyle="#c5b88b";c.fillRect(13,-8,12,28);
    c.fillStyle=team.roof;c.beginPath();c.moveTo(-33,-6);c.lineTo(-18,-26);c.lineTo(21,-26);c.lineTo(33,-6);c.closePath();c.fill();
    c.fillStyle=team.dark;c.beginPath();c.moveTo(-18,-26);c.lineTo(21,-26);c.lineTo(33,-6);c.lineTo(-4,-6);c.closePath();c.fill();
    c.fillStyle="#666e4b";c.fillRect(-15,3,13,17);drawTeamShape(c,11,6,5,e.team,team.main);
    c.strokeStyle="#7d7951";c.lineWidth=2;c.beginPath();c.moveTo(-32,17);c.lineTo(-32,-4);c.moveTo(-37,9);c.lineTo(-27,9);c.stroke();
  } else if (e.kind === "tower") {
    roundRect(c,-13,-24,26,49,2,"#c5c09a","#758561");
    c.fillStyle="#e1d8ad";c.fillRect(-11,-27,18,48);
    c.fillStyle=team.main;c.fillRect(-17,-29,34,10);
    for(let i=0;i<4;i++)c.fillRect(-17+i*9,-35,6,9);
    c.fillStyle="#607253";c.fillRect(-4,-11,8,11);c.fillRect(-4,11,8,13);
    c.strokeStyle="#a2a47c";c.beginPath();c.moveTo(-10,1);c.lineTo(12,1);c.moveTo(-10,8);c.lineTo(12,8);c.stroke();
  }
  if (!complete) {
    c.globalAlpha=1;c.strokeStyle="#b4935d";c.lineWidth=2;c.setLineDash([4,3]);c.strokeRect(-32,-31,64,57);c.setLineDash([]);
    const progress=e.buildTotal?clamp(e.buildProgress/e.buildTotal,0,1):0;
    roundRect(c,-27,34,54,4,2,"#9b9c7080");roundRect(c,-27,34,54*progress,4,2,"#f0d88f");
  }
  c.restore();
}
function drawUnit(c, e, now) {
  const team=teamColor(e.team);
  c.save();c.translate(e.x,e.y);
  const walking=e.order&&["move","gather","attack","build","return"].includes(e.order.kind);
  const bob=settings.reducedMotion||!walking?0:Math.sin(now/110+String(e.id).length)*.8;
  c.fillStyle="#3e573b35";c.beginPath();c.ellipse(0,5,e.kind==="worker"?7:13,4,0,0,Math.PI*2);c.fill();
  const figures=e.kind==="worker"?[[0,0]]:[[-6,2],[6,2],[0,-5]];
  for(const [fx,fy]of figures){
    c.save();c.translate(fx,fy+bob);
    c.strokeStyle=team.dark;c.lineWidth=1.8;c.beginPath();c.moveTo(-2,1);c.lineTo(-2,7);c.moveTo(2,1);c.lineTo(2,7);c.stroke();
    c.fillStyle=team.main;c.beginPath();c.moveTo(-4,-5);c.lineTo(4,-5);c.lineTo(5,3);c.lineTo(-5,3);c.closePath();c.fill();
    c.fillStyle="#e4c69d";c.beginPath();c.arc(0,-7,3.4,0,Math.PI*2);c.fill();
    c.fillStyle=e.kind==="worker"?"#c5ad68":team.dark;c.beginPath();c.ellipse(0,-9,4,2.2,0,0,Math.PI*2);c.fill();
    if(e.kind==="worker"){
      c.strokeStyle="#8b7750";c.lineWidth=1.5;c.beginPath();c.moveTo(5,3);c.lineTo(9,-7);c.stroke();
      c.fillStyle="#b5bc9c";c.fillRect(7,-8,5,3);
      if(e.order?.kind==="gather"){c.fillStyle="#d8b36b";c.beginPath();c.arc(-5,1,2.5,0,Math.PI*2);c.fill();}
    }else if(e.kind==="archer"){
      c.strokeStyle="#bba478";c.lineWidth=1.5;c.beginPath();c.arc(4,-3,5,-Math.PI/2,Math.PI/2);c.stroke();c.strokeStyle="#ddd6ad";c.lineWidth=.6;c.beginPath();c.moveTo(4,-8);c.lineTo(4,2);c.stroke();
    }else{
      c.strokeStyle="#81764f";c.lineWidth=1.2;c.beginPath();c.moveTo(6,6);c.lineTo(6,-15);c.stroke();
      c.fillStyle="#dde0c4";c.beginPath();c.moveTo(6,-20);c.lineTo(9,-13);c.lineTo(3,-13);c.closePath();c.fill();
      c.fillStyle=team.light;c.beginPath();c.ellipse(-4,-1,3.5,5,0,0,Math.PI*2);c.fill();
    }
    c.restore();
  }
  drawTeamShape(c,0,12,2.5,e.team,team.main);
  c.restore();
}
function drawSite(c,s,now,label=true) {
  const team=teamColor(s.ownerTeam);
  c.save();c.translate(s.x,s.y);
  c.fillStyle=s.contested?"#c7a87730":s.ownerTeam?team.main+"1c":"#e9dfae33";
  c.beginPath();c.arc(0,0,42,0,Math.PI*2);c.fill();
  c.strokeStyle=s.contested?"#b89b62":s.ownerTeam?team.main+"99":"#a6ab7a";c.lineWidth=1.3;c.setLineDash([3,5]);c.stroke();c.setLineDash([]);
  const progress=clamp((s.captureProgress||0)/(s.captureTicks||400),0,1);
  if(progress>0){
    c.strokeStyle=teamColor(s.capturingTeam).main;c.lineWidth=3;
    c.beginPath();c.arc(0,0,45,-Math.PI/2,-Math.PI/2+Math.PI*2*progress);c.stroke();
  }
  c.fillStyle="#5a6b3e25";c.beginPath();c.ellipse(2,12,17,7,0,0,Math.PI*2);c.fill();
  c.fillStyle="#a2a680";c.beginPath();c.moveTo(-11,13);c.lineTo(-7,-18);c.lineTo(6,-23);c.lineTo(12,13);c.closePath();c.fill();
  c.fillStyle="#c7c7a1";c.beginPath();c.moveTo(-7,-18);c.lineTo(0,-20);c.lineTo(0,11);c.lineTo(-11,13);c.closePath();c.fill();
  drawTeamShape(c,0,-2,4,s.ownerTeam,s.ownerTeam?team.main:"#7f8c5e");
  c.strokeStyle="#7e8b5e";c.lineWidth=1.5;c.beginPath();c.moveTo(15,12);c.lineTo(15,-22);c.stroke();
  c.fillStyle=s.ownerTeam?team.main:"#dad5a0";c.beginPath();c.moveTo(16,-22);c.lineTo(31,-17);c.lineTo(16,-10);c.closePath();c.fill();
  if(label){
    c.textAlign="center";c.font="8px ui-monospace,monospace";c.fillStyle=s.contested?"#8c6c43":"#62704b";
    c.fillText(s.contested?"CONTESTED":progress>0&&s.capturingTeam!==s.ownerTeam?Math.round(progress*100)+"% CAPTURE":s.ownerTeam?"HELD · +1 / 5s":"CAPTURE SITE",0,61);
  }
  c.restore();
}
function rebuildFog() {
  if(!view)return;
  fogCtx.globalCompositeOperation="source-over";fogCtx.clearRect(0,0,W,H);fogCtx.fillStyle="rgba(39,66,46,.77)";fogCtx.fillRect(0,0,W,H);
  fogCtx.globalCompositeOperation="destination-out";
  for(const vision of view.vision||[]){
    const radius=vision.radius||160;
    const gradient=fogCtx.createRadialGradient(vision.x,vision.y,radius*.82,vision.x,vision.y,radius);
    gradient.addColorStop(0,"rgba(0,0,0,1)");gradient.addColorStop(1,"rgba(0,0,0,0)");
    fogCtx.fillStyle=gradient;fogCtx.beginPath();fogCtx.arc(vision.x,vision.y,radius,0,Math.PI*2);fogCtx.fill();
  }
  fogCtx.globalCompositeOperation="source-over";fogDirty=false;
}
function renderWorld(now) {
  if(!view||$("game").hidden)return;
  const dpr=viewport.dpr;
  ctx.setTransform(dpr,0,0,dpr,0,0);
  ctx.fillStyle="#b0c095";ctx.fillRect(0,0,viewport.width,viewport.height);
  const t=transform();
  ctx.save();ctx.translate(t.x,t.y);ctx.scale(t.scale,t.scale);
  ctx.drawImage(terrain,0,0);
  for(const d of view.deposits)drawDeposit(ctx,d);
  if(fogDirty)rebuildFog();
  ctx.drawImage(fog,0,0);
  for(const s of view.sites)drawSite(ctx,s,now);
  const interpolation=clamp((now-viewAt)/(mode==="online"?200:50),0,1);
  const entities=view.entities.map((e)=>{
    const old=previousPositions.get(e.id);
    const position=old?{x:old.x+(e.x-old.x)*interpolation,y:old.y+(e.y-old.y)*interpolation}:{x:e.x,y:e.y};
    renderedPositions.set(e.id,position);
    return {...e,x:position.x,y:position.y};
  }).sort((a,b)=>a.y-b.y);
  for(const e of selectedEntities()){
    if(!e.order)continue;
    let target=null;
    if(Number.isFinite(e.order.x)&&Number.isFinite(e.order.y))target={x:e.order.x,y:e.order.y};
    if(e.order.targetId)target=view.entities.find(v=>v.id===e.order.targetId)||view.deposits.find(v=>v.id===e.order.targetId)||target;
    if(target){ctx.strokeStyle="#d9efbd66";ctx.lineWidth=1;ctx.setLineDash([5,5]);ctx.beginPath();ctx.moveTo(e.x,e.y);ctx.lineTo(target.x,target.y);ctx.stroke();ctx.setLineDash([]);}
  }
  for(const e of entities){
    if(e.hp<=0)continue;
    if(selection.has(e.id)||hoveredId===e.id){
      ctx.strokeStyle=selection.has(e.id)?"#ecf6ca":e.ownerId===playerId?"#dbecc09a":"#d69a7f";
      ctx.lineWidth=selection.has(e.id)?2:1.3;
      ctx.beginPath();ctx.ellipse(e.x,e.y+5,MOBILE.has(e.kind)?16:e.kind==="hall"?42:33,MOBILE.has(e.kind)?9:18,0,0,Math.PI*2);ctx.stroke();
    }
    if(MOBILE.has(e.kind))drawUnit(ctx,e,now);else drawBuilding(ctx,e);
    if(e.hp<e.maxHp||selection.has(e.id)||hoveredId===e.id){
      const width=MOBILE.has(e.kind)?25:42;
      const y=e.y-(MOBILE.has(e.kind)?27:e.kind==="hall"?64:46);
      roundRect(ctx,e.x-width/2,y,width,3,1,"#3a514580");
      roundRect(ctx,e.x-width/2,y,width*clamp(e.hp/e.maxHp,0,1),3,1,e.team===ownTeam()?"#a8d594":"#d79473");
    }
    if(e.kind==="hall"){
      const p=view.players.find(v=>v.id===e.ownerId);
      ctx.textAlign="center";ctx.font="9px ui-monospace,monospace";ctx.fillStyle="#e7efd2";
      ctx.fillText(p?(p.id===playerId?"YOUR SETTLEMENT"+(participantLabel(p)==="AGENT"?" · AGENT":""):p.name.slice(0,20)+" · "+participantLabel(p)):"SETTLEMENT",e.x,e.y+48);
    }
  }
  if(activeCommand==="build"&&pointer.inside){
    const worker=selectedUnits().find(e=>e.kind==="worker");
    ctx.save();ctx.globalAlpha=.58;
    drawBuilding(ctx,{kind:buildKind,team:ownTeam(),x:clamp(pointer.worldX,30,W-30),y:clamp(pointer.worldY,30,H-30),complete:true});
    ctx.restore();ctx.strokeStyle=canAfford(COSTS.build[buildKind])?"#eaf5be":"#dd9774";ctx.lineWidth=1.5;ctx.setLineDash([4,4]);ctx.strokeRect(pointer.worldX-34,pointer.worldY-33,68,63);ctx.setLineDash([]);
    if(worker){ctx.strokeStyle="#e7efbe60";ctx.beginPath();ctx.moveTo(worker.x,worker.y);ctx.lineTo(pointer.worldX,pointer.worldY);ctx.stroke();}
  }
  commandMarkers=commandMarkers.filter(m=>now-m.at<900);
  for(const marker of commandMarkers){
    const age=(now-marker.at)/900;
    ctx.strokeStyle=marker.color;ctx.globalAlpha=1-age;ctx.lineWidth=2;ctx.beginPath();ctx.arc(marker.x,marker.y,7+(settings.reducedMotion?0:age*14),0,Math.PI*2);ctx.stroke();
    ctx.beginPath();ctx.moveTo(marker.x-3,marker.y);ctx.lineTo(marker.x+3,marker.y);ctx.moveTo(marker.x,marker.y-3);ctx.lineTo(marker.x,marker.y+3);ctx.stroke();ctx.globalAlpha=1;
  }
  ctx.restore();
  if(drag&&drag.moved){
    const x=Math.min(drag.start.x,drag.current.x),y=Math.min(drag.start.y,drag.current.y),width=Math.abs(drag.current.x-drag.start.x),height=Math.abs(drag.current.y-drag.start.y);
    ctx.fillStyle="#d9edbd25";ctx.fillRect(x,y,width,height);ctx.strokeStyle="#eaf4ca";ctx.lineWidth=1;ctx.strokeRect(x+.5,y+.5,width,height);
  }
  renderMinimap();
}
function renderMinimap() {
  miniCtx.clearRect(0,0,208,130);miniCtx.drawImage(terrain,0,0,208,130);miniCtx.drawImage(fog,0,0,208,130);
  const sx=208/W,sy=130/H;
  for(const s of view.sites)drawTeamShape(miniCtx,s.x*sx,s.y*sy,3,s.ownerTeam,teamColor(s.ownerTeam).main);
  for(const e of view.entities){miniCtx.fillStyle=teamColor(e.team).main;const size=MOBILE.has(e.kind)?2:4;miniCtx.fillRect(e.x*sx-size/2,e.y*sy-size/2,size,size);}
  const t=transform(),width=viewport.width/t.scale,height=viewport.height/t.scale;
  miniCtx.strokeStyle="#f7f5dce6";miniCtx.lineWidth=1;miniCtx.strokeRect((camera.x-width/2)*sx,(camera.y-height/2)*sy,width*sx,height*sy);
}
function drawPreview() {
  const c=previewCtx;
  c.clearRect(0,0,840,760);c.fillStyle="#d2d9b7";c.fillRect(0,0,840,760);
  c.save();c.translate(420,355);c.scale(.78,.78);c.translate(-640,-400);
  c.drawImage(terrain,0,0);
  drawDeposit(c,{kind:"timber",x:260,y:280},false);drawDeposit(c,{kind:"food",x:260,y:520},false);
  drawDeposit(c,{kind:"timber",x:1020,y:280},false);drawDeposit(c,{kind:"food",x:1020,y:520},false);
  for(const [x,y] of [[108,145],[1130,680],[120,700],[1110,110],[380,96],[890,705]])drawDeposit(c,{kind:"timber",x,y},false);
  const sites=[{x:640,y:176,ownerTeam:null},{x:640,y:400,ownerTeam:1},{x:640,y:624,ownerTeam:null}];
  for(const s of sites)drawSite(c,s,0,false);
  drawBuilding(c,{kind:"hall",x:280,y:390,team:1});drawBuilding(c,{kind:"barracks",x:340,y:460,team:1});drawBuilding(c,{kind:"tower",x:440,y:360,team:1});
  drawBuilding(c,{kind:"hall",x:1000,y:420,team:2});drawBuilding(c,{kind:"barracks",x:930,y:480,team:2});drawBuilding(c,{kind:"tower",x:840,y:365,team:2});
  for(const [x,y,kind,team] of [[300,330,"worker",1],[250,460,"worker",1],[340,350,"worker",1],[510,390,"spear",1],[550,415,"archer",1],[570,360,"spear",1],[800,430,"spear",2],[835,480,"archer",2],[1020,500,"worker",2],[1040,330,"worker",2]])drawUnit(c,{id:"preview",kind,team,x,y},0);
  c.strokeStyle="#577f5440";c.lineWidth=1;c.setLineDash([5,8]);c.beginPath();c.moveTo(500,390);c.lineTo(620,400);c.stroke();c.setLineDash([]);
  c.restore();
  const shade=c.createLinearGradient(0,0,0,760);shade.addColorStop(0,"#e0e1c53b");shade.addColorStop(.65,"#e1e2c800");shade.addColorStop(1,"#d3d9bbdd");c.fillStyle=shade;c.fillRect(0,0,840,760);
  c.strokeStyle="#92a27642";c.lineWidth=1;c.strokeRect(22,22,796,716);
  c.fillStyle="#81916b";c.font="10px ui-monospace,monospace";c.textAlign="right";c.fillText("N",798,57);c.beginPath();c.moveTo(794,68);c.lineTo(798,60);c.lineTo(802,68);c.fill();
}
function renderResultScores(players) {
  players = occupiedRoomPlayers(players);
  $("result-scores").replaceChildren();
  $("result-scores").classList.toggle("single-participant", players.length === 1);
  for (const player of [...players].sort((a, b) => a.team - b.team)) {
    const card = document.createElement("div");
    card.className = "result-score";
    const name = document.createElement("small");
    name.textContent = player.name;
    const badge = document.createElement("span");
    labelParticipant(badge, player);
    const score = document.createElement("strong");
    score.textContent = Math.floor(player.score || 0);
    const caption = document.createElement("span");
    caption.textContent = "POINTS";
    card.append(name, badge, score, caption);
    $("result-scores").append(card);
  }
}
function rematchText() {
  return mode === "practice" ? "Play again →" : roomPolicy?.visibility === "public" ? "Find another match →" : "Create a new invite →";
}
function showResult() {
  networkCoordinator.finish();
  finishedShown=true;clearTimeout(pollTimer);
  clearMatchInteraction();
  setBackgroundInert(true);
  refreshActionAvailability();
  const winning=view.result?.winnerTeam;
  const draw=winning==null;
  const won=winning===ownTeam();
  $("result-heading").textContent=draw?"A hard-fought draw.":won?"Victory.":"The frontier fell.";
  $("result-eyebrow").textContent=draw?"THE CROSSINGS REMAIN DIVIDED":won?"THE FRONTIER IS YOURS":"A NEW STRATEGY AWAITS";
  $("result-crest").textContent=draw?"◈":won?"⚑":"⌁";
  $("result-description").textContent=draw?"Both settlements finished on equal points.":won?"Your side secured the decisive advantage.":"Your opponent secured the decisive advantage.";
  renderResultScores(view.players);
  syncRoomPolicy();
  const elapsed=Math.floor(view.tick/HZ),minutes=Math.floor(elapsed/60),seconds=elapsed%60;
  $("result-footnote").textContent=minutes+"m "+String(seconds).padStart(2,"0")+"s · "+(view.result?.reason||"match complete").replaceAll("_"," ")+(mode==="online"?(roomPolicy?.visibility==="public"?" · Search again for a new opponent.":" · Share a new invite to play again."):" · One human and one local bot.");
  $("rematch").textContent=rematchText();
  $("result-overlay").hidden=false;
  $("rematch").focus({preventScroll:true});
}
function showTerminalResult(reason) {
  if(finishedShown)return;
  networkCoordinator.finish();
  finishedShown=true;clearTimeout(pollTimer);
  clearMatchInteraction();
  setBackgroundInert(true);
  refreshActionAvailability();
  $("waiting").hidden=true;$("lobby").hidden=true;
  if(view)showGame();
  $("result-heading").textContent="Match ended.";
  $("result-eyebrow").textContent="THIS FRONTIER HAS CLOSED";
  $("result-crest").textContent="⌁";
  $("result-description").textContent=errorText(reason);
  renderResultScores(view?.players || roomPlayers);
  syncRoomPolicy();
  $("result-footnote").textContent=roomPolicy?.visibility==="public"?"Search again when you’re ready for a new opponent.":"Create a new invite when you’re ready to play again.";
  $("rematch").textContent=rematchText();
  $("result-overlay").hidden=false;
  $("rematch").focus({preventScroll:true});
}

canvas.addEventListener("pointerdown",(event)=>{
  if(!view||finishedShown||event.button!==0)return;
  const point=eventPoint(event);
  pointer={...pointer,x:point.x,y:point.y,...{worldX:screenToWorld(point.x,point.y).x,worldY:screenToWorld(point.x,point.y).y},inside:true};
  drag={start:point,current:point,moved:false,pointerId:event.pointerId,shift:event.shiftKey,type:event.pointerType,command:activeCommand};
  canvas.setPointerCapture(event.pointerId);
  canvas.focus({preventScroll:true});
});
canvas.addEventListener("pointermove",(event)=>{
  const point=eventPoint(event),world=screenToWorld(point.x,point.y);
  pointer={x:point.x,y:point.y,worldX:world.x,worldY:world.y,inside:true};
  hoveredId=hitEntity(world)?.id||null;
  if(drag&&drag.pointerId===event.pointerId){drag.current=point;drag.moved ||= Math.hypot(point.x-drag.start.x,point.y-drag.start.y)>6;}
});
canvas.addEventListener("pointerleave",()=>{pointer.inside=false;hoveredId=null;});
canvas.addEventListener("pointerup",(event)=>{
  if(!drag||event.pointerId!==drag.pointerId||!view||finishedShown)return;
  const current=drag;drag=null;
  try{canvas.releasePointerCapture(event.pointerId);}catch{}
  const point=eventPoint(event),world=screenToWorld(point.x,point.y);
  if(current.moved&&!current.command){
    const a=screenToWorld(Math.min(current.start.x,point.x),Math.min(current.start.y,point.y));
    const b=screenToWorld(Math.max(current.start.x,point.x),Math.max(current.start.y,point.y));
    chooseEntities(ownEntities().filter(e=>MOBILE.has(e.kind)&&e.x>=a.x&&e.x<=b.x&&e.y>=a.y&&e.y<=b.y),current.shift);
  }else if(activeCommand)contextOrder(world,activeCommand);
  else{
    const hit=hitEntity(world);
    if(hit&&hit.ownerId===playerId){
      if(current.shift&&selection.has(hit.id)){selection.delete(hit.id);cancelCommand();updateSelection();}
      else chooseEntities([hit],current.shift);
    }else if(current.type==="touch"&&selectedUnits().length)contextOrder(world);
    else if(hit&&hit.ownerId!==playerId&&selectedUnits().length)toast("Right click the enemy, or choose Attack to engage.");
    else if(!current.shift)chooseEntities([]);
  }
});
canvas.addEventListener("pointercancel",()=>{drag=null;});
canvas.addEventListener("contextmenu",(event)=>{
  event.preventDefault();
  if(!view||finishedShown)return;
  const point=eventPoint(event);
  contextOrder(screenToWorld(point.x,point.y));
});
canvas.addEventListener("wheel",(event)=>{
  event.preventDefault();
  const point=eventPoint(event),before=screenToWorld(point.x,point.y);
  zoomBy(event.deltaY<0?.12:-.12);
  const after=screenToWorld(point.x,point.y);
  camera.x=clamp(camera.x+before.x-after.x,0,W);camera.y=clamp(camera.y+before.y-after.y,0,H);
},{passive:false});
mini.addEventListener("pointerdown",(event)=>{
  const rect=mini.getBoundingClientRect();
  camera.x=clamp((event.clientX-rect.left)/rect.width*W,0,W);
  camera.y=clamp((event.clientY-rect.top)/rect.height*H,0,H);
});

$("start-practice").addEventListener("click",()=>{try{startPractice();}catch(error){lobbyError("The prototype could not start: "+error.message);}});
$("find-match").addEventListener("click",()=>enterOnline("search"));
$("create-match").addEventListener("click",()=>enterOnline("create"));
$("allow-agents").addEventListener("change",()=>{
  if(networkBusy||mode!==null){syncAgentPreference();return;}
  allowAgentsPreference=$("allow-agents").checked;
  try{localStorage.setItem("rts256-allow-agents",String(allowAgentsPreference));}catch{}
  syncAgentPreference();
});
$("join-form").addEventListener("submit",(event)=>{event.preventDefault();const code=$("join-code").value.trim().toUpperCase();if(!code){lobbyError("Enter an invite code to join a match.");return;}return enterOnline("join",code);});
$("join-code").addEventListener("input",()=>{$("join-code").value=$("join-code").value.toUpperCase().replace(/[^A-Z0-9]/g,"");});
$("resume-room").addEventListener("click",()=>resumeRoom(storedRoom()));
$("cancel-room").addEventListener("click",()=>leaveMatch());
$("copy-code").addEventListener("click",async()=>{
  try{await navigator.clipboard.writeText(roomCode);$("copy-code").textContent="Copied";setTimeout(()=>{$("copy-code").textContent="Copy code";},1800);}
  catch{$("waiting-status").textContent="Invite code: "+roomCode+". Select and copy it above.";}
});
$("select-workers").addEventListener("click",()=>chooseEntities(ownEntities("worker")));
$("select-army").addEventListener("click",()=>chooseEntities(ownEntities().filter(e=>MOBILE.has(e.kind)&&e.kind!=="worker")));
$("select-hall").addEventListener("click",()=>cameraHome(true));
$("action-buttons").addEventListener("click",(event)=>{const button=event.target.closest("button[data-action]");if(button&&!button.disabled)performAction(button.dataset.action);});
$("zoom-in").addEventListener("click",()=>zoomBy(.2));
$("zoom-out").addEventListener("click",()=>zoomBy(-.2));
$("camera-home").addEventListener("click",()=>cameraHome());
$("camera-fit").addEventListener("click",()=>{camera.x=W/2;camera.y=H/2;camera.zoom=.95;});
for(const id of ["lobby-help","game-help"])$(id).addEventListener("click",()=>{$("help-dialog").showModal();keys.clear();});
for(const id of ["close-help","help-done"])$(id).addEventListener("click",()=>{$("help-dialog").close();if(view)canvas.focus({preventScroll:true});});
$("game-menu").addEventListener("click",()=>{$("menu-mode-note").textContent="The match continues while this menu is open.";$("menu-dialog").showModal();keys.clear();});
for(const id of ["close-menu","menu-resume"])$(id).addEventListener("click",()=>{$("menu-dialog").close();canvas.focus({preventScroll:true});});
$("menu-leave").addEventListener("click",()=>leaveMatch());
$("hide-tutorial").addEventListener("click",()=>{settings.tutorial=false;$("tutorial-card").hidden=true;$("show-tutorial").checked=false;});
$("show-tutorial").addEventListener("change",()=>{settings.tutorial=$("show-tutorial").checked;$("tutorial-card").hidden=!settings.tutorial;});
$("large-text").addEventListener("change",()=>{settings.largeText=$("large-text").checked;document.body.classList.toggle("large-text",settings.largeText);requestAnimationFrame(resize);});
$("reduced-motion").checked=settings.reducedMotion;
$("reduced-motion").addEventListener("change",()=>{settings.reducedMotion=$("reduced-motion").checked;document.body.classList.toggle("reduced-motion",settings.reducedMotion);});
$("rematch").addEventListener("click",playAgain);
$("result-lobby").addEventListener("click",()=>leaveMatch());

window.addEventListener("keydown",(event)=>{
  const focused=document.activeElement;
  if(!view||finishedShown||$("help-dialog").open||$("menu-dialog").open||focused?.matches("input,textarea,select"))return;
  const key=event.key.toLowerCase();
  if(["arrowleft","arrowright","arrowup","arrowdown","+","-","=","escape","1","2","h","m","g","a","s","b","t"].includes(key))event.preventDefault();
  keys.add(key);
  if(event.repeat)return;
  if(key==="escape"){cancelCommand();updateSelection();}
  else if(key==="1")chooseEntities(ownEntities("worker"));
  else if(key==="2")chooseEntities(ownEntities().filter(e=>MOBILE.has(e.kind)&&e.kind!=="worker"));
  else if(key==="h")cameraHome(true);
  else if(key==="m")setCommand("move");
  else if(key==="g")setCommand("gather");
  else if(key==="a")setCommand("attack");
  else if(key==="s")performAction("stop");
  else if(key==="b")setCommand("build","barracks");
  else if(key==="t")setCommand("build","tower");
  else if(key==="+"||key==="=")zoomBy(.2);
  else if(key==="-")zoomBy(-.2);
});
window.addEventListener("keyup",(event)=>keys.delete(event.key.toLowerCase()));
window.addEventListener("blur",()=>{keys.clear();drag=null;});
window.addEventListener("resize",resize);
if(typeof ResizeObserver!=="undefined")new ResizeObserver(resize).observe($("battlefield-wrap"));
document.addEventListener("visibilitychange",()=>{
  keys.clear();lastFrame=performance.now();
  if(!document.hidden&&mode==="online"&&!finishedShown)schedulePoll(0);
});

function frame(now) {
  const elapsed=Math.min(1000,Math.max(0,now-lastFrame));
  lastFrame=now;
  if(mode==="practice"&&localMatch&&!finishedShown){
    localAccumulator+=elapsed;
    const ticks=Math.min(100,Math.floor(localAccumulator/(1000/HZ)));
    if(ticks>0){
      localAccumulator-=ticks*(1000/HZ);
      try{step(localMatch,ticks);applySnapshot(snapshotFor(localMatch,playerId));}
      catch(error){$("boot-error").textContent="The simulation stopped: "+error.message;$("boot-error").hidden=false;finishedShown=true;}
    }
  }
  if(view&&!$("game").hidden){
    const speed=elapsed*.45/camera.zoom;
    if(keys.has("arrowleft"))camera.x-=speed;
    if(keys.has("arrowright"))camera.x+=speed;
    if(keys.has("arrowup"))camera.y-=speed;
    if(keys.has("arrowdown"))camera.y+=speed;
    camera.x=clamp(camera.x,0,W);camera.y=clamp(camera.y,0,H);
    renderWorld(now);
    if(now-hudAt>100){updateHUD();hudAt=now;}
  }
  requestAnimationFrame(frame);
}
syncAgentPreference();
drawPreview();
const saved=storedRoom();
if(saved){$("resume-room").hidden=false;$("resume-room").textContent="Resume room "+saved+" →";resumeRoom(saved);}
requestAnimationFrame(frame);
