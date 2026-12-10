// Loaded into the API process with `node --import`. The API calls Pagar.me, Clerk and Vercel at their own addresses (there is
// no base-URL setting for any of them), so in the e2e stack those calls are redirected to the local fakes (same paths):
//   - Pagar.me builds its URL from the secret key (sk_test_* -> sdx-api.pagar.me, otherwise api.pagar.me): both hosts are matched.
//   - api.clerk.com (the platform admin lookup) goes to the fake Clerk; left unset, the real Clerk is used.
//   - api.vercel.com (custom domains) goes to the fake Vercel.
// Nothing in the API repository is modified.
const targets = [
  { host: /^(sdx-)?api\.pagar\.me$/, to: process.env.E2E_PAGARME_FAKE_URL },
  { host: /^api\.clerk\.com$/, to: process.env.E2E_CLERK_FAKE_URL },
  { host: /^api\.vercel\.com$/, to: process.env.E2E_VERCEL_FAKE_URL },
].filter((target) => target.to);

if (targets.length > 0) {
  const original = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(raw);
    const target = targets.find((candidate) => candidate.host.test(url.hostname));
    if (target) return original(`${target.to}${url.pathname}${url.search}`, init);
    return original(input, init);
  };
}
