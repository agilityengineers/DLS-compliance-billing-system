import { and, eq, isNotNull } from "drizzle-orm";
import { organizationsTable, usersTable, type Db, type DbOrTx, type User } from "@workspace/db";
import { canManageRole, isPlatformRole, isRole, type Role } from "@workspace/features";
import { recordAudit } from "./audit";
import { badRequest, conflict, forbidden, notFound } from "./errors";
import { generateTemporaryPassword, hashPassword, passwordProblem } from "./password";
import { revokeAllSessions } from "./session";

/** What the API returns for a user — never the password hash. */
export interface PublicUser {
  id: string;
  orgId: string | null;
  email: string;
  /** What the person signs in with, when they have one; otherwise they sign in with the email. */
  username: string | null;
  fullName: string;
  role: Role;
  status: "Active" | "Suspended";
  mustChangePassword: boolean;
  lastLoginAt: string | null;
  createdAt: string;
  /** Has this person finished enrolling a second factor? */
  mfaEnabled: boolean;
}

export function toPublicUser(u: User): PublicUser {
  return {
    id: u.id,
    orgId: u.orgId,
    email: u.email,
    username: u.username,
    fullName: u.fullName,
    role: (isRole(u.role) ? u.role : "Field_Staff") as Role,
    status: u.status === "Suspended" ? "Suspended" : "Active",
    mustChangePassword: u.mustChangePassword,
    lastLoginAt: u.lastLoginAt ? u.lastLoginAt.toISOString() : null,
    createdAt: u.createdAt.toISOString(),
    mfaEnabled: u.totpEnabledAt !== null,
  };
}

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export async function findUserByEmail(db: DbOrTx, email: string): Promise<User | undefined> {
  const rows = await db.select().from(usersTable).where(eq(usersTable.email, normalizeEmail(email))).limit(1);
  return rows[0];
}

export function normalizeUsername(username: string): string {
  return username.trim().toLowerCase();
}

/**
 * Why a username cannot be used, or null when it can. Letters, digits, dots,
 * hyphens and underscores, starting and ending with a letter or digit: easy
 * to read out over the phone, and never mistakable for an email address.
 */
export function usernameProblem(username: string): string | null {
  const u = normalizeUsername(username);
  if (u.length < 3 || u.length > 32) return "A username is 3 to 32 characters long.";
  if (u.includes("@")) return "A username cannot be an email address.";
  if (!/^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])$/.test(u)) {
    return "A username uses letters, numbers, dots, hyphens and underscores, and starts and ends with a letter or a number.";
  }
  return null;
}

export async function findUserByUsername(db: DbOrTx, username: string): Promise<User | undefined> {
  const rows = await db.select().from(usersTable).where(eq(usersTable.username, normalizeUsername(username))).limit(1);
  return rows[0];
}

/**
 * The account a sign-in names. Whatever was typed is tried as a username
 * first. An email address finds its account only when that account has no
 * username: an agency that gives its staff usernames does so because it does
 * not want the email to open the door, so for those accounts it does not.
 */
export async function findUserForSignIn(db: DbOrTx, identifier: string): Promise<User | undefined> {
  const typed = identifier.trim().toLowerCase();
  if (!typed.includes("@")) return findUserByUsername(db, typed);
  const byEmail = await findUserByEmail(db, typed);
  return byEmail && byEmail.username === null ? byEmail : undefined;
}

/** For "forgot my password": either name finds the account; the link goes to its email regardless. */
export async function findUserByUsernameOrEmail(db: DbOrTx, identifier: string): Promise<User | undefined> {
  const typed = identifier.trim().toLowerCase();
  return typed.includes("@") ? findUserByEmail(db, typed) : findUserByUsername(db, typed);
}

export async function findUserById(db: DbOrTx, id: string): Promise<User | undefined> {
  const rows = await db.select().from(usersTable).where(eq(usersTable.id, id)).limit(1);
  return rows[0];
}

export interface Actor {
  /** Immutable session owner, used for created-by and audit attribution. */
  id: string;
  /** Identity whose permissions and self-management rules apply. */
  effectiveId: string;
  role: Role;
  orgId: string | null;
  impersonatingUserId: string | null;
  ip: string | null;
}

