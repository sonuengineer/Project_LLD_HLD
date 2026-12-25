import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { FoodArt, photoFor } from "../src/components/FoodArt";
import { PHOTO_FILES } from "../src/lib/photo-list";
import { renderApp } from "./harness";

const DIR = "apps/food-web/public/photos/";

describe("food photos", () => {
  it("every listed photo is there, with an author, an open licence and a source", () => {
    const credits = JSON.parse(readFileSync(`${DIR}credits.json`, "utf8")) as { file: string; author: string; license: string; licenseUrl: string; source: string }[];
    expect(new Set(credits.map((c) => c.file))).toEqual(new Set([...PHOTO_FILES].map((f) => `${f}.webp`)));
    for (const c of credits) {
      expect(existsSync(DIR + c.file), c.file).toBe(true);
      expect(c.author).not.toBe("");
      expect(c.license).toMatch(/^(CC0|CC BY|CC BY-SA|PDM)\b/);
      expect(c.licenseUrl).toMatch(/^https:/);
      expect(c.source).toMatch(/^https:/);
    }
  });

  it("falls back to the drawing without a photo, and when a photo does not load", () => {
    expect(photoFor("dish:curry:1")).toBe("/photos/dish-curry-1.webp");
    expect(photoFor("dish:noodles:2")).toBeNull();
    const none = render(<FoodArt imageKey="dish:noodles:2" />);
    expect(none.container.querySelector("svg")).not.toBeNull();
    const { container } = render(<FoodArt imageKey="dish:curry:1" />);
    fireEvent.error(container.querySelector("img")!);
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("svg")).not.toBeNull();
  });

  it("the credits page says so when the list does not load", async () => {
    renderApp("/credits");
    expect(screen.getByRole("heading", { name: "Photo credits" })).toBeInTheDocument();
    expect(await screen.findByText("Could not load the credits")).toBeInTheDocument();
  });
});
