import { handleAccountRequest } from "./accounts.js";

const MAX_PLAYERS = 100;
const MAX_MESSAGE_LENGTH = 4096;
const WORLD = { minX: 24, maxX: 2376, minY: 24, maxY: 1776 };

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" }
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/")) return handleAccountRequest(request, env, url);
    if (url.pathname === "/" || url.pathname === "/health") {
      return json({
        service: "Animal Simulator.io Multiplayer",
        status: "online",
        websocket: "/room/<roomId>",
        protocol: 1,
        maxPlayers: MAX_PLAYERS,
        capacityScope: "per-room",
        features: ["shared-world", "player-sync", "player-identity", "reconnect", "player-combat", "room-capacity-limit"]
      });
    }

    const match = url.pathname.match(/^\/room\/([a-zA-Z0-9_-]{1,48})$/);
    if (!match) return json({ error: "Use /room/<roomId>" }, 404);
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return json({ error: "WebSocket upgrade required" }, 426);
    }

    const id = env.ROOM.idFromName(match[1]);
    return env.ROOM.get(id).fetch(request);
  }
};

export class RoomDO {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.sessions = new Map();
    this.broadcastTimer = null;
    this.availableFood = new Set(Array.from({ length: 48 }, (_, i) => `food_${i}`));
    this.spawnedFoods = new Map();
    this.foodRespawnSeq = 0;
    const loadFoodState = async () => {
      if (!this.state.storage?.get) return;
      const saved = await this.state.storage.get("shared-food-state");
      if (saved && Array.isArray(saved.available)) {
        this.availableFood = new Set(saved.available.filter(v => typeof v === "string" && /^food_[a-zA-Z0-9_-]{1,40}$/.test(v)));
        this.spawnedFoods = new Map(
          (Array.isArray(saved.spawned) ? saved.spawned : [])
            .filter(food => food && typeof food.id === "string" && this.availableFood.has(food.id))
            .map(food => [food.id, food])
        );
        this.foodRespawnSeq = Number.isInteger(saved.seq) && saved.seq >= 0 ? saved.seq : 0;
      } else {
        await this.persistFoodState();
      }
    };
    this.storageReady = typeof this.state.blockConcurrencyWhile === "function"
      ? this.state.blockConcurrencyWhile(loadFoodState)
      : loadFoodState();
  }

  async fetch(request) {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return json({ error: "WebSocket upgrade required" }, 426);
    }

    const sockets = [...this.sessions.keys()].filter(ws => ws.readyState === WebSocket.OPEN);
    if (sockets.length >= MAX_PLAYERS) return json({ error: "Room is full" }, 503);

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    server.accept();
    this.sessions.set(server, {
      id: crypto.randomUUID(),
      name: "Jogador",
      animal: "rat",
      x: 1200,
      y: 900,
      angle: 0,
      skin: "natural",
      hp: 100,
      maxHp: 100,
      damage: 18,
      defense: 3,
      joined: false,
      active: false,
      moving: false,
      lastSeen: Date.now(),
      lastStateAt: 0,
      lastAttackAt: 0,
      lastCombatAt: 0,
      invulnerableUntil: 0,
      attackingUntil: 0,
      lastHitBy: ""
    });

    server.addEventListener("message", event => this.onMessage(server, event.data));
    server.addEventListener("close", () => this.onClose(server));
    server.addEventListener("error", () => this.onClose(server));
    return new Response(null, { status: 101, webSocket: client });
  }

  async onMessage(ws, raw) {
    await this.storageReady;
    const session = this.sessions.get(ws);
    if (!session) return;
    if (typeof raw !== "string" || raw.length > MAX_MESSAGE_LENGTH) {
      this.send(ws, { type: "error", message: "Invalid message" });
      return;
    }

    let message;
    try { message = JSON.parse(raw); }
    catch {
      this.send(ws, { type: "error", message: "Invalid JSON" });
      return;
    }
    if (!message || typeof message !== "object" || Array.isArray(message)) {
      this.send(ws, { type: "error", message: "Invalid message format" });
      return;
    }

    const now = Date.now();
    session.lastSeen = now;

    if (message.type === "join") {
      if (session.joined) return;
      if (message.protocol !== 1 || message.animal !== "rat") {
        this.send(ws, { type: "error", message: "Unsupported protocol or animal" });
        ws.close(1008, "Unsupported protocol");
        return;
      }
      session.name = cleanText(message.name, 20) || "Jogador";
      session.animal = "rat";
      session.joined = true;
      this.send(ws, { type: "welcome", playerId: session.id, protocol: 1, maxPlayers: MAX_PLAYERS });
      this.scheduleBroadcast();
      return;
    }

    if (!session.joined) {
      this.send(ws, { type: "error", message: "Send join first" });
      return;
    }

    if (message.type === "ping") {
      this.send(ws, { type: "pong", time: now });
      return;
    }

    if (message.type === "world-sync") {
      this.send(ws, {
        type: "world-state",
        available: [...this.availableFood],
        spawned: [...this.spawnedFoods.values()]
      });
      return;
    }

    if (message.type === "foodCollect") {
      if (!session.active || session.hp <= 0) return;
      const foodId = cleanText(message.foodId, 48);
      const foodX = finiteNumber(message.x);
      const foodY = finiteNumber(message.y);
      const kinds = ["berry", "seed", "mushroom", "acorn", "fruit", "insect"];
      const suppliedKind = kinds.includes(message.kind) ? message.kind : "berry";
      if (!foodId || !this.availableFood.has(foodId) || foodX === null || foodY === null ||
          foodX < 65 || foodX > 2335 || foodY < 65 || foodY > 1735 ||
          Math.hypot(session.x - foodX, session.y - foodY) > 58) {
        this.send(ws, { type: "food-reject", foodId });
        return;
      }

      const existing = this.spawnedFoods.get(foodId);
      const collectedKind = existing?.kind || suppliedKind;
      this.availableFood.delete(foodId);
      this.spawnedFoods.delete(foodId);

      const nextFood = this.createRespawnFood();
      this.availableFood.add(nextFood.id);
      this.spawnedFoods.set(nextFood.id, nextFood);
      await this.persistFoodState();

      const update = {
        type: "food-update",
        removeId: foodId,
        food: nextFood,
        collectorId: session.id,
        kind: collectedKind
      };
      for (const [client, player] of this.sessions) {
        if (player.joined && client.readyState === WebSocket.OPEN) this.send(client, update);
      }
      return;
    }

    if (message.type === "profile") {
      session.name = cleanText(message.name, 20) || "Jogador";
      this.scheduleBroadcast();
      return;
    }

    if (message.type === "leave") {
      try { ws.close(1000, "Player left"); } catch {}
      this.onClose(ws);
      return;
    }

    if (message.type === "idle") {
      session.active = false;
      session.moving = false;
      this.scheduleBroadcast();
      return;
    }

    if (message.type === "respawn") {
      session.x = clampNumber(finiteNumber(message.x) ?? 1200, WORLD.minX, WORLD.maxX);
      session.y = clampNumber(finiteNumber(message.y) ?? 900, WORLD.minY, WORLD.maxY);
      session.angle = 0;
      session.hp = 100;
      session.maxHp = 100;
      session.active = true;
      session.moving = false;
      session.invulnerableUntil = now + 1200;
      session.lastCombatAt = now;
      session.lastSeen = now;
      this.scheduleBroadcast();
      return;
    }

    if (message.type === "state") {
      const x = finiteNumber(message.x);
      const y = finiteNumber(message.y);
      const angle = finiteNumber(message.angle);
      if (x === null || y === null || angle === null) {
        this.send(ws, { type: "error", message: "Invalid player state" });
        return;
      }
      if (now - session.lastStateAt < 40) return;
      session.lastStateAt = now;
      session.active = true;
      session.x = clampNumber(x, WORLD.minX, WORLD.maxX);
      session.y = clampNumber(y, WORLD.minY, WORLD.maxY);
      session.angle = wrapAngle(angle);
      session.skin = cleanText(message.skin, 32) || "natural";
      session.moving = message.moving === true;
      session.damage = clampNumber(finiteNumber(message.damage) ?? session.damage, 6, 26);
      session.defense = clampNumber(finiteNumber(message.defense) ?? session.defense, 0, 10);

      // Local health can fall due to hunger, thirst or environmental damage.
      // Ignore delayed health packets that would undo a recent combat hit.
      const reportedHp = finiteNumber(message.hp);
      if (reportedHp !== null) {
        const hp = clampNumber(reportedHp, 0, 100);
        if (hp <= session.hp || now - session.lastCombatAt > 1000) session.hp = hp;
      }
      this.scheduleBroadcast();
      return;
    }

    if (message.type === "attack") {
      if (!session.active || session.hp <= 0 || now - session.lastAttackAt < 520) return;
      const angle = finiteNumber(message.angle);
      if (angle === null) return;
      session.angle = wrapAngle(angle);
      session.lastAttackAt = now;
      session.attackingUntil = now + 230;

      let target = null;
      let bestDistance = Infinity;
      for (const [candidateWs, candidate] of this.sessions) {
        if (candidateWs === ws || !candidate.joined || !candidate.active || candidate.hp <= 0) continue;
        if (now < candidate.invulnerableUntil) continue;
        const dx = candidate.x - session.x;
        const dy = candidate.y - session.y;
        const distance = Math.hypot(dx, dy);
        if (distance > 68 || distance >= bestDistance) continue;
        const direction = Math.atan2(dy, dx);
        if (Math.abs(angleDifference(direction, session.angle)) > 0.9) continue;
        bestDistance = distance;
        target = { ws: candidateWs, session: candidate };
      }

      if (target) {
        const damage = Math.max(4, Math.round(session.damage - target.session.defense * 0.7));
        target.session.hp = Math.max(0, target.session.hp - damage);
        target.session.invulnerableUntil = now + 520;
        target.session.lastCombatAt = now;
        target.session.lastHitBy = session.name;
        this.send(ws, {
          type: "combat", result: "hit", attackerId: session.id,
          targetId: target.session.id, targetName: target.session.name, damage,
          targetHp: target.session.hp
        });
        this.send(target.ws, {
          type: "combat", result: "taken", attackerId: session.id,
          attackerName: session.name, targetId: target.session.id, damage,
          targetHp: target.session.hp
        });
      }
      this.scheduleBroadcast();
      return;
    }

    this.send(ws, { type: "error", message: "Unknown message type" });
  }

  async persistFoodState() {
    if (!this.state.storage?.put) return;
    await this.state.storage.put("shared-food-state", {
      available: [...this.availableFood],
      spawned: [...this.spawnedFoods.values()],
      seq: this.foodRespawnSeq
    });
  }

  createRespawnFood() {
    const seq = this.foodRespawnSeq++;
    let state = (0x414c494f ^ Math.imul(seq + 1, 0x9e3779b9)) >>> 0;
    const random = () => {
      state = (state + 0x6D2B79F5) | 0;
      let t = state;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const kinds = ["berry", "seed", "mushroom", "acorn", "fruit", "insect"];
    const weights = [23, 22, 18, 16, 13, 8];
    let x = 1200;
    let y = 900;
    for (let attempt = 0; attempt < 80; attempt++) {
      x = 65 + random() * 2270;
      y = 65 + random() * 1450;
      const inLakeA = ((x - 430) / 190) ** 2 + ((y - 1050) / 145) ** 2 < 1.18;
      const inLakeB = ((x - 1810) / 170) ** 2 + ((y - 1010) / 128) ** 2 < 1.18;
      const coastY = 1575 + 43 * Math.sin(x / 190) + 22 * Math.sin(x / 83);
      const nearOcean = y > coastY - 78;
      let nearRiver = false;
      const curves = [
        [[0, 420], [480, 250], [630, 820], [1050, 520]],
        [[1050, 520], [1400, 300], [1700, 820], [2400, 420]]
      ];
      for (const curve of curves) {
        let previous = null;
        for (let i = 0; i <= 36; i++) {
          const t = i / 36, u = 1 - t;
          const px = u*u*u*curve[0][0] + 3*u*u*t*curve[1][0] + 3*u*t*t*curve[2][0] + t*t*t*curve[3][0];
          const py = u*u*u*curve[0][1] + 3*u*u*t*curve[1][1] + 3*u*t*t*curve[2][1] + t*t*t*curve[3][1];
          if (previous && pointSegmentDistance(x, y, previous, { x: px, y: py }) < 88) nearRiver = true;
          previous = { x: px, y: py };
        }
      }
      if (!inLakeA && !inLakeB && !nearOcean && !nearRiver) break;
    }
    let roll = random() * weights.reduce((sum, value) => sum + value, 0);
    let kind = "berry";
    for (let i = 0; i < kinds.length; i++) {
      roll -= weights[i];
      if (roll <= 0) { kind = kinds[i]; break; }
    }
    return {
      id: `food_r${seq}`,
      x,
      y,
      r: kind === "fruit" ? 15 : kind === "mushroom" ? 13 : 10 + random() * 3,
      kind,
      phase: random() * Math.PI * 2
    };
  }

  scheduleBroadcast() {
    if (this.broadcastTimer !== null) return;
    this.broadcastTimer = setTimeout(() => {
      this.broadcastTimer = null;
      this.broadcast();
    }, 40);
  }

  onClose(ws) {
    const session = this.sessions.get(ws);
    if (!session) return;
    this.sessions.delete(ws);
    if (session.joined) this.scheduleBroadcast();
  }

  broadcast() {
    const now = Date.now();
    const players = [];
    for (const [ws, session] of this.sessions) {
      if (ws.readyState !== WebSocket.OPEN || now - session.lastSeen > 35000) {
        this.sessions.delete(ws);
        try { ws.close(1001, "Connection timed out"); } catch {}
        continue;
      }
      if (session.joined && session.active) {
        players.push({
          id: session.id,
          name: session.name,
          x: session.x,
          y: session.y,
          angle: session.angle,
          animal: session.animal,
          skin: session.skin,
          hp: session.hp,
          maxHp: session.maxHp,
          attacking: now < session.attackingUntil,
          lastHitBy: session.lastHitBy
        });
      }
    }

    const payload = JSON.stringify({ type: "players", players, serverTime: now });
    for (const [ws, session] of this.sessions) {
      if (session.joined && ws.readyState === WebSocket.OPEN) {
        try { ws.send(payload); }
        catch { this.onClose(ws); }
      }
    }
  }

  send(ws, payload) {
    if (ws.readyState === WebSocket.OPEN) {
      try { ws.send(JSON.stringify(payload)); }
      catch { this.onClose(ws); }
    }
  }
}

function pointSegmentDistance(px, py, a, b) {
  const dx = b.x - a.x, dy = b.y - a.y;
  const len = dx * dx + dy * dy;
  const t = len ? Math.max(0, Math.min(1, ((px - a.x) * dx + (py - a.y) * dy) / len)) : 0;
  return Math.hypot(px - (a.x + t * dx), py - (a.y + t * dy));
}
function finiteNumber(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
function clampNumber(value, min, max) {
  return Math.max(min, Math.min(max, value));
}
function wrapAngle(value) {
  let angle = value;
  while (angle > Math.PI) angle -= Math.PI * 2;
  while (angle < -Math.PI) angle += Math.PI * 2;
  return angle;
}
function angleDifference(a, b) {
  return wrapAngle(a - b);
}
function cleanText(value, maxLength) {
  return typeof value === "string"
    ? value.replace(/[<>\u0000-\u001f]/g, "").trim().slice(0, maxLength)
    : "";
}
