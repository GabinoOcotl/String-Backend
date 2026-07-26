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
