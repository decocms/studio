import { describe, expect, it } from "bun:test";
import { posterSiblingKey } from "./poster-sibling";

const image = { type: "string", format: "image-uri" } as const;
const video = { type: "string", format: "video-uri" } as const;

describe("posterSiblingKey", () => {
  it("takes the one poster image", () => {
    expect(posterSiblingKey("src", { src: video, poster: image })).toBe(
      "poster",
    );
  });

  it("pairs posters with videos by suffix", () => {
    const properties = {
      videoDesktop: video,
      videoMobile: video,
      posterDesktop: image,
      posterMobile: image,
    };
    expect(posterSiblingKey("videoMobile", properties)).toBe("posterMobile");
    expect(posterSiblingKey("videoDesktop", properties)).toBe("posterDesktop");
  });

  it("finds none without a poster image", () => {
    expect(
      posterSiblingKey("video", {
        video,
        image,
        poster: { type: "string" },
      }),
    ).toBeNull();
  });
});
