export interface EnsureUserInput {
  id: string;
  email?: string;
  name?: string;
  first_name?: string;
  last_name?: string;
}

export interface UserProfile {
  id: string;
  email: string;
  name: string | null;
  first_name: string | null;
  last_name: string | null;
  description: string | null;
}

export interface UpdateMyProfileInput {
  first_name?: string;
  last_name?: string;
  description?: string | null;
}

export function composeDisplayName(
  firstName?: string | null,
  lastName?: string | null,
): string | null {
  const composed = [firstName?.trim(), lastName?.trim()]
    .filter((part): part is string => Boolean(part && part.length > 0))
    .join(" ");
  return composed.length > 0 ? composed : null;
}

function placeholderEmail(userId: string): string {
  return `${userId}@users.internal`;
}

/**
 * Upserts a D1 user row using the Supabase JWT `sub` as `users.id`.
 * Call before any write that references `user_id` to satisfy FK constraints.
 * When first/last names are provided, also refreshes denormalized `name`.
 */
export async function ensureUser(
  db: D1Database,
  input: EnsureUserInput,
): Promise<void> {
  const id = input.id.trim();
  if (!id) {
    throw new Error("user id is required");
  }

  const email = input.email?.trim();
  const firstName = input.first_name?.trim() || null;
  const lastName = input.last_name?.trim() || null;
  const composed = composeDisplayName(firstName, lastName);
  const name = composed ?? input.name?.trim() ?? null;
  const insertEmail = email ?? placeholderEmail(id);
  const updateEmail = email ? 1 : 0;

  await db
    .prepare(
      `INSERT INTO users (id, email, name, first_name, last_name)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         email = CASE WHEN ? = 1 THEN excluded.email ELSE users.email END,
         first_name = COALESCE(excluded.first_name, users.first_name),
         last_name = COALESCE(excluded.last_name, users.last_name),
         name = COALESCE(
           NULLIF(
             TRIM(
               COALESCE(excluded.first_name, users.first_name, '') || ' ' ||
               COALESCE(excluded.last_name, users.last_name, '')
             ),
             ''
           ),
           excluded.name,
           users.name
         )`,
    )
    .bind(id, insertEmail, name, firstName, lastName, updateEmail)
    .run();
}

export async function getUserProfile(
  db: D1Database,
  userId: string,
): Promise<UserProfile | null> {
  return db
    .prepare(
      `SELECT id, email, name, first_name, last_name, description
       FROM users WHERE id = ?`,
    )
    .bind(userId)
    .first<UserProfile>();
}

/**
 * Updates the authenticated user's profile fields and recomputes `name`.
 */
export async function updateMyProfile(
  db: D1Database,
  userId: string,
  input: UpdateMyProfileInput,
): Promise<UserProfile> {
  const existing = await getUserProfile(db, userId);
  if (!existing) {
    throw new Error("User not found");
  }

  const firstName =
    input.first_name !== undefined
      ? input.first_name.trim() || null
      : existing.first_name;
  const lastName =
    input.last_name !== undefined
      ? input.last_name.trim() || null
      : existing.last_name;
  const description =
    input.description !== undefined
      ? input.description === null
        ? null
        : input.description.trim() || null
      : existing.description;
  const name = composeDisplayName(firstName, lastName);

  await db
    .prepare(
      `UPDATE users
       SET first_name = ?, last_name = ?, description = ?, name = ?
       WHERE id = ?`,
    )
    .bind(firstName, lastName, description, name, userId)
    .run();

  return {
    id: userId,
    email: existing.email,
    name,
    first_name: firstName,
    last_name: lastName,
    description,
  };
}

/** True when the user has at least a first or last name in D1. */
export function hasDisplayName(profile: UserProfile): boolean {
  return Boolean(composeDisplayName(profile.first_name, profile.last_name));
}

export interface ProfileClass {
  id: string;
  course_designation: string | null;
  subject_code: string | null;
  course_id: string | null;
  enrollment_class_number: number | null;
}

