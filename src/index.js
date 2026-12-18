const MAX_PLAYERS = 64;
const MAX_MESSAGE_LENGTH = 4096;

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" }
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/" || url.pathname === "/health") {
      return json({
        service: "Animal Simulator.io Multiplayer",
        status: "online",
        websocket: "/room/<roomId>",
        protocol: 1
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
  }

  async fetch(request) {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return json({ error: "WebSocket upgrade required" }, 426);
    }

    const sockets = [...this.sessions.keys()].filter(ws => ws.readyState === WebSocket.OPEN);
    if (sockets.length >= MAX_PLAYERS) {
      return json({ error: "Room is full" },  roomFullStatus());
    }

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];

    server.accept();
    this.sessions.set(server, {
      id: crypto.randomUUID(),
      name: "Jogador",
      animal: "rat",
      x: 0,
      y: 0,
      angle: 0,
      skin: "default",
      joined: false
    });

    server.addEventListener("message", event => this.onMessage(server, event.data));
    server.addEventListener("close", () => this.onClose(server));
    server.addEventListener("error", () => this.onClose(server));

    return new Response(null, { status: 101, webSocket: client });
  }

  onMessage(ws, raw) {
    const session = this.sessions.get(ws);
    if (!session) return;

    if (typeof raw !== "string" || raw.length > MAX_MESSAGE_LENGTH) {
      this.send(ws, { type: "error", message: "Invalid message" });
      return;
    }

    let message;
    try {
      message = JSON.parse(raw);
    } catch {
      this.send(ws, { type: "error", message: "Invalid JSON" });
      return;
    }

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
      this.send(ws, { type: "welcome", playerId: session.id });
      this.broadcast();
      return;
    }

    if (message.type === "leave") {
      ws.close(1000, "Player left");
      this.onClose(ws);
      return;
    }

    if (message.type === "state") {
      if (!session.joined) {
        this.send(ws, { type: "error", message: "Send join first" });
        return;
      }

      const x = finiteNumber(message.x);
      const y = finiteNumber(message.y);
      const angle = finiteNumber(message.angle);
      if (x === null || y === null || angle === null) {
        this.send(ws, { type: "error", message: "Invalid player state" });
        return;
      }

      session.x = clamp(x, -100000, 100000);
      session.y = clamp(y, -100000, 100000);
      session.angle = clamp(angle, -Math.PI * 100, Math.PI * 100);
      session.skin = cleanText(message.skin, 32) || "default";
      this.broadcast();
      return;
    }

    this.send(ws, { type: "error", message: "Unknown message type" });
  }

  onClose(ws) {
    const session = this.sessions.get(ws);
    if (!session) return;
    this.sessions.delete(ws);
    if (session.joined) this.broadcast();
  }

  broadcast() {
    const players = [];
    for (const [ws, session] of this.sessions) {
      if (ws.readyState !== WebSocket.OPEN) {
        this.sessions.delete(ws);
        continue;
      }
      if (session.joined) {
        players.push({
          id: session.id,
          name: session.name,
          x: session.x,
          y: session.y,
          angle: session.angle,
          animal: session.animal,
          skin: session.skin
        });
      }
    }

    const payload = JSON.stringify({ type: "players", players });
    for (const [ws, session] of this.sessions) {
      if (session.joined && ws.readyState === WebSocket.OPEN) {
        try { ws.send(payload); } catch { this.onClose(ws); }
      }
    }
  }

  send(ws, payload) {
    if (ws.readyState === WebSocket.OPEN) {
      try { ws.send(JSON.stringify(payload)); } catch { this.onClose(ws); }
    }
  }
}

function roomFullStatus() { return  fullStatusCode; }
const fullStatusCode = 503;

function finiteNumber(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}
function cleanText(value, maxLength) {
  return typeof value === "string"
    ? value.replace(/[<>\u0000-\u001f]/g, "").trim().slice(0, maxLength)
    : "";
}
