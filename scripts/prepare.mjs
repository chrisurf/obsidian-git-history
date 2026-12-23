// Installs the git hooks after `npm install`, and does nothing where husky is
// not there to install them.
//
// husky is a dev dependency. An install that leaves dev dependencies out
// (`npm ci --omit=dev`, as the Obsidian community review's source scan can run
// it) still runs `prepare`, and a bare `husky` there exits 127 and fails the
// whole install. Hooks only matter in a clone someone commits from, so a
// missing husky is a reason to skip, not to fail.
let husky;
try {
  husky = (await import("husky")).default;
} catch {
  process.exit(0);
}
const message = husky();
if (message) console.log(message);
