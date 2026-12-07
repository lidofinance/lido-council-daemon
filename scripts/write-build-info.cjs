// Writes build-info.json from the Docker build args.
// A version longer than 31 bytes does not fit into a guardian message.
const { writeFileSync } = require('node:fs');

const info = {
  version: process.env.BUILD_VERSION,
  branch: process.env.BUILD_BRANCH,
  commit: process.env.BUILD_COMMIT,
};

for (const [field, value] of Object.entries(info)) {
  if (!value) throw new Error(`BUILD_${field.toUpperCase()} is empty`);
}
if (Buffer.byteLength(info.version) > 31) {
  throw new Error('BUILD_VERSION is longer than 31 bytes');
}

writeFileSync('build-info.json', JSON.stringify(info));
