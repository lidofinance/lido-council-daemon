// Writes build-info.json from the Docker build args BUILD_BRANCH and
// BUILD_COMMIT. The Dockerfile runs it only when BUILD_COMMIT is set.
const { writeFileSync } = require('node:fs');

const info = {
  branch: process.env.BUILD_BRANCH,
  commit: process.env.BUILD_COMMIT,
};

for (const [field, value] of Object.entries(info)) {
  if (!value) throw new Error(`BUILD_${field.toUpperCase()} is empty`);
}

writeFileSync('build-info.json', `${JSON.stringify(info)}\n`);
