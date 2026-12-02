// Superharness APNs Push Relay (Cloudflare Worker)
// Holds the APNs AuthKey (.p8) as a Worker secret so desktop hosts can push task-completion,
// input-needed, and silent background-sync notifications to the iOS companion app without
// shipping the .p8 key on every host.

const HOSTS = {
  production: "https://api.push.apple.com",
  sandbox: "https://api.sandbox.push.apple.com",
};
const CLOCK_SKEW = 90; // seconds
const KEEP_TTL = 45 * 86400; // 45 days
const LA_UPDATE_MAX_AGE_MS = 12 * 3600 * 1000; // Apple caps Live Activities at 8-12h
const LA_START_COOLDOWN_MS = 25_000; // Prevent duplicate push-to-start while phone wakes to upload update token
const LA_ATTRIBUTES_TYPE = "SuperHarnessActivityAttributes";
// A token the phone re-sends unchanged keeps its old timestamp, and the record is rewritten only
// when something in it changed or this long has passed (to renew KEEP_TTL). The app re-sends every
// token each time it opens or goes to the background, which used to cost a KV write each time.
const REFRESH_MS = 24 * 3600 * 1000;

// Writes the device record if it differs from what was read (`before`) or is due for a refresh.
// Returns false when KV refuses the write (e.g. a daily quota), so callers that already
// delivered a push don't turn that into an error.
async function saveRecord(env, rid, rec, before) {
  const nowMs = Date.now();
  const { savedAt, ...body } = rec;
  if (before !== null && JSON.stringify(body) === before && savedAt && nowMs - savedAt < REFRESH_MS) {
    return true;
  }
  try {
    await env.DEVICES.put(`d:${rid}`, JSON.stringify({ ...body, savedAt: nowMs }), { expirationTtl: KEEP_TTL });
    return true;
  } catch (e) {
    console.error("kv put failed", rid.slice(0, 8), String((e && e.message) || e));
    return false;
  }
}
const snapshot = (rec) => {
  if (!rec) return null;
  const { savedAt, ...body } = rec;
  return JSON.stringify(body);
};
// Same token and APNs environment, refreshed recently: keep the existing entry untouched.
const fresh = (meta, apnsEnv, nowMs, token) =>
  !!meta && meta.env === apnsEnv && (token === undefined || meta.token === token) &&
  typeof meta.updatedAt === "number" && nowMs - meta.updatedAt < REFRESH_MS;

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
const fail = (status, error) => json({ ok: false, error }, status);

