import type { Express } from "express";
import { timingSafeEqual } from "node:crypto";
import type { StoredUser } from "./userStore.ts";
import type { AuthConcurrency } from "./authConcurrency.ts";

interface PasswordRevealOptions {
  getConnection: (id: string) => { password: string } | undefined;
  users: Map<string, StoredUser>;
  authToken: string;
  dummyCredential: { salt: string; hash: string };
  verifyPassword: (password: string, salt: string, hash: string) => Promise<boolean>;
  authConcurrency: AuthConcurrency;
  authCooldownRemaining: (address: string) => number;
  recordAuthFailure: (address: string, username: string) => void;
}

export function registerConnectionPasswordRoute(app: Express, options: PasswordRevealOptions) {
  const { getConnection, users, authToken, dummyCredential, verifyPassword, authConcurrency, authCooldownRemaining, recordAuthFailure } = options;
  /** Reveal a saved Oracle password only after a fresh workspace Administrator check.
   *  The request body is never logged and the secret is returned for this request only. */
  app.post("/api/connections/:id/password/reveal", async (req, res) => {
    const connection = getConnection(String(req.params.id));
    if (!connection) return res.status(404).json({ error: "Unknown connection." });
    const cooldown = authCooldownRemaining(req.ip ?? "");
    if (cooldown > 0) {
      res.setHeader("Retry-After", String(Math.ceil(cooldown / 1000)));
      return res.status(429).json({ error: "Too many failed Administrator checks. Try again shortly." });
    }

    const username = String(req.body?.username ?? "").trim();
    const password = String(req.body?.password ?? "");
    const tokenLogin = username.toLowerCase() === "dataforge" && !!authToken;
    let authenticated = false;
    if (tokenLogin) {
      const supplied = Buffer.from(password, "utf8");
      const expected = Buffer.from(authToken, "utf8");
      authenticated = supplied.length === expected.length && timingSafeEqual(supplied, expected);
    } else {
      const user = users.get(username.toLowerCase());
      const activeAdmin = user?.status === "Active" && user.role === "Administrator";
      const credential = activeAdmin ? user : dummyCredential;
      const { salt, hash } = credential;
      const id = user?.id;
      const verification = authConcurrency.run(req.ip ?? "", () => verifyPassword(password, salt, hash));
      if (!verification) {
        res.setHeader("Retry-After", "1");
        return res.status(429).json({ error: "Too many Administrator checks in progress. Try again shortly." });
      }
      const verified = await verification;
      // Account changes take effect even while scrypt is running off the event loop.
      const current = users.get(username.toLowerCase());
      authenticated = verified && !!activeAdmin && !!current && current.id === id &&
        current.status === "Active" && current.role === "Administrator" &&
        current.salt === salt && current.hash === hash;
    }
    if (!authenticated) {
      recordAuthFailure(req.ip ?? "", username);
      return res.status(403).json({ error: "Administrator authentication failed." });
    }
    return res.json({ password: connection.password });
  });
}
