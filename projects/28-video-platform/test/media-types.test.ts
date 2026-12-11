// Accepted types: MIME allow-list, the extension fallback for an empty type, kind, stored extension, titles and
// download names.
import { describe, expect, it } from "vitest";
import { downloadName, extensionOf, kindOf, resolveMimeType, storedExtension, titleFromFileName } from "../src/media-types.js";

describe("resolveMimeType", () => {
  it.each([
    "video/webm;codecs=vp8,opus",
    "video/mp4;codecs=avc1,mp4a.40.2",
    "video/mp4",
    "video/quicktime",
    "video/3gpp",
    "video/x-matroska",
    "image/jpeg",
    "image/png",
    "image/webp",
    "image/heic",
    "image/heif",
    "image/gif",
    "IMAGE/HEIC",
  ])("accepts %s as given", (t) => {
    expect(resolveMimeType(t, "whatever.bin")).toBe(t);
  });

  it.each([
    ["clip.MOV", "video/quicktime"],
    ["clip.mp4", "video/mp4"],
    ["clip.m4v", "video/mp4"],
    ["clip.webm", "video/webm"],
    ["clip.3gp", "video/3gpp"],
    ["clip.mkv", "video/x-matroska"],
    ["IMG_0001.HEIC", "image/heic"],
    ["x.heif", "image/heif"],
    ["x.jpeg", "image/jpeg"],
    ["x.JPG", "image/jpeg"],
    ["x.png", "image/png"],
    ["x.webp", "image/webp"],
    ["x.gif", "image/gif"],
    ["dir/with.dots/x.mov", "video/quicktime"],
  ])("an empty type falls back to the extension: %s -> %s", (name, want) => {
    expect(resolveMimeType("", name)).toBe(want);
    expect(resolveMimeType(undefined, name)).toBe(want);
    expect(resolveMimeType("   ", name)).toBe(want);
  });

  it.each([
    ["image/svg+xml", "x.svg"],
    ["image/tiff", "x.tif"],
    ["text/html", "x.mp4"], // a non-empty type is never overridden by the extension
    ["audio/mpeg", "x.mp3"],
    ["image/jpeg;x=1", "x.jpg"], // photos take no parameters
    ["video/avi", "x.avi"],
    ["", "x.svg"],
    ["", "x.exe"],
    ["", "noextension"],
    ["", "x."],
    ["", undefined],
    [42, "x.mp4"],
    ["video/mp4;codecs=" + "a".repeat(200), "x.mp4"],
  ])("refuses %j (file %j)", (t, name) => {
    expect(resolveMimeType(t, name)).toBeNull();
  });
});

describe("kind, extension, names", () => {
  it("kind and stored extension follow the base type", () => {
    expect(kindOf("image/heic")).toBe("photo");
    expect(kindOf("video/quicktime")).toBe("video");
    expect(kindOf("video/webm;codecs=vp8")).toBe("video");
    expect(storedExtension("video/quicktime")).toBe("mov");
    expect(storedExtension("video/x-matroska")).toBe("mkv");
    expect(storedExtension("video/3gpp")).toBe("3gp");
    expect(storedExtension("video/webm;codecs=vp8,opus")).toBe("webm");
    expect(storedExtension("video/mp4;codecs=avc1")).toBe("mp4");
    expect(storedExtension("image/jpeg")).toBe("jpg");
    expect(storedExtension("IMAGE/HEIC")).toBe("heic");
    expect(storedExtension("application/x-nope")).toBe("bin");
    expect(extensionOf("a.b.C")).toBe("c");
    expect(extensionOf("none")).toBeNull();
  });

  it("titles from file names drop the extension and any path", () => {
    expect(titleFromFileName("IMG_1234.MOV")).toBe("IMG_1234");
    expect(titleFromFileName("C:\\fakepath\\Holiday 2026.mp4")).toBe("Holiday 2026");
    expect(titleFromFileName("a\u0007b.jpg")).toBe("ab");
    expect(titleFromFileName("x".repeat(300) + ".jpg")).toHaveLength(200);
  });

  it("download names are header-safe", () => {
    expect(downloadName("Beach day", "image/heic", "id")).toBe("Beach day.heic");
    expect(downloadName('a"b\r\nc/..\\d', "image/jpeg", "id")).toBe("a_b__c_.._d.jpg");
    expect(downloadName("", "image/png", "abc")).toBe("abc.png");
    expect(downloadName("...", "image/png", "abc")).toBe("abc.png");
    expect(downloadName("\u00e9t\u00e9", "image/gif", "abc")).toBe("_t_.gif");
  });
});
