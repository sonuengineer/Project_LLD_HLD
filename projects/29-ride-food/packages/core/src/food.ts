// Food catalogue types shared by the server, the SDK and the apps.
import type { Minor } from "./money.js";

export type Cuisine =
  | "North Indian"
  | "South Indian"
  | "Biryani"
  | "Chinese"
  | "Italian"
  | "Thai"
  | "Burgers"
  | "Healthy"
  | "Desserts"
  | "Cafe";

export const CUISINES: readonly Cuisine[] = [
  "North Indian",
  "South Indian",
  "Biryani",
  "Chinese",
  "Italian",
  "Thai",
  "Burgers",
  "Healthy",
  "Desserts",
  "Cafe",
];

export type ItemTag = "veg" | "spicy" | "popular";

export interface OptionChoice {
  id: string;
  name: string;
  priceDelta: Minor;
}

export interface OptionGroup {
  id: string;
  name: string;
  /** Choices the eater must pick at least / at most (min 0 = optional). */
  min: number;
  max: number;
  choices: OptionChoice[];
}

export interface MenuItem {
  id: string;
  restaurantId: string;
  sectionId: string;
  name: string;
  description: string;
  price: Minor;
  isAvailable: boolean;
  imageKey: string;
  tags: ItemTag[];
  version: number;
  optionGroups: OptionGroup[];
}

export interface MenuSection {
  id: string;
  name: string;
  sort: number;
}

export interface Menu {
  restaurantId: string;
  sections: MenuSection[];
  items: MenuItem[];
}

export interface Restaurant {
  id: string;
  cityId: string;
  name: string;
  cuisines: Cuisine[];
  lat: number;
  lng: number;
  isOpen: boolean;
  prepMinutesDefault: number;
  /** Stars x 10 (43 = 4.3), synthetic. Integer so nothing float-shaped is stored. */
  rating10: number;
  ratingCount: number;
  imageKey: string;
  tagline: string;
}

export interface Place {
  id: string;
  cityId: string;
  label: string;
  district: string;
  lat: number;
  lng: number;
}

export interface City {
  id: string;
  name: string;
  centerLat: number;
  centerLng: number;
  places: Place[];
}
