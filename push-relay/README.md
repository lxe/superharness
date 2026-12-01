# Superharness Push Relay (Cloudflare Worker)

A small Cloudflare Worker that forwards push notifications from the desktop app to Apple (APNs) for the Superharness iOS app (`com.lxe.superharness`), signed with your Apple Developer APNs key (`.p8`).

## One-time Deploy

```bash
cd push-relay
npx wrangler login
npx wrangler kv namespace create DEVICES
# Paste the returned KV namespace id into wrangler.toml
npx wrangler secret put APNS_KEY < /path/to/AuthKey_KEYID.p8
npx wrangler deploy
```

The desktop app sends pushes to `https://super-harness-push.lxe-sh.workers.dev` (`DEFAULT_RELAY_URL` in `src/main/services/pushNotifier.ts`). The phone and the desktop each derive the relay's HMAC key from the phone's API token, so pairing needs no extra step. The relay keeps each phone's device registration in Workers KV and forwards each notification to APNs.
