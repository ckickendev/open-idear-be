require("ts-node/register");
/**
 * A cover search asks Pixabay for photos only. Offline.
 * Run: node -r ts-node/register tests/pixabayPhotos.test.js
 */
const assert = require("assert");
process.env.PIXABAY_API_KEY = "test";
const { pixabayProvider } = require("../services/imageSearch/pixabay.provider");

async function main() {
  let type;
  const hit = { id: 1, tags: "coffee, cup", webformatURL: "https://cdn.pixabay.com/a.jpg", pageURL: "https://pixabay.com/a" };
  global.fetch = async (url) => {
    type = new URL(url).searchParams.get("image_type");
    return { ok: true, json: async () => ({ hits: [{ ...hit, type: "photo" }, { ...hit, id: 2, type: "illustration" }] }) };
  };
  const [photo, drawing] = await pixabayProvider.searchImages({ query: "coffee", visualType: "photo" });
  assert.strictEqual(type, "photo");
  assert.strictEqual(photo.alt, "coffee, cup");
  assert.strictEqual(drawing.alt, "coffee, cup illustration");
  await pixabayProvider.searchImages({ query: "coffee", visualType: "diagram" });
  assert.strictEqual(type, "illustration");
  await pixabayProvider.searchImages({ query: "coffee" });
  assert.strictEqual(type, "all");
}

main().then(
  () => { console.log("Pixabay photo tests passed"); process.exit(0); },
  (error) => { console.error(error); process.exit(1); }
);
