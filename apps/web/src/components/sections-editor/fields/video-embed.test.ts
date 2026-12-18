import { expect, test } from "bun:test";
import { videoEmbedUrl } from "./video-embed";

test("YouTube links become the privacy-enhanced player", () => {
  const embed = "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ";
  for (const link of [
    "https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=10s",
    "https://youtu.be/dQw4w9WgXcQ",
    "https://m.youtube.com/shorts/dQw4w9WgXcQ",
    "https://www.youtube.com/embed/dQw4w9WgXcQ",
  ]) {
    expect(videoEmbedUrl(link)).toBe(embed);
  }
});

test("Vimeo links become the Vimeo player", () => {
  expect(videoEmbedUrl("https://vimeo.com/76979871")).toBe(
    "https://player.vimeo.com/video/76979871",
  );
  expect(videoEmbedUrl("https://vimeo.com/channels/staffpicks/76979871")).toBe(
    "https://player.vimeo.com/video/76979871",
  );
  expect(videoEmbedUrl("https://player.vimeo.com/video/76979871")).toBe(
    "https://player.vimeo.com/video/76979871",
  );
});

test("direct files, other hosts and junk are not embeds", () => {
  for (const value of [
    "https://assets.example.com/site/2026/12/hero.mp4",
    "https://youtube.com.evil.example/watch?v=dQw4w9WgXcQ",
    "https://www.youtube.com/watch?v=<script>",
    "javascript:alert(1)",
    "/assets/hero.mp4",
    "",
  ]) {
    expect(videoEmbedUrl(value)).toBeNull();
  }
});