/**
 * Create an account. The caller has already decided which organization the
 * account belongs to and that the actor may manage that role; this checks the
 * hierarchy again, hashes the password, and audits.
 */
export async function createUserAccount(
  db: DbOrTx,
  actor: Actor,
  input: { orgId: string | null; email: string; fullName: string; role: Role; password?: string; username?: string }
): Promise<{ user: PublicUser; temporaryPassword: string | null }> {
  if (!canManageRole(actor.role, input.role)) throw forbidden(`Your role cannot create a ${input.role.replace("_", " ")} account.`);
  if (isPlatformRole(input.role) && input.orgId) throw badRequest("Provider accounts do not belong to an organization.");
  if (!isPlatformRole(input.role) && !input.orgId) throw badRequest("An organization is required.");
  const email = normalizeEmail(input.email);
  const fullName = input.fullName.trim();
  if (!fullName) throw badRequest("A full name is required.");
  if (input.orgId) {
    const [org] = await db.select().from(organizationsTable).where(eq(organizationsTable.id, input.orgId)).limit(1);
    if (!org) throw notFound("Organization not found.");
  }
  if (await findUserByEmail(db, email)) throw conflict("EMAIL_TAKEN", "An account with that email already exists.");
  const username = input.username ? normalizeUsername(input.username) : null;
  if (username !== null) {
    const problem = usernameProblem(username);
    if (problem) throw badRequest(problem);
    if (await findUserByUsername(db, username)) throw conflict("USERNAME_TAKEN", "That username is already in use. Choose another.");
  }

  let temporaryPassword: string | null = null;
  let password = input.password;
  if (password) {
    const problem = passwordProblem(password);
    if (problem) throw badRequest(problem);
  } else {
    temporaryPassword = generateTemporaryPassword();
    password = temporaryPassword;
  }

  const [user] = await db
    .insert(usersTable)
    .values({
      orgId: input.orgId,
      email,
      username,
      fullName,
      role: input.role,
      status: "Active",
      passwordHash: await hashPassword(password),
      mustChangePassword: temporaryPassword !== null,
      createdBy: actor.id,
    })
    .returning();

  await recordAudit(db, {
    orgId: input.orgId,
    actorUserId: actor.id,
    impersonatingUserId: actor.impersonatingUserId,
    action: "user.created",
    targetType: "user",
    targetId: user!.id,
    details: { email, ...(username ? { username } : {}), fullName, role: input.role, temporaryPassword: temporaryPassword !== null },
    ip: actor.ip,
  });
  return { user: toPublicUser(user!), temporaryPassword };
}

/**
 * Change name, role or status. `scopeOrgId` restricts the target to one
 * organization (an Admin's own); `null` means any organization (provider).
 */
export async function updateUserAccount(
  db: Db,
  actor: Actor,
  scopeOrgId: string | null,
  targetId: string,
  patch: { fullName?: string; role?: Role; status?: "Active" | "Suspended"; username?: string }
): Promise<PublicUser> {
  const target = await findUserById(db, targetId);
  if (!target || (scopeOrgId && target.orgId !== scopeOrgId)) throw notFound("User not found.");
  const targetRole = isRole(target.role) ? target.role : "Field_Staff";
  if (target.id === actor.effectiveId) {
    if (patch.role && patch.role !== targetRole) throw badRequest("You cannot change your own role.");
    if (patch.status && patch.status !== target.status) throw badRequest("You cannot suspend your own account.");
  } else if (!canManageRole(actor.role, targetRole)) {
    throw forbidden("You cannot manage that account.");
  }
  if (patch.role && patch.role !== targetRole) {
    if (!canManageRole(actor.role, patch.role)) throw forbidden(`Your role cannot assign ${patch.role.replace("_", " ")}.`);
    if (isPlatformRole(patch.role) || isPlatformRole(targetRole)) throw badRequest("Provider accounts cannot change role.");
  }
  const set: Partial<typeof usersTable.$inferInsert> = { updatedAt: new Date() };
  if (patch.fullName !== undefined) {
    const fullName = patch.fullName.trim();
    if (!fullName) throw badRequest("A full name is required.");
    set.fullName = fullName;
  }
  if (patch.role !== undefined) set.role = patch.role;
  if (patch.status !== undefined) set.status = patch.status;
  if (patch.username !== undefined) {
    // A username can be given or changed, never taken away: removing one
    // would quietly make the email a way in again.
    const username = normalizeUsername(patch.username);
    const problem = usernameProblem(username);
    if (problem) throw badRequest(problem);
    if (username !== target.username) {
      if (await findUserByUsername(db, username)) throw conflict("USERNAME_TAKEN", "That username is already in use. Choose another.");
      set.username = username;
    }
  }

  const [updated] = await db.update(usersTable).set(set).where(eq(usersTable.id, target.id)).returning();
  if (patch.status === "Suspended") await revokeAllSessions(db, target.id);
  await recordAudit(db, {
    orgId: target.orgId,
    actorUserId: actor.id,
    impersonatingUserId: actor.impersonatingUserId,
    action: "user.updated",
    targetType: "user",
    targetId: target.id,
    details: { ...patch },
    ip: actor.ip,
  });
  return toPublicUser(updated!);
}

