# Security policy

## Supported versions

Only the latest release (the `main` branch) receives security fixes.

| Version | Supported |
|---|---|
| `main` / latest release | Yes |
| Older releases | No |

## Reporting a vulnerability

**Do not open a public issue for security problems.**

Report privately through GitHub: *Security* tab > *Report a vulnerability* (private vulnerability reporting), or contact
the repository owners listed in the repository's *Security* tab.

Please include what you found, how to reproduce it (requests, tenant/role involved, affected version or commit), and the
impact you expect. Never include real customer data, credentials or order tokens: use test accounts.

What to expect:

- acknowledgement within 3 business days;
- an initial assessment (severity, affected versions) within 7 days;
- a fix or mitigation plan communicated before any public disclosure; we credit reporters who want it.

## Scope notes

This API is multi-tenant: any way to read or change another tenant's data, bypass row-level security, escalate a role,
forge a webhook (Clerk, Pagar.me, Stripe, Evolution), leak a secret or an order token, or make the server reach internal
addresses (SSRF) is in scope and treated as high severity. The authenticated MCP server (`/mcp`) is in scope too: accepting a
token that was not issued for this resource, acting in a company the user does not belong to or whose owner did not enable
AI access, reaching a tool outside the user's role, or any tool that moves money or changes who has access.

Secrets are never committed: configuration comes from the environment (see `.env.example`). If you find a committed
secret, report it the same way so it can be rotated.