export interface PublicUserProfile {
  id: string;
  first_name: string | null;
  last_name: string | null;
  full_name: string;
  email: string;
  description: string | null;
  classes: ProfileClass[];
  shared_classes: ProfileClass[];
  is_self: boolean;
  has_avatar: boolean;
}

/** True when viewer and other user share at least one room. */
export async function usersShareRoom(
  db: D1Database,
  viewerId: string,
  otherUserId: string,
): Promise<boolean> {
  const row = await db
    .prepare(
      `SELECT 1 AS ok
       FROM room_members a
       JOIN room_members b ON a.room_id = b.room_id
       WHERE a.user_id = ? AND b.user_id = ?
       LIMIT 1`,
    )
    .bind(viewerId, otherUserId)
    .first<{ ok: number }>();
  return Boolean(row);
}

async function listSectionClassesForUser(
  db: D1Database,
  userId: string,
): Promise<ProfileClass[]> {
  const { results } = await db
    .prepare(
      `SELECT
         r.id,
         r.course_designation,
         r.subject_code,
         r.course_id,
         r.enrollment_class_number
       FROM rooms r
       JOIN room_members rm ON rm.room_id = r.id
       WHERE rm.user_id = ?
         AND r.enrollment_class_number IS NOT NULL
       ORDER BY r.course_designation`,
    )
    .bind(userId)
    .all<ProfileClass>();
  return results;
}

async function listSharedSectionClasses(
  db: D1Database,
  viewerId: string,
  profileUserId: string,
): Promise<ProfileClass[]> {
  const { results } = await db
    .prepare(
      `SELECT r.id, r.course_designation, r.subject_code, r.course_id,
              r.enrollment_class_number
       FROM rooms r
       JOIN room_members a ON a.room_id = r.id AND a.user_id = ?
       JOIN room_members b ON b.room_id = r.id AND b.user_id = ?
       WHERE r.enrollment_class_number IS NOT NULL
       ORDER BY r.course_designation`,
    )
    .bind(viewerId, profileUserId)
    .all<ProfileClass>();
  return results;
}

export type GetPublicProfileResult =
  | { ok: true; profile: PublicUserProfile }
  | { ok: false; status: 403 | 404; error: string };

/**
 * Profile visible to self always; to others only when they share ≥1 room.
 * `classes` = all section rooms for the profile user.
 * `shared_classes` = intersection with viewer (empty for self).
 */
export async function getPublicProfile(
  db: D1Database,
  viewerId: string,
  profileUserId: string,
): Promise<GetPublicProfileResult> {
  const user = await db
    .prepare(
      `SELECT id, email, name, first_name, last_name, description,
              CASE WHEN avatar_key IS NOT NULL THEN 1 ELSE 0 END AS has_avatar
       FROM users WHERE id = ?`,
    )
    .bind(profileUserId)
    .first<{
      id: string;
      email: string;
      name: string | null;
      first_name: string | null;
      last_name: string | null;
      description: string | null;
      has_avatar: number;
    }>();

  if (!user) {
    return { ok: false, status: 404, error: "User not found" };
  }

  const isSelf = viewerId === profileUserId;
  if (!isSelf) {
    const allowed = await usersShareRoom(db, viewerId, profileUserId);
    if (!allowed) {
      return { ok: false, status: 403, error: "Forbidden" };
    }
  }

  const classes = await listSectionClassesForUser(db, profileUserId);
  const shared_classes = isSelf
    ? []
    : await listSharedSectionClasses(db, viewerId, profileUserId);

  const full_name =
    composeDisplayName(user.first_name, user.last_name) ??
    user.name?.trim() ??
    user.email;

  return {
    ok: true,
    profile: {
      id: user.id,
      first_name: user.first_name,
      last_name: user.last_name,
      full_name,
      email: user.email,
      description: user.description,
      classes,
      shared_classes,
      is_self: isSelf,
      has_avatar: user.has_avatar === 1,
    },
  };
}
