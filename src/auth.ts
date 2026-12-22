import { createHash, createHmac, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import type { Db } from "./db.ts";

export const SESSION_MS = 30 * 24 * 3_600_000;
export const INVITE_MS = 7 * 24 * 3_600_000;
export const TOKEN_PREFIX = "ifd_";
export const MIN_PASSWORD = 10;

export function newSecret(bytes = 32): string {
    return randomBytes(bytes).toString("base64url");
}

export function sha256(text: string): string {
    return createHash("sha256").update(text).digest("base64url");
}

export function sameText(a: string, b: string): boolean {
    const x = Buffer.from(a);
    const y = Buffer.from(b);
    return x.length === y.length && timingSafeEqual(x, y);
}

/** A path on this server, never another site: "/x" yes; "//evil.example", "/\\evil" or "x" no. */
export function localPath(next: string | null | undefined, fallback: string): string {
    if (typeof next !== "string" || !/^\/(?![/\\])[\x21-\x7e]*$/.test(next)) return fallback;
    return next;
}

const SCRYPT = { N: 16384, r: 8, p: 1 };

export function hashPassword(password: string): string {
    const salt = randomBytes(16);
    const hash = scryptSync(password.normalize("NFKC"), salt, 32, SCRYPT);
    return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString("base64url")}$${hash.toString("base64url")}`;
}

// Checked against when nobody has the address, so a wrong address takes as long as a wrong password.
const DECOY = hashPassword(newSecret());

export function checkPassword(password: string, stored: string | null): boolean {
    const parts = (stored ?? DECOY).split("$");
    const [kind, n, r, p, salt, hash] = parts;
    if (parts.length !== 6 || kind !== "scrypt") return false;
    const expected = Buffer.from(hash as string, "base64url");
    const actual = scryptSync(
        password.normalize("NFKC"),
        Buffer.from(salt as string, "base64url"),
        expected.length,
        {
            N: Number(n),
            r: Number(r),
            p: Number(p),
        },
    );
    return stored !== null && timingSafeEqual(actual, expected);
}

/**
 * Sessions, one-time invite links, API tokens and signed values. Every secret token is stored
 * only as a SHA-256 hash.
 */
export class Auth {
    private readonly db: Db;
    private readonly key: string;
    private readonly now: () => number;

    constructor(db: Db, now: () => number) {
        this.db = db;
        this.key = db.meta("secret") as string;
        this.now = now;
    }

    sign(purpose: string, data: string): string {
        return createHmac("sha256", this.key).update(`${purpose}\u0000${data}`).digest("base64url");
    }

    checkSigned(purpose: string, data: string, mac: string | null | undefined): boolean {
        return typeof mac === "string" && sameText(mac, this.sign(purpose, data));
    }

    createSession(userId: number): string {
        const token = newSecret();
        const now = this.now();
        this.db.run("DELETE FROM sessions WHERE expires_at <= $now", { now });
        this.db.run(
            "INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES ($h, $u, $now, $exp)",
            { h: sha256(token), u: userId, now, exp: now + SESSION_MS },
        );
        return token;
    }

    /** The signed-in person, if the session is live and they are not disabled. */
    sessionUser(token: string | undefined): number | null {
        if (token === undefined || token.length > 200) return null;
        const row = this.db.get<{ user_id: number }>(
            `SELECT s.user_id FROM sessions s JOIN users u ON u.id = s.user_id
             WHERE s.token_hash = $h AND s.expires_at > $now AND u.disabled_at IS NULL`,
            { h: sha256(token), now: this.now() },
        );
        return row?.user_id ?? null;
    }

    endSession(token: string | undefined): void {
        if (token !== undefined)
            this.db.run("DELETE FROM sessions WHERE token_hash = $h", { h: sha256(token) });
    }

    endAllSessions(userId: number): void {
        this.db.run("DELETE FROM sessions WHERE user_id = $u", { u: userId });
    }

    /** A one-time link that lets a person set their password. Earlier unused links stop working. */
    createInvite(userId: number): string {
        const token = newSecret();
        const now = this.now();
        this.db.run("DELETE FROM invites WHERE user_id = $u OR expires_at <= $now", {
            u: userId,
            now,
        });
        this.db.run(
            "INSERT INTO invites (token_hash, user_id, created_at, expires_at) VALUES ($h, $u, $now, $exp)",
            { h: sha256(token), u: userId, now, exp: now + INVITE_MS },
        );
        return token;
    }

    /** The person an unused, unexpired invite is for, without using it. */
    peekInvite(token: string): number | null {
        if (token.length === 0 || token.length > 200) return null;
        return (
            this.db.get<{ user_id: number }>(
                "SELECT user_id FROM invites WHERE token_hash = $h AND used_at IS NULL AND expires_at > $now",
                { h: sha256(token), now: this.now() },
            )?.user_id ?? null
        );
    }

    /** Uses an invite: only once, only before it expires. */
    consumeInvite(token: string): number | null {
        const user = this.peekInvite(token);
        if (user === null) return null;
        const used = this.db.run(
            "UPDATE invites SET used_at = $now WHERE token_hash = $h AND used_at IS NULL",
            { h: sha256(token), now: this.now() },
        );
        return used.changes === 1 ? user : null;
    }

    createApiToken(o: {
        userId: number;
        label: string;
        scopes: string[];
        teams: number[] | null;
        createdBy: number | null;
        expiresAt: number | null;
    }): { id: number; token: string } {
        const token = `${TOKEN_PREFIX}${newSecret()}`;
        const { id } = this.db.run(
            `INSERT INTO api_tokens (user_id, token_hash, label, scopes, teams, created_by, created_at, expires_at)
             VALUES ($u, $h, $l, $s, $t, $by, $now, $exp)`,
            {
                u: o.userId,
                h: sha256(token),
                l: o.label,
                s: o.scopes.join(" "),
                t: o.teams === null ? null : JSON.stringify(o.teams),
                by: o.createdBy,
                now: this.now(),
                exp: o.expiresAt,
            },
        );
        return { id, token };
    }

    /** The user, scopes and team limit of a live token whose user is not disabled. */
    apiToken(
        token: string,
    ): { id: number; userId: number; scopes: string[]; teams: number[] | null } | null {
        if (!token.startsWith(TOKEN_PREFIX) || token.length > 200) return null;
        const h = sha256(token);
        const now = this.now();
        const row = this.db.get<{
            id: number;
            user_id: number;
            scopes: string;
            teams: string | null;
        }>(
            `SELECT t.id, t.user_id, t.scopes, t.teams FROM api_tokens t JOIN users u ON u.id = t.user_id
             WHERE t.token_hash = $h AND (t.expires_at IS NULL OR t.expires_at > $now)
               AND u.disabled_at IS NULL`,
            { h, now },
        );
        if (row === undefined) return null;
        this.db.run("UPDATE api_tokens SET last_used_at = $now WHERE id = $id", {
            id: row.id,
            now,
        });
        return {
            id: row.id,
            userId: row.user_id,
            scopes: row.scopes.split(" ").filter(Boolean),
            teams: row.teams === null ? null : (JSON.parse(row.teams) as number[]),
        };
    }
}
