import { Hono } from "hono";
import {
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from "@simplewebauthn/server";
import type {
  AuthenticationResponseJSON,
  RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { AppContext } from "./types";
import {
  base64ToBytes,
  base64UrlToBytes,
  bytesToBase64,
  bytesToBase64Url,
} from "./crypto";
import { jstNowIso } from "./db";
import { createAuthenticatedSession, loadUserWithRoles } from "./security";

const CHALLENGE_TTL_MS = 5 * 60 * 1000;

function getRpConfig(req: Request, env: AppContext["Bindings"]) {
  const url = new URL(req.url);
  const rpId = (env.WEBAUTHN_RP_ID ?? "").trim() || url.hostname;
  const rpName = (env.WEBAUTHN_RP_NAME ?? "").trim() || "Timesheet Portal";
  const expectedOrigin = (env.WEBAUTHN_RP_ORIGIN ?? "").trim() || url.origin;
  return { rpId, rpName, expectedOrigin };
}

async function saveChallenge(
  db: D1Database,
  key: string,
  challenge: string
): Promise<void> {
  const now = Date.now();
  await db.batch([
    db.prepare("DELETE FROM webauthn_challenges WHERE expires_at <= ?").bind(now),
    db
      .prepare(
        "INSERT OR REPLACE INTO webauthn_challenges (challenge_key, challenge, expires_at) VALUES (?, ?, ?)"
      )
      .bind(key, challenge, now + CHALLENGE_TTL_MS),
  ]);
}

async function consumeChallenge(
  db: D1Database,
  key: string
): Promise<string | null> {
  const now = Date.now();
  const row = await db
    .prepare(
      "SELECT challenge, expires_at FROM webauthn_challenges WHERE challenge_key = ?"
    )
    .bind(key)
    .first<{ challenge: string; expires_at: number }>();
  if (!row) return null;
  await db
    .prepare("DELETE FROM webauthn_challenges WHERE challenge_key = ?")
    .bind(key)
    .run();
  if (row.expires_at <= now) return null;
  return row.challenge;
}

interface DbCredRow {
  id: number;
  username: string;
  credential_id: string;
  public_key_cose: string;
  sign_count: number;
  transports: string | null;
  created_at: string;
}

export function createWebAuthnRouter(): Hono<AppContext> {
  const router = new Hono<AppContext>();

  // GET /api/webauthn/registration/options?username=...
  router.get("/registration/options", async (c) => {
    const username = (c.req.query("username") ?? "").trim();
    if (!username) {
      return c.json({ message: "入力値に問題があります" }, 400);
    }
    const userInfo = await loadUserWithRoles(c.env.DB, username);
    if (!userInfo || !userInfo.enabled) {
      return c.json({ message: "User not found" }, 400);
    }

    const { rpId, rpName } = getRpConfig(c.req.raw, c.env);
    const challengeBytes = new Uint8Array(32);
    crypto.getRandomValues(challengeBytes);
    const challenge = bytesToBase64Url(challengeBytes);
    await saveChallenge(c.env.DB, `reg:${username}`, challenge);

    const userBytes = new TextEncoder().encode(username);
    return c.json({
      timeout: 60000,
      attestation: "none",
      authenticatorSelection: {
        residentKey: "required",
        requireResidentKey: true,
        userVerification: "preferred",
      },
      challenge,
      rp: { id: rpId, name: rpName },
      user: {
        id: bytesToBase64Url(userBytes),
        name: username,
        displayName: username,
      },
      pubKeyCredParams: [
        { type: "public-key", alg: -7 },
        { type: "public-key", alg: -257 },
      ],
    });
  });

  // POST /api/webauthn/registration/finish?username=...
  router.post("/registration/finish", async (c) => {
    const username = (c.req.query("username") ?? "").trim();
    if (!username) {
      return c.json({ message: "入力値に問題があります" }, 400);
    }
    const expectedChallenge = await consumeChallenge(c.env.DB, `reg:${username}`);
    if (!expectedChallenge) {
      return c.json({ message: "Challenge not found or expired" }, 400);
    }

    const body = await c.req.json<RegistrationResponseJSON>().catch(() => null);
    if (!body || !body.id || !body.response?.attestationObject || !body.response?.clientDataJSON) {
      return c.json({ message: "入力値に問題があります" }, 400);
    }

    const { rpId, expectedOrigin } = getRpConfig(c.req.raw, c.env);
    try {
      const verification = await verifyRegistrationResponse({
        response: {
          ...body,
          clientExtensionResults: body.clientExtensionResults ?? {},
        },
        expectedChallenge,
        expectedOrigin,
        expectedRPID: rpId,
        requireUserVerification: false,
      });

      if (!verification.verified || !verification.registrationInfo) {
        return c.json({ message: "Registration failed" }, 400);
      }

      const cred = verification.registrationInfo.credential;
      const nowIso = jstNowIso();
      const pubKeyB64 = bytesToBase64(new Uint8Array(cred.publicKey));
      const transportsStr = cred.transports?.join(",") ?? null;

      await c.env.DB.prepare(
        `INSERT OR REPLACE INTO webauthn_credentials
          (username, credential_id, public_key_cose, sign_count, transports, attestation_type, aaguid, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
        .bind(
          username,
          cred.id,
          pubKeyB64,
          cred.counter ?? 0,
          transportsStr,
          verification.registrationInfo.fmt ?? "none",
          verification.registrationInfo.aaguid ?? null,
          nowIso,
          nowIso
        )
        .run();

      return c.json({ message: "registered" });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "unknown";
      return c.json({ message: `Registration failed: ${msg}` }, 400);
    }
  });

  // GET /api/webauthn/authentication/options
  router.get("/authentication/options", async (c) => {
    const username = (c.req.query("username") ?? "").trim();
    const { rpId } = getRpConfig(c.req.raw, c.env);

    const challengeBytes = new Uint8Array(32);
    crypto.getRandomValues(challengeBytes);
    const challenge = bytesToBase64Url(challengeBytes);

    if (!username) {
      const challengeId = crypto.randomUUID();
      await saveChallenge(c.env.DB, `disc:${challengeId}`, challenge);
      return c.json({
        challenge,
        rpId,
        timeout: 60000,
        userVerification: "preferred",
        challengeId,
      });
    }

    const creds = await c.env.DB.prepare(
      "SELECT credential_id, transports FROM webauthn_credentials WHERE username = ?"
    )
      .bind(username)
      .all<{ credential_id: string; transports: string | null }>();
    const list = creds.results ?? [];
    if (list.length === 0) {
      return c.json({ message: "No passkeys registered for this user" }, 404);
    }

    await saveChallenge(c.env.DB, `auth:${username}`, challenge);
    return c.json({
      timeout: 60000,
      userVerification: "preferred",
      challenge,
      rpId,
      allowCredentials: list.map((row) => ({
        type: "public-key",
        id: row.credential_id,
        transports: row.transports ? row.transports.split(",").filter(Boolean) : [],
      })),
    });
  });

  // POST /api/webauthn/authentication/finish/discoverable?challengeId=...
  router.post("/authentication/finish/discoverable", async (c) => {
    const challengeId = (c.req.query("challengeId") ?? "").trim();
    if (!challengeId) {
      return c.json({ message: "challengeId is required" }, 400);
    }
    const expectedChallenge = await consumeChallenge(c.env.DB, `disc:${challengeId}`);
    if (!expectedChallenge) {
      return c.json({ message: "Challenge not found or expired" }, 400);
    }

    const body = await c.req.json<AuthenticationResponseJSON>().catch(() => null);
    if (!body || !body.rawId || !body.response) {
      return c.json({ message: "Invalid request" }, 400);
    }

    const credRow = await c.env.DB.prepare(
      "SELECT * FROM webauthn_credentials WHERE credential_id = ?"
    )
      .bind(body.rawId)
      .first<DbCredRow>();
    if (!credRow) {
      return c.json({ message: "Credential not found" }, 404);
    }

    if (!body.response.userHandle) {
      return c.json({ message: "userHandle is required for discoverable credentials" }, 400);
    }
    const handleUsername = new TextDecoder().decode(
      base64UrlToBytes(body.response.userHandle)
    );
    if (handleUsername !== credRow.username) {
      return c.json({ message: "Credential does not match userHandle" }, 403);
    }

    const { rpId, expectedOrigin } = getRpConfig(c.req.raw, c.env);
    try {
      const verification = await verifyAuthenticationResponse({
        response: {
          ...body,
          id: credRow.credential_id,
          clientExtensionResults: body.clientExtensionResults ?? {},
        },
        expectedChallenge,
        expectedOrigin,
        expectedRPID: rpId,
        requireUserVerification: false,
        credential: {
          id: credRow.credential_id,
          publicKey: base64ToBytes(credRow.public_key_cose) as Uint8Array<ArrayBuffer>,
          counter: credRow.sign_count,
          transports: credRow.transports ? credRow.transports.split(",") : undefined,
        },
      });

      if (!verification.verified) {
        return c.json({ message: "Authentication failed" }, 401);
      }

      if (verification.authenticationInfo.newCounter > credRow.sign_count) {
        await c.env.DB.prepare(
          "UPDATE webauthn_credentials SET sign_count = ?, updated_at = ? WHERE id = ?"
        )
          .bind(verification.authenticationInfo.newCounter, jstNowIso(), credRow.id)
          .run();
      }

      const userInfo = await loadUserWithRoles(c.env.DB, credRow.username);
      if (!userInfo || !userInfo.enabled) {
        return c.json({ message: "User disabled or not found" }, 401);
      }
      await createAuthenticatedSession(c, userInfo.username, userInfo.roles);

      return c.json({ message: "authenticated", username: credRow.username });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "unknown";
      return c.json({ message: `Authentication failed: ${msg}` }, 401);
    }
  });

  // POST /api/webauthn/authentication/finish?username=...
  router.post("/authentication/finish", async (c) => {
    const username = (c.req.query("username") ?? "").trim();
    if (!username) {
      return c.json({ message: "username is required" }, 400);
    }
    const expectedChallenge = await consumeChallenge(c.env.DB, `auth:${username}`);
    if (!expectedChallenge) {
      return c.json({ message: "Challenge not found or expired" }, 400);
    }

    const body = await c.req.json<AuthenticationResponseJSON>().catch(() => null);
    if (!body || !body.rawId || !body.response) {
      return c.json({ message: "Invalid request" }, 400);
    }

    const credRow = await c.env.DB.prepare(
      "SELECT * FROM webauthn_credentials WHERE credential_id = ?"
    )
      .bind(body.rawId)
      .first<DbCredRow>();
    if (!credRow) {
      return c.json({ message: "Credential not found" }, 404);
    }
    if (credRow.username !== username) {
      return c.json({ message: "Credential does not belong to user" }, 403);
    }

    const { rpId, expectedOrigin } = getRpConfig(c.req.raw, c.env);
    try {
      const verification = await verifyAuthenticationResponse({
        response: {
          ...body,
          id: credRow.credential_id,
          clientExtensionResults: body.clientExtensionResults ?? {},
        },
        expectedChallenge,
        expectedOrigin,
        expectedRPID: rpId,
        requireUserVerification: false,
        credential: {
          id: credRow.credential_id,
          publicKey: base64ToBytes(credRow.public_key_cose) as Uint8Array<ArrayBuffer>,
          counter: credRow.sign_count,
          transports: credRow.transports ? credRow.transports.split(",") : undefined,
        },
      });

      if (!verification.verified) {
        return c.json({ message: "Authentication failed" }, 401);
      }

      if (verification.authenticationInfo.newCounter > credRow.sign_count) {
        await c.env.DB.prepare(
          "UPDATE webauthn_credentials SET sign_count = ?, updated_at = ? WHERE id = ?"
        )
          .bind(verification.authenticationInfo.newCounter, jstNowIso(), credRow.id)
          .run();
      }

      const userInfo = await loadUserWithRoles(c.env.DB, credRow.username);
      if (!userInfo || !userInfo.enabled) {
        return c.json({ message: "User disabled or not found" }, 401);
      }
      await createAuthenticatedSession(c, userInfo.username, userInfo.roles);

      return c.json({ message: "authenticated" });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "unknown";
      return c.json({ message: `Authentication failed: ${msg}` }, 401);
    }
  });

  // GET /api/webauthn/credentials?username=...
  router.get("/credentials", async (c) => {
    const username = (c.req.query("username") ?? "").trim();
    if (!username) {
      return c.json({ message: "username is required" }, 400);
    }
    const creds = await c.env.DB.prepare(
      "SELECT id, credential_id, created_at FROM webauthn_credentials WHERE username = ? ORDER BY created_at DESC"
    )
      .bind(username)
      .all<{ id: number; credential_id: string; created_at: string }>();

    return c.json({
      credentials: (creds.results ?? []).map((row) => ({
        id: row.id,
        credentialId: row.credential_id,
        createdAt: row.created_at,
        isValid: true,
      })),
    });
  });

  // DELETE /api/webauthn/credentials/:id?username=...
  router.delete("/credentials/:id", async (c) => {
    const id = Number.parseInt(c.req.param("id"), 10);
    const username = (c.req.query("username") ?? "").trim();
    if (!Number.isFinite(id) || !username) {
      return c.json({ message: "Invalid parameters" }, 400);
    }

    const credRow = await c.env.DB.prepare(
      "SELECT id, username FROM webauthn_credentials WHERE id = ?"
    )
      .bind(id)
      .first<{ id: number; username: string }>();
    if (!credRow) {
      return c.json({ message: "Credential not found" }, 404);
    }
    if (credRow.username !== username) {
      return c.json({ message: "Credential does not belong to user" }, 403);
    }

    await c.env.DB.prepare("DELETE FROM webauthn_credentials WHERE id = ?")
      .bind(id)
      .run();
    return c.json({ message: "Credential deleted" });
  });

  return router;
}
