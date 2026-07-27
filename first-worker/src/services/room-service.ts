import {
  validateCourseId,
  validateSubject,
  type ValidationResult,
} from "../lib/validation";
import { composeDisplayName, ensureUser } from "./users";

const MAX_COURSE_DESIGNATION_LENGTH = 200;

export interface JoinSectionRoomInput {
  subjectCode: string;
  courseId: string;
  enrollmentClassNumber: number;
  courseDesignation: string;
}

export interface JoinSectionRoomResult {
  roomId: string;
  name: string;
  joined: true;
}

export interface RoomThread {
  id: string;
  name: string;
  lastMessage: string | null;
  lastMessageAt: string | null;
  subjectCode: string;
  courseId: string;
  enrollmentClassNumber: number;
  courseDesignation: string;
}

export function sectionRoomId(
  subjectCode: string,
  courseId: string,
  enrollmentClassNumber: number,
): string {
  return `${subjectCode}-${courseId}-${enrollmentClassNumber}`;
}

export function validateJoinSectionRoomInput(
  body: Partial<JoinSectionRoomInput> & Record<string, unknown>,
): ValidationResult<JoinSectionRoomInput> {
  const subjectResult = validateSubject(String(body.subjectCode ?? ""));
  if (!subjectResult.ok) {
    return { ok: false, error: "subjectCode is required" };
  }

  const courseIdResult = validateCourseId(String(body.courseId ?? ""));
  if (!courseIdResult.ok) {
    return { ok: false, error: "courseId is required" };
  }

  const enrollmentClassNumber = body.enrollmentClassNumber;
  if (
    typeof enrollmentClassNumber !== "number" ||
    !Number.isInteger(enrollmentClassNumber) ||
    enrollmentClassNumber < 1
  ) {
    return {
      ok: false,
      error: "enrollmentClassNumber must be a positive integer",
    };
  }

  const courseDesignation = String(body.courseDesignation ?? "").trim();
  if (!courseDesignation) {
    return { ok: false, error: "courseDesignation is required" };
  }
  if (courseDesignation.length > MAX_COURSE_DESIGNATION_LENGTH) {
    return {
      ok: false,
      error: `courseDesignation must be at most ${MAX_COURSE_DESIGNATION_LENGTH} characters`,
    };
  }

  return {
    ok: true,
    value: {
      subjectCode: subjectResult.value,
      courseId: courseIdResult.value,
      enrollmentClassNumber,
      courseDesignation,
    },
  };
}

