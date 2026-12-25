/** `/media/v2/folders` must reach the folder handler, not `/media/v2/:id`. Runs without a database. */
require("ts-node/register");
const assert = require("node:assert/strict");
const MediaAssetController = require("../controllers/mediaAsset.controller");

const controller = new MediaAssetController();
const router = controller._router;
const firstMatch = (method, path) => {
  for (const { route } of router.stack) {
    if (!route?.methods[method]) continue;
    const pattern = new RegExp(`^${route.path.replace(/:\w+/g, "[^/]+")}$`);
    if (pattern.test(path)) return route.path;
  }
  return null;
};

if (router.stack.length === 0) controller.initController();

assert.equal(firstMatch("get", "/media/v2/folders"), "/media/v2/folders");
assert.equal(firstMatch("get", "/media/v2/64b000000000000000000001"), "/media/v2/:id");
assert.equal(firstMatch("get", "/media/v2/search"), "/media/v2/search");
assert.equal(firstMatch("delete", "/media/v2/folders/64b000000000000000000001"), "/media/v2/folders/:id");
console.log("mediaFolderRoute: 4 checks passed");
process.exit(0);
