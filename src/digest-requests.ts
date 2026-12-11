import { coversDigestTarget, digestAuthorization, selectDigestChallenge } from "./digest-auth.js";
import type { DigestChallenge } from "./digest-auth.js";
import { readHttp } from "./http-read.mjs";
import type { CapturedExchange } from "./http-read.mjs";
import type { CredentialRedaction } from "./http-authentication.js";
import type { DigestProfile } from "./local-settings.js";
import { monotonicNow, randomBytes, URL, waitForSignal } from "./node-runtime.mjs";
import type { settingsStore } from "./settings-store.mjs";
import { validRequestHeaders } from "./read-config.js";

const cacheMs = 5 * 60_000;
const maxOriginStates = 64;
const readMethods = new Set(["GET", "HEAD", "OPTIONS"]);
type Counter = { count: number; clientNonce: string; until: number };
type Learned = { challenge: DigestChallenge; counter: Counter };
type OriginState = { name: string; revision: string; nonces: Map<string, Counter>; learned?: Learned; observed?: Learned };
type Authorization = NonNullable<ReturnType<typeof digestAuthorization>>;

export function digestRequests(store: ReturnType<typeof settingsStore>, allowDestination: Parameters<typeof readHttp>[4]) {
  const states = new Map<string, OriginState>();

  function prune(revisions: Record<string, string>) {
    for (const [key, { name, revision }] of states) if (revisions[name] !== revision) states.delete(key);
  }

  async function request(name: string, revision: string | undefined, profile: DigestProfile, endpoint: string,
    options: Parameters<typeof readHttp>[1], signal: Parameters<typeof readHttp>[2], wire: Parameters<typeof readHttp>[3],
    redact: (literals: string[]) => CredentialRedaction | undefined, extraCaPath: string | undefined,
    capture?: (exchange: CapturedExchange, literals?: string[]) => void) {
    let redaction = redact([]);
    if (!revision) return { response: "credential_unusable" as const, redaction };
    const start = monotonicNow();
    const expiresAt = start + options.timeoutMs;
    const origin = new URL(endpoint).origin;
    const policy = { verifyTls: true, requireHttps: true, extraCaPath, expiresAt };
    const key = JSON.stringify([name, revision, origin]);
    const isRead = readMethods.has(wire.method);
    const previous = states.get(key);
    if (!isRead && !previous) return { response: "digest_challenge_required" as const, redaction };
    const state = previous ?? { name, revision, nonces: new Map<string, Counter>() };
    // Bound the number of cached origins across all aliases and revisions.
    states.delete(key);
    states.set(key, state);
    if (states.size > maxOriginStates) states.delete(states.keys().next().value!);
    const active = () => states.get(key) === state;
    const inSpace = (challenge: DigestChallenge) => coversDigestTarget(challenge.spaces, wire.path);
    const counterKey = (challenge: DigestChallenge) => JSON.stringify([challenge.realm, challenge.nonce]);
    const erase = () => { delete state.learned; };
    const clearObserved = () => { delete state.observed; };
    const rejectNonce = (selected: Learned) => {
      const key = counterKey(selected.challenge);
      if (state.nonces.get(key) === selected.counter) state.nonces.delete(key);
      if (state.learned?.counter === selected.counter) erase();
      if (state.observed?.counter === selected.counter) clearObserved();
    };

    function counterFor(challenge: DigestChallenge) {
      const now = monotonicNow();
      for (const [key, counter] of state.nonces) if (counter.until <= now) state.nonces.delete(key);
      const key = counterKey(challenge);
      let counter = state.nonces.get(key);
      if (!counter) {
        if (state.nonces.size >= 32) state.nonces.delete(state.nonces.keys().next().value!);
        counter = { count: 0, clientNonce: randomBytes(16).toString("hex"), until: now + cacheMs };
        state.nonces.set(key, counter);
      }
      return counter;
    }

    const usable = ({ challenge, counter }: Learned) => state.nonces.get(counterKey(challenge)) === counter &&
      counter.until > monotonicNow();
    const sign = (selected: Learned) => {
      const { challenge, counter } = selected;
      if (!usable(selected) || counter.count >= 0xffffffff) return;
      const signed = digestAuthorization(profile, challenge, wire, counter.clientNonce, ++counter.count);
      if (signed && validRequestHeaders({ Authorization: signed.value })) return signed;
    };

    async function send(selected: Learned, signed: Authorization, stillUsable: () => boolean) {
      redaction = redact(signed.literals);
      const response = await readHttp(endpoint, { ...options, headers: { ...options.headers, Authorization: signed.value } }, signal, wire, allowDestination, {
        ...policy, matchesCredential: redaction?.matches,
        onExchange: capture && ((exchange) => capture(exchange, signed.literals)),
        beforeRequest: async (requestSignal) => {
          const latest = await waitForSignal(store.read(), requestSignal);
          return latest.kind === "ok" && latest.credentialRevisions[name] === revision && latest.settings.credentials[name]?.baseUrl === origin &&
            active() && stillUsable() && usable(selected);
        },
        onHeaders: (incoming) => { if (incoming.statusCode === 401) rejectNonce(selected); },
      });
      return { response: { ...response, responseTimeMs: monotonicNow() - start }, redaction };
    }

    if (!isRead) {
      const learned = state.learned;
      if (!learned || !inSpace(learned.challenge)) return { response: "digest_challenge_required" as const, redaction };
      const signed = sign(learned);
      if (!signed) {
        erase();
        return { response: "digest_challenge_required" as const, redaction };
      }
      return send(learned, signed, () => state.learned === learned);
    }

    let next: { selected: Learned; signed: Authorization } | undefined;
    const probe = await readHttp(endpoint, options, signal, wire, allowDestination, {
      ...policy, matchesCredential: redaction?.matches,
      onExchange: capture,
      onHeaders: (incoming) => {
        if (incoming.statusCode !== 401 || !active()) return;
        const challenge = selectDigestChallenge(incoming.headersDistinct["www-authenticate"] ?? [], origin, wire.path, profile.allowLegacyMd5);
        if (state.learned && inSpace(state.learned.challenge) && (!challenge || challenge.stale ||
          JSON.stringify(state.learned.challenge) !== JSON.stringify(challenge))) erase();
        if (state.observed && inSpace(state.observed.challenge) && (!challenge || challenge.stale ||
          JSON.stringify(state.observed.challenge) !== JSON.stringify(challenge))) clearObserved();
        if (!challenge) return;
        if (challenge.stale) state.nonces.delete(counterKey(challenge));
        const selected = { challenge, counter: counterFor(challenge) };
        const signed = sign(selected);
        if (!signed) return;
        state.observed = selected;
        next = { selected, signed };
        return true; // Do not wait for a challenge body that will never be returned.
      },
    });
    if (!next || probe.failure) return { response: probe, redaction };
    const { selected, signed } = next;
    const final = await send(selected, signed, () => true);
    if (active() && state.observed === selected && !final.response.failure && final.response.code !== null &&
      final.response.code >= 200 && final.response.code < 300 && usable(selected)) {
      state.learned = selected;
    }
    return final;
  }

  return { request, prune };
}