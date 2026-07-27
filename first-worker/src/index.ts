import { Hono } from "hono";
import type { Env } from "./env";
import { requireAuth, requireSelf, type AuthUser } from "./middleware/auth";
import { assertRoomMember } from "./middleware/room-auth";
import { strictCors } from "./middleware/cors";
import { globalRateLimit } from "./middleware/rate-limit";
import { securityObservability } from "./middleware/security-observability";
import { broadcastRoomMessage } from "./lib/notify-chat-room";
import {
  validateDescription,
  validateMessageText,
  validatePersonName,
} from "./lib/validation";
import { adminRoutes, classesRoutes } from "./routes/classes";
import { profilePhotoRoutes } from "./routes/profile-photos";
import { roomsRoutes } from "./routes/rooms";
import { routesRoutes } from "./routes/routes";
import { runClassSync } from "./services/class-sync";
import { createMessage, getRoomMessages } from "./services/message-service";
import { logProfilePhotoUsage } from "./services/profile-photo-service";
import {
  ensureUser,
  getPublicProfile,
  getUserProfile,
  updateMyProfile,
} from "./services/users";

export type { Env } from "./env";
import { ChatRoom } from "./durable-objects/ChatRoom";
export { ChatRoom };

// ─── Hono app ─────────────────────────────────────────────────────────────────
const app = new Hono<{ Bindings: Env; Variables: { user: AuthUser } }>();

app.use("*", strictCors());
app.use("*", globalRateLimit);
app.use("*", securityObservability);

// Health check
app.get("/", (c) => c.json({ status: "ok" }));

// ─── Auth (login/signup live in the app via Supabase client) ─────────────────
const auth = app.basePath("/auth");

/** Confirms the Bearer token is valid; use from the app after login. */
auth.get("/me", requireAuth, (c) => c.json({ user: c.get("user") }));

// ─── User routes (protected) ──────────────────────────────────────────────────
// Profile photo routes first so /me/photo and /:id/photo bind before /:id.
app.route("/users", profilePhotoRoutes);

const users = app.basePath("/users");
users.use(requireAuth);

/** Own profile from D1 (syncs signup metadata via ensureUser). */
users.get("/me", async (c) => {
  const user = c.get("user");
  await ensureUser(c.env.DB, {
    id: user.sub,
    email: user.email,
    first_name: user.first_name,
    last_name: user.last_name,
  });

  const profile = await getUserProfile(c.env.DB, user.sub);
  if (!profile) {
    return c.json({ error: "User not found" }, 404);
  }
  return c.json(profile);
});

/** Update own first/last name and bio; recomputes denormalized `name`. */
users.patch("/me", async (c) => {
  const user = c.get("user");
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "Invalid JSON body" }, 400);
  }

  if (!body || typeof body !== "object") {
    return c.json({ error: "Invalid JSON body" }, 400);
  }

  const raw = body as Record<string, unknown>;
  const firstResult = validatePersonName(raw.first_name, "first_name");
  if (!firstResult.ok) {
    return c.json({ error: firstResult.error }, 400);
  }
  const lastResult = validatePersonName(raw.last_name, "last_name");
  if (!lastResult.ok) {
    return c.json({ error: lastResult.error }, 400);
  }
  const descriptionResult = validateDescription(raw.description);
  if (!descriptionResult.ok) {
    return c.json({ error: descriptionResult.error }, 400);
  }

  if (
    firstResult.value === undefined &&
    lastResult.value === undefined &&
    descriptionResult.value === undefined
  ) {
    return c.json(
      { error: "At least one of first_name, last_name, or description is required" },
      400,
    );
  }

  await ensureUser(c.env.DB, {
    id: user.sub,
    email: user.email,
    first_name: user.first_name,
    last_name: user.last_name,
  });

  try {
    const profile = await updateMyProfile(c.env.DB, user.sub, {
      first_name: firstResult.value,
      last_name: lastResult.value,
      description: descriptionResult.value,
    });
    return c.json(profile);
  } catch (err) {
    if (err instanceof Error && err.message === "User not found") {
      return c.json({ error: "User not found" }, 404);
    }
    throw err;
  }
});

/**
 * Co-member gated profile: own profile always; others only if they share ≥1 room.
 * Returns classes (all their section rooms) and shared_classes (intersection).
 */
users.get("/:id/profile", async (c) => {
  const profileUserId = c.req.param("id");
  const viewerId = c.get("user").sub;
  const result = await getPublicProfile(c.env.DB, viewerId, profileUserId);
  if (!result.ok) {
    return c.json({ error: result.error }, result.status);
  }
  return c.json(result.profile);
});

users.get("/:id", requireSelf, async (c) => {
  const id = c.req.param("id");
  const user = await c.env.DB.prepare("SELECT * FROM users WHERE id = ?")
    .bind(id)
    .first();
  return c.json(user ?? { error: "User not found" });
});

// ─── Messages routes (protected) ───────────────────────────────────────────────
const messages = app.basePath("/messages");
messages.use(requireAuth);

messages.get("/:roomId", async (c) => {
  const roomId = c.req.param("roomId");
  const denied = await assertRoomMember(c, roomId);
  if (denied) return denied;

  const user = c.get("user");
  const results = await getRoomMessages(c.env.DB, roomId, user.sub);
  return c.json(results);
});

messages.post("/", async (c) => {
  const { roomId, text } = await c.req.json<{ roomId?: string; text?: string }>();
  if (!roomId) {
    return c.json({ error: "roomId is required" }, 400);
  }
  const textResult = validateMessageText(text);
  if (!textResult.ok) {
    return c.json({ error: textResult.error }, 400);
  }

  const denied = await assertRoomMember(c, roomId);
  if (denied) return denied;

  const user = c.get("user");
  const message = await createMessage(
    c.env.DB,
    {
      id: user.sub,
      email: user.email,
      first_name: user.first_name,
      last_name: user.last_name,
    },
    roomId,
    textResult.value,
  );

  c.executionCtx.waitUntil(
    broadcastRoomMessage(c.env, roomId, message).catch((err) => {
      console.error("Failed to broadcast message to ChatRoom", err);
    }),
  );

  return c.json(message);
});

// ─── Chat (Durable Object) routes (protected) ─────────────────────────────────
const chat = app.basePath("/chat");
chat.use(requireAuth);

chat.get("/:roomId", async (c) => {
  const roomId = c.req.param("roomId");
  const denied = await assertRoomMember(c, roomId);
  if (denied) return denied;

  const stub = c.env.CHAT_ROOM.get(c.env.CHAT_ROOM.idFromName(roomId));
  return stub.fetch(c.req.raw);
});

// ─── Rooms routes (protected) ─────────────────────────────────────────────────
app.route("/rooms", roomsRoutes);

// ─── Classes routes (protected) ───────────────────────────────────────────────
app.route("/classes", classesRoutes);
app.route("/admin", adminRoutes);

// ─── Campus walking routes (protected; OpenRouteService + KV cache) ───────────
app.route("/routes", routesRoutes);

// ─── Export ───────────────────────────────────────────────────────────────────
export default {
  fetch: app.fetch,
  scheduled: async (_event: ScheduledEvent, env: Env, ctx: ExecutionContext) => {
    ctx.waitUntil(runClassSync(env));
    ctx.waitUntil(
      logProfilePhotoUsage(env).catch((error) => {
        console.error("Failed to collect profile photo storage usage", error);
      }),
    );
  },
};
