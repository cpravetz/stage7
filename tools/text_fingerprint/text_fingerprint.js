'use strict';

/**
 * Folder-hosted code tool: text fingerprinting with a keyed HMAC.
 *
 * This file is the tool's whole implementation. ToolManifestLoader reads it at
 * load, inlines it as manifest.sourceCode, and dispatch runs it through the
 * CodeExecutor sandbox — the same path runtime-built plugins travel. It is a
 * real source file, not a shim: nothing here requires a compiled service
 * build, and the folder is portable by construction.
 *
 * Host contract (docs/ADK/TOOL-HOST-API.md): the sandbox prelude injects
 * `__tool_input`, `__skill_credentials`, and `__getCredential(logicalKey)`.
 * The tool prints exactly one JSON object to stdout; that object becomes the
 * execution output.
 */

const crypto = require('crypto');

const text = String(__tool_input.text || '');
const algorithm = String(__tool_input.algorithm || 'sha256');

const SUPPORTED = ['sha256', 'sha512'];

if (!SUPPORTED.includes(algorithm)) {
  process.stdout.write(JSON.stringify({
    success: false,
    error: `Unsupported algorithm '${algorithm}'. Supported: ${SUPPORTED.join(', ')}`,
  }));
} else {
  const signingKey = __getCredential('signingKey');
  if (!signingKey) {
    process.stdout.write(JSON.stringify({
      success: false,
      error: 'Missing credential: signingKey (configure it on the tool before use)',
    }));
  } else {
    const fingerprint = crypto
      .createHmac(algorithm, signingKey)
      .update(text)
      .digest('hex');
    process.stdout.write(JSON.stringify({
      success: true,
      text,
      algorithm,
      fingerprint,
    }));
  }
}
