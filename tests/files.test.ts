import { describe, it, expect } from "vitest";
import { defaultOutputPath } from "../src/lib/io/files";

describe("suggested save path", () => {
  it.each([
    ["C:\\subs\\movie.srt", "C:\\subs\\movie.ar.srt"],
    ["/home/me/my.subs/movie.srt", "/home/me/my.subs/movie.ar.srt"],
    ["movie.en.srt", "movie.ar.srt"],
    ["movie.eng.srt", "movie.ar.srt"],
    ["movie.pt-BR.srt", "movie.ar.srt"],
    ["movie.zh-Hant.ass", "movie.ar.ass"],
    ["ep1.ssa", "ep1.ar.ssa"],
    ["en.srt", "en.ar.srt"],
    ["Say.No.srt", "Say.No.ar.srt"],
    ["cat.dog.srt", "cat.dog.ar.srt"],
    ["show.S01E02.1080p.srt", "show.S01E02.1080p.ar.srt"],
    ["movie.ar.srt", "movie.ar.ar.srt"],
  ])("%s -> %s", (source, target) => {
    expect(defaultOutputPath(source, "ar")).toBe(target);
  });
});
