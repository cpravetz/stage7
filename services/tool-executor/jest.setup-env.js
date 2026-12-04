/**
 * Runs once per test file (jest setupFiles), before the suite modules load.
 *
 * With the OD-25 resolution rule, skills that run without any persistence
 * env var fall back to the persistent native default (~/.stage7 under the
 * user's home). Suites that execute such skills without pinning a variable
 * would read and write the developer's real assistant home — durable state
 * a later run then sees (a tracker test that expects to store a new
 * application finds last run's instead). Point HOME at a fresh temp dir per
 * test file so the native fallback lands somewhere ephemeral. Suites that
 * pin ASSISTANT_HOME or a skill-declared variable are unaffected: explicit
 * env still wins over the HOME-derived default.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'stage7-jest-home-'));
// The runtime mirrors every store save into a fixed global collection store;
// parallel jest workers would otherwise race on /tmp/stage7-store (a skill
// with a deterministic record id rewrites the file while another worker's
// loaded copy goes stale -> _rev conflict). One per test file.
process.env.STAGE7_GLOBAL_STORE_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'stage7-jest-global-store-'),
);