const enc = new TextEncoder();
const hex = (buf) =>
  [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
const b64url = (bytes) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
const unb64url = (s) => {
  s = s.replace(/-/g, "+").replace(/_/g, "/");
  return Uint8Array.from(atob(s + "=".repeat((4 - (s.length % 4)) % 4)), (c) =>
    c.charCodeAt(0)
  );
};
const sha256 = (data) =>
  crypto.subtle.digest("SHA-256", typeof data === "string" ? enc.encode(data) : data);

async function hmacHex(keyBytes, text) {
  const k = await crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  return hex(await crypto.subtle.sign("HMAC", k, enc.encode(text)));
}

function sameText(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

async function verify(req, url, body, keyBytes) {
  const t = req.headers.get("x-sh-time");
  const nonce = req.headers.get("x-sh-nonce");
  const sig = req.headers.get("x-sh-sig");
  if (!t || !nonce || !sig) return false;
  if (Math.abs(Date.now() / 1000 - Number(t)) > CLOCK_SKEW) return false;
  const msg = `${req.method}\n${url.pathname}${url.search}\n${t}\n${nonce}\n${hex(await sha256(body))}`;
  return sameText(await hmacHex(keyBytes, msg), sig.toLowerCase());
}

let jwtCache = { token: null, iat: 0 };

async function apnsJwt(env) {
  const now = Math.floor(Date.now() / 1000);
  if (jwtCache.token && now - jwtCache.iat < 2700) return jwtCache.token;
  const shared = await env.DEVICES.get("_jwt", "json");
  if (shared && now - shared.iat < 2400) return (jwtCache = shared).token;
  const pem = env.APNS_KEY.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  const key = await crypto.subtle.importKey(
    "pkcs8",
    unb64url(pem.replace(/\+/g, "-").replace(/\//g, "_")),
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"]
  );
  const head = b64url(enc.encode(JSON.stringify({ alg: "ES256", kid: env.APNS_KEY_ID })));
  const claims = b64url(enc.encode(JSON.stringify({ iss: env.APNS_TEAM_ID, iat: now })));
  const sig = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    key,
    enc.encode(`${head}.${claims}`)
  );
  jwtCache = { token: `${head}.${claims}.${b64url(sig)}`, iat: now };
  try {
    await env.DEVICES.put("_jwt", JSON.stringify(jwtCache), { expirationTtl: 3600 });
  } catch (e) {
    console.error("kv put failed _jwt", String((e && e.message) || e));
  }
  return jwtCache.token;
}

async function apnsSend(env, apnsEnv, token, payload, topic, pushType, priority, collapseId) {
  try {
    const headers = {
      authorization: `bearer ${await apnsJwt(env)}`,
      "apns-topic": topic,
      "apns-push-type": pushType,
      "apns-priority": String(priority),
    };
    if (collapseId) {
      headers["apns-collapse-id"] = collapseId;
    }
    const r = await fetch(`${HOSTS[apnsEnv] || HOSTS.production}/3/device/${token}`, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
    });
    const text = await r.text();
    let reason = "";
    try {
      reason = text ? JSON.parse(text).reason || "" : "";
    } catch {
      reason = text.slice(0, 120);
    }
    return [r.status, reason];
  } catch (e) {
    return [0, `${e.name}: ${e.message}`];
  }
}

function buildApnsPayload(body) {
  const kind = String(body.kind || "task_completed");
  const sessionId = typeof body.sessionId === "string" ? body.sessionId.slice(0, 128) : "";
  const harness = typeof body.harness === "string" ? body.harness.slice(0, 32) : "";

  if (kind === "background_sync") {
    return {
      pushType: "background",
      priority: 5,
      payload: {
        aps: { "content-available": 1 },
        sh_kind: kind,
        sessionId,
      },
    };
  }

  const title = String(body.title || "Superharness").slice(0, 120);
  const alertBody = String(body.body || "Update from Superharness").slice(0, 240);
  const interruption = kind === "input_needed" ? "time-sensitive" : "active";
  const aps = {
    alert: { title, body: alertBody },
    sound: "default",
    "thread-id": sessionId || "super-harness",
    "interruption-level": interruption,
    "mutable-content": 1,
  };
  if (typeof body.badge === "number" && Number.isFinite(body.badge) && body.badge >= 0) {
    aps.badge = Math.floor(body.badge);
  }

  const rawCollapse = typeof body.collapseId === "string" ? body.collapseId.trim() : "";
  const collapseId = /^[A-Za-z0-9._:-]{1,64}$/.test(rawCollapse) ? rawCollapse : "";

  return {
    pushType: "alert",
    priority: 10,
    collapseId,
    payload: {
      aps,
      sh_kind: kind,
      sessionId,
      harness,
    },
  };
}

const TOKEN_RE = /^[0-9a-f]{32,512}$/;

export function buildLiveActivityPayloads(body, nowSec = Math.floor(Date.now() / 1000)) {
  const contentState = body && typeof body.contentState === "object" && body.contentState !== null ? body.contentState : {};
  const staleDate =
    typeof body?.staleDate === "number" && Number.isFinite(body.staleDate)
      ? Math.floor(body.staleDate)
      : nowSec + 900;
  const dismissalDate =
    typeof body?.dismissalDate === "number" && Number.isFinite(body.dismissalDate)
      ? Math.floor(body.dismissalDate)
      : nowSec + 20;
  const machineName = String(body?.machineName || "Superharness").slice(0, 80);
  const alertTitle = String(body?.alert?.title || "Superharness").slice(0, 120);
  const alertBody = String(body?.alert?.body || "Agent activity in progress").slice(0, 240);

  return {
    start: {
      aps: {
        timestamp: nowSec,
        event: "start",
        "attributes-type": LA_ATTRIBUTES_TYPE,
        attributes: { machineName },
        "content-state": contentState,
        "stale-date": staleDate,
        alert: { title: alertTitle, body: alertBody },
      },
    },
    update: {
      aps: {
        timestamp: nowSec,
        event: "update",
        "content-state": contentState,
        "stale-date": staleDate,
      },
    },
    end: {
      aps: {
        timestamp: nowSec,
        event: "end",
        "content-state": contentState,
        "dismissal-date": dismissalDate,
      },
    },
  };
}

function pruneMapByUpdatedAt(map, maxCount, maxAgeMs = 0, nowMs = Date.now()) {
  const entries = Object.entries(map || {}).filter(([, meta]) => {
    if (!meta || typeof meta !== "object") return false;
    if (maxAgeMs > 0 && typeof meta.updatedAt === "number" && nowMs - meta.updatedAt > maxAgeMs) {
      return false;
    }
    return true;
  });
  entries.sort((a, z) => (z[1].updatedAt || 0) - (a[1].updatedAt || 0));
  return Object.fromEntries(entries.slice(0, maxCount));
}

async function sendWithEnvFallback(env, primaryEnv, token, payload, topic, pushType, priority, collapseId) {
  let activeEnv = primaryEnv === "sandbox" ? "sandbox" : "production";
  let [status, reason] = await apnsSend(env, activeEnv, token, payload, topic, pushType, priority, collapseId);
  let flipped = false;
  if (status === 400 && reason === "BadDeviceToken") {
    const otherEnv = activeEnv === "sandbox" ? "production" : "sandbox";
    const [s2, r2] = await apnsSend(env, otherEnv, token, payload, topic, pushType, priority, collapseId);
    status = s2;
    reason = r2;
    if (status === 200) {
      activeEnv = otherEnv;
      flipped = true;
    }
  }
  const dead = status === 410 || (status === 400 && reason === "BadDeviceToken");
  return { status, reason, activeEnv, flipped, dead };
}

export default {
  async fetch(req, env) {
    if (env.PAUSED) return fail(503, "relay paused");
    const url = new URL(req.url);
    if (req.method === "GET" && url.pathname === "/health") {
      return json({ ok: true, bundleId: env.BUNDLE_ID, liveActivities: true });
    }

    const body = new Uint8Array(await req.arrayBuffer());
    if (body.byteLength > 16384) return fail(413, "body too large");

    const devMatch = url.pathname.match(/^\/v1\/devices\/([0-9a-f]{32})$/);
    if (devMatch && req.method === "PUT") {
      const rid = devMatch[1];
      let b;
      try {
        b = JSON.parse(new TextDecoder().decode(body));
      } catch {
        return fail(400, "bad JSON");
      }
      let rec = await env.DEVICES.get(`d:${rid}`, "json");
      const before = snapshot(rec);
      let keyBytes;
      if (!rec) {
        if (typeof b.key !== "string") return fail(404, "not registered");
        keyBytes = unb64url(b.key);
        if (keyBytes.length !== 32 || hex(await sha256(keyBytes)).slice(0, 32) !== rid) {
          return fail(400, "key mismatch");
        }
        rec = { key: b.key, tokens: {}, laStartTokens: {}, laUpdateTokens: {} };
      } else {
        keyBytes = unb64url(rec.key);
      }
      if (!(await verify(req, url, body, keyBytes))) return fail(401, "bad signature");

      const apnsEnv = b.env === "sandbox" ? "sandbox" : "production";
      const nowMs = Date.now();
      let updatedAny = false;

      if (typeof b.device === "string" && b.device.trim().length > 0) {
        const token = b.device.trim().toLowerCase();
        if (!TOKEN_RE.test(token)) return fail(400, "invalid device token");
        rec.tokens = rec.tokens || {};
        if (!fresh(rec.tokens[token], apnsEnv, nowMs)) rec.tokens[token] = { env: apnsEnv, updatedAt: nowMs };
        rec.tokens = pruneMapByUpdatedAt(rec.tokens, 4, 0, nowMs);
        updatedAny = true;
      }

      if (b.laClearAll === true) {
        rec.laStartTokens = {};
        rec.laUpdateTokens = {};
        rec.lastLaStartAt = 0;
        updatedAny = true;
      }

      if ("laStartToken" in b) {
        if (b.laStartToken === null || b.laStartToken === "") {
          rec.laStartTokens = {};
          updatedAny = true;
        } else if (typeof b.laStartToken === "string") {
          const st = b.laStartToken.trim().toLowerCase();
          if (!TOKEN_RE.test(st)) return fail(400, "invalid live activity start token");
          rec.laStartTokens = rec.laStartTokens || {};
          if (!fresh(rec.laStartTokens[st], apnsEnv, nowMs)) rec.laStartTokens[st] = { env: apnsEnv, updatedAt: nowMs };
          rec.laStartTokens = pruneMapByUpdatedAt(rec.laStartTokens, 4, 0, nowMs);
          updatedAny = true;
        }
      }

      if (typeof b.laClearActivityId === "string" && b.laClearActivityId.trim().length > 0) {
        const actId = b.laClearActivityId.trim().slice(0, 128);
        if (rec.laUpdateTokens && actId in rec.laUpdateTokens) {
          delete rec.laUpdateTokens[actId];
        }
        updatedAny = true;
      }

      if (typeof b.laUpdateToken === "string" && b.laUpdateToken.trim().length > 0) {
        const ut = b.laUpdateToken.trim().toLowerCase();
        if (!TOKEN_RE.test(ut)) return fail(400, "invalid live activity update token");
        const actId =
          typeof b.laActivityId === "string" && b.laActivityId.trim().length > 0
            ? b.laActivityId.trim().slice(0, 128)
            : "active";
        rec.laUpdateTokens = pruneMapByUpdatedAt(rec.laUpdateTokens || {}, 4, LA_UPDATE_MAX_AGE_MS, nowMs);
        if (!fresh(rec.laUpdateTokens[actId], apnsEnv, nowMs, ut)) {
          rec.laUpdateTokens[actId] = { token: ut, env: apnsEnv, updatedAt: nowMs };
        }
        rec.laUpdateTokens = pruneMapByUpdatedAt(rec.laUpdateTokens, 4, LA_UPDATE_MAX_AGE_MS, nowMs);
        rec.lastLaStartAt = 0;
        updatedAny = true;
      }

      if (!updatedAny) return fail(400, "invalid device token");

      // Registration must be saved for later pushes to reach this phone, so a failed write is an
      // error the app sees (and retries on its next launch), not a silent success.
      if (!(await saveRecord(env, rid, rec, before))) return fail(503, "storage unavailable");
      return json({
        ok: true,
        rid,
        count: Object.keys(rec.tokens || {}).length,
        laStartCount: Object.keys(rec.laStartTokens || {}).length,
        laUpdateCount: Object.keys(rec.laUpdateTokens || {}).length,
      });
    }

    const pushMatch = url.pathname.match(/^\/v1\/push\/([0-9a-f]{32})$/);
    if (pushMatch && req.method === "POST") {
      const rid = pushMatch[1];
      const rec = await env.DEVICES.get(`d:${rid}`, "json");
      if (!rec) return fail(404, "unknown device");
      const before = snapshot(rec);
      if (!(await verify(req, url, body, unb64url(rec.key)))) return fail(401, "bad signature");
      let b;
      try {
        b = JSON.parse(new TextDecoder().decode(body));
      } catch {
        return fail(400, "bad JSON");
      }

      const { pushType, priority, payload, collapseId } = buildApnsPayload(b);
      const tokens = rec.tokens || {};
      const tokenEntries = Object.entries(tokens);
      if (tokenEntries.length === 0) return fail(410, "NoToken");

      let changed = false;
      let lastStatus = 200;
      let lastReason = "";
      for (const [tok, meta] of tokenEntries) {
        const res = await sendWithEnvFallback(
          env,
          meta.env,
          tok,
          payload,
          env.BUNDLE_ID,
          pushType,
          priority,
          collapseId
        );
        if (res.flipped) {
          rec.tokens[tok] = { env: res.activeEnv, updatedAt: Date.now() };
          changed = true;
        }
        if (res.dead) {
          delete rec.tokens[tok];
          changed = true;
        }
        lastStatus = res.status;
        lastReason = res.reason;
      }
      if (changed) {
        await saveRecord(env, rid, rec, before);
      }
      return json({ ok: lastStatus === 200, status: lastStatus, reason: lastReason }, lastStatus === 200 ? 200 : 502);
    }

    const laMatch = url.pathname.match(/^\/v1\/live-activity\/([0-9a-f]{32})$/);
    if (laMatch && req.method === "POST") {
      const rid = laMatch[1];
      const rec = await env.DEVICES.get(`d:${rid}`, "json");
      if (!rec) return fail(404, "unknown device");
      const before = snapshot(rec);
      if (!(await verify(req, url, body, unb64url(rec.key)))) return fail(401, "bad signature");
      let b;
      try {
        b = JSON.parse(new TextDecoder().decode(body));
      } catch {
        return fail(400, "bad JSON");
      }
      if (!b || typeof b.contentState !== "object" || b.contentState === null) {
        return fail(400, "missing contentState");
      }

      const nowMs = Date.now();
      const nowSec = Math.floor(nowMs / 1000);
      const topic = `${env.BUNDLE_ID}.push-type.liveactivity`;
      const event = b.event === "end" ? "end" : "sync";
      const allowStart = b.allowStart === true;
      const payloads = buildLiveActivityPayloads(b, nowSec);

      const prevUpdateCount = Object.keys(rec.laUpdateTokens || {}).length;
      rec.laUpdateTokens = pruneMapByUpdatedAt(rec.laUpdateTokens || {}, 4, LA_UPDATE_MAX_AGE_MS, nowMs);
      let changed = Object.keys(rec.laUpdateTokens).length !== prevUpdateCount;

      if (event === "end") {
        const entries = Object.entries(rec.laUpdateTokens);
        if (entries.length === 0) {
          if (rec.lastLaStartAt) {
            rec.lastLaStartAt = 0;
            changed = true;
          }
          if (changed) {
            await saveRecord(env, rid, rec, before);
          }
          return json({ ok: true, action: "noop", sent: 0, status: 200 });
        }
        let sent = 0;
        let lastStatus = 200;
        let lastReason = "";
        for (const [, meta] of entries) {
          if (!meta || typeof meta.token !== "string") continue;
          const res = await sendWithEnvFallback(
            env,
            meta.env,
            meta.token,
            payloads.end,
            topic,
            "liveactivity",
            10,
            ""
          );
          if (res.status === 200) sent += 1;
          lastStatus = res.status;
          lastReason = res.reason;
        }
        rec.laUpdateTokens = {};
        rec.lastLaStartAt = 0;
        await saveRecord(env, rid, rec, before);
        return json({ ok: sent > 0, action: "end", sent, status: lastStatus, reason: lastReason }, sent > 0 ? 200 : 502);
      }

      // event === "sync": update any active Live Activity first.
      const updateEntries = Object.entries(rec.laUpdateTokens);
      if (updateEntries.length > 0) {
        let updated = 0;
        let lastStatus = 200;
        let lastReason = "";
        for (const [actId, meta] of updateEntries) {
          if (!meta || typeof meta.token !== "string") {
            delete rec.laUpdateTokens[actId];
            changed = true;
            continue;
          }
          const res = await sendWithEnvFallback(
            env,
            meta.env,
            meta.token,
            payloads.update,
            topic,
            "liveactivity",
            10,
            ""
          );
          if (res.flipped) {
            rec.laUpdateTokens[actId] = { token: meta.token, env: res.activeEnv, updatedAt: nowMs };
            changed = true;
          }
          if (res.dead) {
            delete rec.laUpdateTokens[actId];
            changed = true;
          } else if (res.status === 200) {
            updated += 1;
          }
          lastStatus = res.status;
          lastReason = res.reason;
        }
        if (updated > 0) {
          if (changed) {
            await saveRecord(env, rid, rec, before);
          }
          return json({ ok: true, action: "update", sent: updated, status: 200 });
        }
        // All existing update tokens failed/expired; fall through to push-to-start if allowed.
        if (!allowStart) {
          if (changed) {
            await saveRecord(env, rid, rec, before);
          }
          return json({ ok: false, action: "update", sent: 0, status: lastStatus, reason: lastReason }, 502);
        }
      }

      if (!allowStart) {
        if (changed) {
          await saveRecord(env, rid, rec, before);
        }
        return json({ ok: true, action: "skipped_start", sent: 0, status: 200 });
      }

      if (rec.lastLaStartAt && nowMs - rec.lastLaStartAt < LA_START_COOLDOWN_MS) {
        if (changed) {
          await saveRecord(env, rid, rec, before);
        }
        return json({ ok: true, action: "start_pending", sent: 0, status: 202 });
      }

      const startEntries = Object.entries(rec.laStartTokens || {});
      if (startEntries.length === 0) {
        if (changed) {
          await saveRecord(env, rid, rec, before);
        }
        return fail(410, "NoLiveActivityToken");
      }

      let started = 0;
      let lastStatus = 200;
      let lastReason = "";
      for (const [tok, meta] of startEntries) {
        const res = await sendWithEnvFallback(
          env,
          meta.env,
          tok,
          payloads.start,
          topic,
          "liveactivity",
          10,
          ""
        );
        if (res.flipped) {
          rec.laStartTokens[tok] = { env: res.activeEnv, updatedAt: nowMs };
          changed = true;
        }
        if (res.dead) {
          delete rec.laStartTokens[tok];
          changed = true;
        } else if (res.status === 200) {
          started += 1;
        }
        lastStatus = res.status;
        lastReason = res.reason;
      }
      if (started > 0) {
        rec.lastLaStartAt = nowMs;
        changed = true;
      }
      if (changed) {
        await saveRecord(env, rid, rec, before);
      }
      return json({ ok: started > 0, action: "start", sent: started, status: lastStatus, reason: lastReason }, started > 0 ? 200 : 502);
    }

    return fail(404, "not found");
  },
};
