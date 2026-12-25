// Alt text and caption suggestions, and covers that cannot be made.
// Run: node -r ts-node/register tests/imageText.test.js
process.env.CLOUDINARY_CLOUD_NAME = "our-cloud";
process.env.CLOUDINARY_API_KEY = "test";

const assert = require("node:assert/strict");
const { test, after } = require("node:test");
const axiosModule = require("axios");
const axios = axiosModule.default || axiosModule;
const sharp = require("sharp");
const cloudinary = require("../utils/cloudinary");
const { providerRegistry } = require("../ai");
const { imageTextService, canReadImage } = require("../services/imageText.service");
const { PublisherCoverImageService } = require("../ai/publisher/publisherCoverImage.service");

after(() => setImmediate(() => process.exit()));

const IMAGE = "https://res.cloudinary.com/our-cloud/image/upload/a.png";

test("only our own images and approved stock sites are opened", () => {
  assert.equal(canReadImage(IMAGE), true);
  assert.equal(canReadImage("https://images.unsplash.com/photo-1"), true);
  for (const url of [
    "https://res.cloudinary.com/someone-else/image/upload/a.png",
    "https://res.cloudinary.com/our-cloud/../someone-else/a.png",
    "http://res.cloudinary.com/our-cloud/a.png",
    "https://res.cloudinary.com:8443/our-cloud/a.png",
    "https://169.254.169.254/latest/meta-data",
    "http://localhost:5001/x.png",
    "file:///etc/passwd",
    "data:image/png;base64,AAAA",
    "not a url",
  ]) {
    assert.equal(canReadImage(url), false, url);
  }
});

test("sends a small JPEG with language and context, and cleans the answer", async (t) => {
  const png = await sharp({ create: { width: 3000, height: 1500, channels: 4, background: "#336699" } }).png().toBuffer();
  let request;
  let sent;
  t.mock.method(axios, "get", async (_url, options) => {
    request = options;
    return { data: png, headers: { "content-type": "image/png" } };
  });
  t.mock.method(providerRegistry, "getDefault", () => ({
    generateJSON: async (messages, options) => {
      sent = { messages, options };
      return { data: { altText: "  Tủ <b>máy chủ</b>\n màu xanh ", caption: "từ ".repeat(200) } };
    },
  }));

  const result = await imageTextService.suggest({ imageUrl: IMAGE, locale: "vi", context: "Bộ nhớ đệm", userId: "u1" });
  assert.equal(result.alt, "Tủ máy chủ màu xanh");
  assert.ok(result.caption.length <= 300 && result.caption.endsWith("…"));
  assert.equal(request.maxRedirects, 0);
  assert.equal(sent.options.model, "vision");

  const [text, image] = sent.messages[1].content;
  assert.match(text.text, /Vietnamese/);
  assert.match(text.text, /Bộ nhớ đệm/);
  const meta = await sharp(Buffer.from(image.base64Data, "base64")).metadata();
  assert.deepEqual([meta.format, meta.width, meta.height], ["jpeg", 1024, 512]);
});

test("an image that cannot be opened is reported as such", async (t) => {
  t.mock.method(axios, "get", async () => {
    throw new Error("404");
  });
  const unreadable = { name: "ImageNotReadableError", code: "IMAGE_NOT_READABLE" };
  await assert.rejects(imageTextService.suggest({ imageUrl: IMAGE, locale: "en", userId: "u1" }), unreadable);
  await assert.rejects(
    imageTextService.suggest({ imageUrl: "https://example.com/a.png", locale: "en", userId: "u1" }),
    unreadable,
  );
});

test("a cover that AI cannot make is an error, not a stock photo", async (t) => {
  t.mock.method(cloudinary.uploader, "upload", (_url, _options, done) => done(new Error("503")));
  await assert.rejects(
    new PublisherCoverImageService().generateAndSaveCoverImage({ title: "Any", customPrompt: "x", source: "ai" }),
    { code: "IMAGE_PROVIDER_UNAVAILABLE", status: 503 },
  );
});
