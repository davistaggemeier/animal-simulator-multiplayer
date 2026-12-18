import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

const httpBase = (process.env.WORKER_HTTP_URL || "https://animal-simulator-multiplayer.davistaggemeier82.workers.dev").replace(/\/$/, "");
const wsBase = (process.env.WORKER_WS_URL || httpBase.replace(/^https:/, "wss:").replace(/^http:/, "ws:")).replace(/\/$/, "");
const playerCount = Number(process.env.PLAYERS || 100);
const holdMs = Number(process.env.HOLD_MS || 15000);
const healthWaitMs = Number(process.env.HEALTH_WAIT_MS || 180000);
const updateEveryMs = 100;

if (!Number.isInteger(playerCount) || ![50, 100, 200].includes(playerCount)) {
  throw new Error("PLAYERS must be 50, 100, or 200.");
}
if (!Number.isFinite(holdMs) || holdMs < 5000 || holdMs > 60000) {
  throw new Error("HOLD_MS must be between 5000 and 60000.");
}

async function waitForExpectedDeployment() {
  const deadline = Date.now() + healthWaitMs;
  let lastStatus = "health endpoint not reached";

  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${httpBase}/health`, { signal: AbortSignal.timeout(7000) });
      if (!response.ok) {
        lastStatus = `HTTP ${response.status}`;
      } else {
        const data = await response.json();
        lastStatus = `status=${data.status}, maxPlayers=${data.maxPlayers ?? "not advertised"}`;
        if (data.status === "online" && data.maxPlayers === playerCount) return data;
      }
    } catch (error) {
      lastStatus = error instanceof Error ? error.message : String(error);
    }
    await delay(5000);
  }

  throw new Error(`Worker did not advertise maxPlayers=${playerCount} within ${healthWaitMs}ms. Last response: ${lastStatus}`);
}

function connectClient(index, roomId) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(`${wsBase}/room/${roomId}`);
    const client = { index, socket, snapshots: 0, receivedMessages: 0, lastPlayerCount: 0 };
    let settled = false;

    const timeout = setTimeout(() => finish(new Error(`Client ${index + 1}: handshake timeout`)), 12000);

    function finish(error) {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (error) {
        try { socket.close(); } catch {}
        reject(error);
      } else {
        resolve(client);
      }
    }

    socket.addEventListener("open", () => {
      try {
        socket.send(JSON.stringify({
          type: "join",
          protocol: 1,
          name: `LoadTest-${index + 1}`,
          animal: "rat"
        }));
      } catch (error) {
        finish(error);
      }
    });

    socket.addEventListener("message", event => {
      let message;
      try { message = JSON.parse(String(event.data)); }
      catch { return; }

      client.receivedMessages++;
      if (message.type === "welcome") {
        client.maxPlayers = message.maxPlayers;
        finish();
      } else if (message.type === "error" && !settled) {
        finish(new Error(`Client ${index + 1}: server rejected join: ${message.message || "unknown error"}`));
      } else if (message.type === "players") {
        client.snapshots++;
        client.lastPlayerCount = Array.isArray(message.players) ? message.players.length : 0;
      }
    });

    socket.addEventListener("error", () => {
      if (!settled) finish(new Error(`Client ${index + 1}: WebSocket connection failed`));
    });

    socket.addEventListener("close", event => {
      if (!settled) finish(new Error(`Client ${index + 1}: closed before welcome (code ${event.code})`));
    });
  });
}

function sendState(client) {
  if (client.socket.readyState !== WebSocket.OPEN) return;
  const i = client.index;
  client.socket.send(JSON.stringify({
    type: "state",
    x: 100 + (i * 37) % 2200,
    y: 100 + (i * 41) % 1500,
    angle: (i % 6) * 0.3,
    moving: true,
    skin: "natural",
    damage: 18,
    defense: 3,
    hp: 100
  }));
}

function closeClients(clients) {
  for (const client of clients) {
    try {
      if (client.socket.readyState === WebSocket.OPEN || client.socket.readyState === WebSocket.CONNECTING) {
        client.socket.close(1000, "capacity test finished");
      }
    } catch {}
  }
}

const health = await waitForExpectedDeployment();
const roomId = `capacity-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
const startedAt = Date.now();
let clients = [];

try {
  const results = await Promise.allSettled(
    Array.from({ length: playerCount }, (_, index) => connectClient(index, roomId))
  );
  clients = results.filter(result => result.status === "fulfilled").map(result => result.value);
  const failures = results.filter(result => result.status === "rejected").map(result => String(result.reason));

  if (clients.length !== playerCount) {
    throw new Error(`Only ${clients.length}/${playerCount} players connected. ${failures.slice(0, 5).join(" | ")}`);
  }

  if (clients.some(client => client.maxPlayers !== playerCount)) {
    throw new Error("The welcome packet did not advertise the expected room capacity.");
  }

  // Verify that the next connection is rejected after the room reaches capacity.
  let extraWasRejected = false;
  try {
    const extra = await connectClient(playerCount, roomId);
    closeClients([extra]);
    throw new Error("Server accepted one player beyond the advertised room capacity.");
  } catch (error) {
    if (String(error).includes("accepted one player beyond")) throw error;
    extraWasRejected = true;
  }

  const trafficTimer = setInterval(() => {
    for (const client of clients) sendState(client);
  }, updateEveryMs);

  await delay(holdMs);
  clearInterval(trafficTimer);

  const disconnected = clients.filter(client => client.socket.readyState !== WebSocket.OPEN).length;
  const clientsWithoutSnapshots = clients.filter(client => client.snapshots === 0).length;
  const totalSnapshots = clients.reduce((sum, client) => sum + client.snapshots, 0);
  const minSnapshotsPerClient = Math.min(...clients.map(client => client.snapshots));

  if (disconnected > 0) throw new Error(`${disconnected} player connections dropped during the test.`);
  if (clientsWithoutSnapshots > 0) throw new Error(`${clientsWithoutSnapshots} players received no world snapshot.`);
  if (!extraWasRejected) throw new Error("The over-capacity connection was not rejected.");

  console.log(JSON.stringify({
    result: "PASS",
    roomId,
    capacityPerRoom: health.maxPlayers,
    connectedPlayers: clients.length,
    overCapacityConnectionRejected: extraWasRejected,
    holdMs: holdMs,
    stateUpdateIntervalMs: updateEveryMs,
    totalWorldSnapshots: totalSnapshots,
    minSnapshotsPerPlayer: minSnapshotsPerClient,
    elapsedMs: Date.now() - startedAt
  }, null, 2));
} finally {
  closeClients(clients);
}
