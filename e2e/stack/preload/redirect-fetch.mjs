// Loaded into the API process with `node --import`. The Pagar.me adapter builds its URL from the secret key
// (sk_test_* -> sdx-api.pagar.me, otherwise api.pagar.me) and has no base-URL setting, so in the e2e stack those calls are
// redirected to the local fake (same paths), whatever the key: both hosts are matched. Nothing in the API repository is modified.
// (Vercel needs no redirect: the domain adapter honours VERCEL_API_URL.)
const pagarme = process.env.E2E_PAGARME_FAKE_URL;

if (pagarme) {
  const original = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(raw);
    if (/^(sdx-)?api\.pagar\.me$/.test(url.hostname)) return original(`${pagarme}${url.pathname}${url.search}`, init);
    return original(input, init);
  };
}
