// The API's own FakeClerk (src/modules/identity/infrastructure/testing) as a stand-alone process: the platform-admin lookup
// (`GET /v1/users/:id`, `publicMetadata.role === "admin"`) is pointed at it through CLERK_API_URL.
//   node --import tsx e2e/stack/fake-clerk.ts <port> [<admin clerk user id> ...]
import { FakeClerk } from '../../src/modules/identity/infrastructure/testing/fake-clerk.js';

const [port, ...admins] = process.argv.slice(2);

const clerk = new FakeClerk();
for (const id of admins) clerk.makeAdmin(id);
await clerk.start(Number(port ?? 3312));
