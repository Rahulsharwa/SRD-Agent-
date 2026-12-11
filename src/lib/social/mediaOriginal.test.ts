import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { mediaFrom } from "./mapping";
import { buildCreatePost } from "./publishing";

// A Baserow file field also carries resized thumbnails. A post must send the
// original file (e.g. a 1080 x 1350 portrait), never a thumbnail, so the
// platform gets the full image at its own aspect ratio.
const ORIGINAL = "https://files.example.com/user_files/abc_portrait.png";
const baserowFile = {
  url: ORIGINAL,
  visible_name: "portrait.png",
  mime_type: "image/png",
  is_image: true,
  image_width: 1080,
  image_height: 1350,
  thumbnails: {
    tiny: { url: "https://files.example.com/thumbnails/tiny/abc_portrait.png", width: null, height: 21 },
    small: { url: "https://files.example.com/thumbnails/small/abc_portrait.png", width: 48, height: 48 },
    card_cover: { url: "https://files.example.com/thumbnails/card_cover/abc_portrait.png", width: 300, height: 160 },
  },
};

describe("social media goes out as the original file", () => {
  test("a Baserow file uses its original URL, not a thumbnail", () => {
    assert.deepEqual(mediaFrom([baserowFile]), [{ url: ORIGINAL, name: "portrait.png", type: "image" }]);
  });

  test("every platform posts that URL unchanged", () => {
    for (const platform of ["linkedin", "instagram", "facebook", "twitter", "googlebusiness"] as const) {
      const body = buildCreatePost({ platform, title: "T", caption: "C", hashtags: "", cta: "", media: mediaFrom([baserowFile]) }, "acc");
      assert.deepEqual(body.mediaItems, [{ type: "image", url: ORIGINAL }], platform);
    }
  });
});