/** Set a new password (given or generated) and sign the user out everywhere. */
export async function resetUserPassword(
  db: Db,
  actor: Actor,
  scopeOrgId: string | null,
  targetId: string,
  password: string | undefined
): Promise<{ temporaryPassword: string | null }> {
  const target = await findUserById(db, targetId);
  if (!target || (scopeOrgId && target.orgId !== scopeOrgId)) throw notFound("User not found.");
  const targetRole = isRole(target.role) ? target.role : "Field_Staff";
  if (target.id !== actor.effectiveId && !canManageRole(actor.role, targetRole)) throw forbidden("You cannot manage that account.");
  let temporaryPassword: string | null = null;
  if (password) {
    const problem = passwordProblem(password);
    if (problem) throw badRequest(problem);
  } else {
    temporaryPassword = generateTemporaryPassword();
    password = temporaryPassword;
  }
  await db
    .update(usersTable)
    .set({ passwordHash: await hashPassword(password), mustChangePassword: temporaryPassword !== null, updatedAt: new Date() })
    .where(eq(usersTable.id, target.id));
  await revokeAllSessions(db, target.id);
  await recordAudit(db, {
    orgId: target.orgId,
    actorUserId: actor.id,
    impersonatingUserId: actor.impersonatingUserId,
    action: "user.password_reset",
    targetType: "user",
    targetId: target.id,
    details: { temporaryPassword: temporaryPassword !== null },
    ip: actor.ip,
  });
  return { temporaryPassword };
}

export async function listOrgUsers(db: Db, orgId: string): Promise<PublicUser[]> {
  const rows = await db.select().from(usersTable).where(eq(usersTable.orgId, orgId)).orderBy(usersTable.fullName);
  return rows.map(toPublicUser);
}

export async function listAllUsers(db: Db): Promise<PublicUser[]> {
  const rows = await db.select().from(usersTable).orderBy(usersTable.fullName);
  return rows.map(toPublicUser);
}

export async function findActiveOrgUser(db: Db, orgId: string, userId: string): Promise<User | undefined> {
  const rows = await db
    .select()
    .from(usersTable)
    .where(and(eq(usersTable.id, userId), eq(usersTable.orgId, orgId), eq(usersTable.status, "Active")))
    .limit(1);
  return rows[0];
}

/**
 * Has this organization taken delivery of itself?
 *
 * True once an Admin inside it has signed in at least once. Before that there
 * is nobody who could grant the provider a support window, which is the one
 * case where support access does not require one (see support-access.ts).
 */
export async function hasCompletedHandover(db: Db, orgId: string): Promise<boolean> {
  const rows = await db
    .select({ id: usersTable.id })
    .from(usersTable)
    .where(
      and(
        eq(usersTable.orgId, orgId),
        eq(usersTable.role, "Admin"),
        eq(usersTable.status, "Active"),
        isNotNull(usersTable.lastLoginAt)
      )
    )
    .limit(1);
  return rows.length > 0;
}

/** Active administrators of an organization — who a notice about it goes to. */
export async function listOrgAdmins(db: Db, orgId: string): Promise<User[]> {
  return db
    .select()
    .from(usersTable)
    .where(and(eq(usersTable.orgId, orgId), eq(usersTable.role, "Admin"), eq(usersTable.status, "Active")));
}