export async function joinSectionRoom(
  db: D1Database,
  termCode: string,
  user: {
    id: string;
    email?: string;
    first_name?: string;
    last_name?: string;
  },
  input: JoinSectionRoomInput,
): Promise<JoinSectionRoomResult> {
  await ensureUser(db, {
    id: user.id,
    email: user.email,
    first_name: user.first_name,
    last_name: user.last_name,
  });

  const roomId = sectionRoomId(
    input.subjectCode,
    input.courseId,
    input.enrollmentClassNumber,
  );
  const name = input.courseDesignation;

  await db
    .prepare(
      `INSERT OR IGNORE INTO rooms (
         id, name, term_code, subject_code, course_id,
         enrollment_class_number, course_designation
       ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      roomId,
      name,
      termCode,
      input.subjectCode,
      input.courseId,
      input.enrollmentClassNumber,
      name,
    )
    .run();

  await db
    .prepare(
      `INSERT OR IGNORE INTO room_members (room_id, user_id, source)
       VALUES (?, ?, 'schedule')`,
    )
    .bind(roomId, user.id)
    .run();

  const room = await db
    .prepare("SELECT name FROM rooms WHERE id = ?")
    .bind(roomId)
    .first<{ name: string }>();

  return {
    roomId,
    name: room?.name ?? name,
    joined: true,
  };
}

export async function listUserRooms(
  db: D1Database,
  userId: string,
): Promise<RoomThread[]> {
  const { results } = await db
    .prepare(
      `SELECT
         r.id,
         r.name,
         r.subject_code,
         r.course_id,
         r.enrollment_class_number,
         r.course_designation,
         (
           SELECT text FROM messages
           WHERE room_id = r.id
           ORDER BY created_at DESC
           LIMIT 1
         ) AS last_message,
         (
           SELECT created_at FROM messages
           WHERE room_id = r.id
           ORDER BY created_at DESC
           LIMIT 1
         ) AS last_message_at
       FROM room_members rm
       JOIN rooms r ON r.id = rm.room_id
       WHERE rm.user_id = ?
       ORDER BY COALESCE(
         (
           SELECT created_at FROM messages
           WHERE room_id = r.id
           ORDER BY created_at DESC
           LIMIT 1
         ),
         r.created_at
       ) DESC`,
    )
    .bind(userId)
    .all<{
      id: string;
      name: string;
      subject_code: string;
      course_id: string;
      enrollment_class_number: number;
      course_designation: string;
      last_message: string | null;
      last_message_at: string | null;
    }>();

  return results.map((row) => ({
    id: row.id,
    name: row.name,
    lastMessage: row.last_message,
    lastMessageAt: row.last_message_at,
    subjectCode: row.subject_code,
    courseId: row.course_id,
    enrollmentClassNumber: row.enrollment_class_number,
    courseDesignation: row.course_designation,
  }));
}

/**
 * Removes the caller's membership from a section room.
 * Idempotent — safe when the room or membership row is already absent.
 */
export async function leaveSectionRoom(
  db: D1Database,
  user: {
    id: string;
    email?: string;
    first_name?: string;
    last_name?: string;
  },
  roomId: string,
): Promise<void> {
  await ensureUser(db, {
    id: user.id,
    email: user.email,
    first_name: user.first_name,
    last_name: user.last_name,
  });

  await db
    .prepare("DELETE FROM room_members WHERE room_id = ? AND user_id = ?")
    .bind(roomId, user.id)
    .run();
}

export interface RoomMember {
  user_id: string;
  first_name: string | null;
  last_name: string | null;
  full_name: string;
  joined_at: string;
  has_avatar: boolean;
}

export interface RoomSummary {
  id: string;
  name: string;
  courseDesignation: string | null;
  subjectCode: string | null;
  courseId: string | null;
  enrollmentClassNumber: number | null;
}

/** Room metadata for the details screen (caller must assert membership). */
export async function getRoomSummary(
  db: D1Database,
  roomId: string,
): Promise<RoomSummary | null> {
  const row = await db
    .prepare(
      `SELECT id, name, course_designation, subject_code, course_id,
              enrollment_class_number
       FROM rooms WHERE id = ?`,
    )
    .bind(roomId)
    .first<{
      id: string;
      name: string;
      course_designation: string | null;
      subject_code: string | null;
      course_id: string | null;
      enrollment_class_number: number | null;
    }>();

  if (!row) return null;

  return {
    id: row.id,
    name: row.name,
    courseDesignation: row.course_designation,
    subjectCode: row.subject_code,
    courseId: row.course_id,
    enrollmentClassNumber: row.enrollment_class_number,
  };
}

/** Members of a room with display names (caller must assert membership). */
export async function listRoomMembers(
  db: D1Database,
  roomId: string,
): Promise<RoomMember[]> {
  const { results } = await db
    .prepare(
      `SELECT
         rm.user_id,
         u.first_name,
         u.last_name,
         u.name,
         u.email,
         rm.joined_at,
         CASE WHEN u.avatar_key IS NOT NULL THEN 1 ELSE 0 END AS has_avatar
       FROM room_members rm
       JOIN users u ON u.id = rm.user_id
       WHERE rm.room_id = ?
       ORDER BY
         LOWER(COALESCE(
           NULLIF(TRIM(COALESCE(u.first_name, '') || ' ' || COALESCE(u.last_name, '')), ''),
           u.name,
           u.email
         )),
         rm.joined_at`,
    )
    .bind(roomId)
    .all<{
      user_id: string;
      first_name: string | null;
      last_name: string | null;
      name: string | null;
      email: string;
      joined_at: string;
      has_avatar: number;
    }>();

  return results.map((row) => {
    const fullName =
      composeDisplayName(row.first_name, row.last_name) ??
      row.name?.trim() ??
      row.email;
    return {
      user_id: row.user_id,
      first_name: row.first_name,
      last_name: row.last_name,
      full_name: fullName,
      joined_at: row.joined_at,
      has_avatar: row.has_avatar === 1,
    };
  });
}
