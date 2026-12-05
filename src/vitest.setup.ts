// Runs before every test file (vite.config.ts test.setupFiles).
//
// No test reaches DynamoDB through a lifecycle-lease mark it did not ask for
// (Go spawn's rule for its own test binaries, spawn#968): every EC2Provider a
// test constructs gets a lease-client factory that returns none, so its marks
// are skipped silently. A test of the lease installs its own clients with
// overrideLeaseClients and restores this one after.
import { afterEach } from "vitest";
import { overrideLeaseClients } from "./aws/lifecyclemark.js";

const none = () => () => undefined;
overrideLeaseClients(none);
afterEach(() => {
  overrideLeaseClients(none);
});
