// Preserve the existing collector's SQL and parser while substituting how it
// opens the source. Only the live build applies this loader to collectors.
const path = require('node:path');
module.exports = function localSourcePolicy(text) {
  const target = name => {
    const local = path.relative(path.dirname(this.resourcePath),path.join(__dirname,name)).split(path.sep).join('/');
    return JSON.stringify(local.startsWith('.') ? local : `./${local}`);
  };
  const source = text.replace(/(\bfrom\s+)(['"])node:sqlite\2/g,`$1${target('live-worker-sqlite.mjs')}`);
  return ['codex-perf.ts','t3code-grok-usage.ts'].includes(path.basename(this.resourcePath))
    ? source.replace(/(\bfrom\s+)(['"])node:fs\2/g,`$1${target('live-worker-source-fs.mjs')}`)
    : source;
};
