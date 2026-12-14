// Generated display names from neutral word lists (no user-chosen names anywhere: nothing a visitor types is shown
// to another visitor).
import { pick, type Rand } from "@mirvo/core";

const ADJECTIVES = ["Calm", "Bright", "Swift", "Gentle", "Lucky", "Quiet", "Sunny", "Brave", "Clever", "Kind", "Merry", "Steady"];
const NOUNS = ["Otter", "Heron", "Falcon", "Panda", "Lynx", "Robin", "Koala", "Badger", "Dolphin", "Sparrow", "Tiger", "Owl"];

export function guestName(rand: Rand): string {
  return `${pick(rand, ADJECTIVES)} ${pick(rand, NOUNS)}`;
}
