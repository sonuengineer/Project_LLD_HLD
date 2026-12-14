// Deterministic seed catalogue: two fictional cities x ten restaurants, built from hand-written cuisine templates and
// a seeded random generator for positions, ratings and counts. Same code -> same ids, same prices, so the seed is
// idempotent (re-running it resets menus to these values) and tests can rely on the ids.
// All names are generic word combinations made up for this demo; dishes are common dish names.
import { intBetween, rng, type Cuisine, type ItemTag, type Menu, type MenuItem, type OptionGroup, type Restaurant } from "@mirvo/core";
import { listCities, offset } from "../geo/index.js";

type Preset =
  | "spice"
  | "portion"
  | "addonsIndian"
  | "addonsBurger"
  | "meal"
  | "pizzaSize"
  | "toppings"
  | "milk"
  | "sweetness"
  | "protein"
  | "dips";

/** [group name, min, max, [choice name, rupees]] -- prices in whole rupees here, converted to paise below. */
const PRESETS: Record<Preset, [string, number, number, [string, number][]]> = {
  spice: ["Spice level", 1, 1, [["Mild", 0], ["Medium", 0], ["Hot", 0]]],
  portion: ["Portion", 1, 1, [["Regular", 0], ["Large (serves 2)", 140]]],
  addonsIndian: ["Add-ons", 0, 3, [["Butter naan", 45], ["Jeera rice", 60], ["Cucumber raita", 35]]],
  addonsBurger: ["Extras", 0, 3, [["Cheese slice", 30], ["Fried egg", 25], ["Jalapenos", 20]]],
  meal: ["Make it a meal", 0, 1, [["Fries and a cold drink", 90]]],
  pizzaSize: ["Size", 1, 1, [["Regular 8 inch", 0], ["Medium 10 inch", 90], ["Large 12 inch", 150]]],
  toppings: ["Extra toppings", 0, 3, [["Olives", 40], ["Mushrooms", 40], ["Extra cheese", 50]]],
  milk: ["Milk", 1, 1, [["Regular milk", 0], ["Oat milk", 40], ["Almond milk", 40]]],
  sweetness: ["Sweetness", 1, 1, [["Regular", 0], ["Less sweet", 0], ["No sugar", 0]]],
  protein: ["Add protein", 0, 1, [["Tofu", 50], ["Paneer", 60], ["Grilled chicken", 80]]],
  dips: ["Dips", 0, 2, [["Mint mayo", 20], ["Chilli garlic", 20], ["Smoky chipotle", 25]]],
};

/** [name, description, rupees, tags, option presets] */
type Dish = [string, string, number, ItemTag[], Preset[]];

interface Template {
  cuisine: Cuisine;
  extraCuisine?: Cuisine;
  motif: string;
  names: [string, string];
  tagline: string;
  prep: number;
  sections: [string, Dish[]][];
}

const TEMPLATES: Template[] = [
  {
    cuisine: "North Indian",
    motif: "curry",
    names: ["Clay Pot Kitchen", "Lantern Tandoor"],
    tagline: "Tandoor classics and slow-cooked gravies",
    prep: 20,
    sections: [
      ["Starters", [
        ["Paneer tikka", "Cottage cheese cubes charred in the tandoor with peppers and onion", 289, ["veg", "popular"], ["spice"]],
        ["Hara bhara kebab", "Spinach and green pea patties, crisp outside and soft inside", 219, ["veg"], []],
        ["Chicken malai tikka", "Creamy, mildly spiced chicken skewers from the clay oven", 329, [], ["spice"]],
      ]],
      ["Mains", [
        ["Dal makhani", "Black lentils slow cooked overnight with butter and cream", 259, ["veg", "popular"], ["addonsIndian"]],
        ["Butter chicken", "Tandoori chicken in a smooth tomato and butter gravy", 349, ["popular"], ["spice", "addonsIndian"]],
        ["Kadai paneer", "Paneer tossed with capsicum in a coarse kadai masala", 299, ["veg", "spicy"], ["spice", "addonsIndian"]],
        ["Amritsari chole", "Chickpeas in a dark, tangy onion and tomato masala", 219, ["veg"], ["addonsIndian"]],
      ]],
      ["Breads", [
        ["Butter naan", "Soft leavened bread brushed with butter", 59, ["veg"], []],
        ["Garlic naan", "Naan topped with garlic and coriander", 79, ["veg"], []],
        ["Lachha paratha", "Flaky layered whole wheat bread", 69, ["veg"], []],
      ]],
    ],
  },
  {
    cuisine: "South Indian",
    motif: "dosa",
    names: ["Banana Leaf Tiffins", "Morning Tiffin Room"],
    tagline: "Crisp dosas, soft idlis and strong filter coffee",
    prep: 15,
    sections: [
      ["Tiffin", [
        ["Masala dosa", "Crisp rice crepe filled with spiced potato, with sambar and chutneys", 149, ["veg", "popular"], []],
        ["Ghee roast dosa", "Paper-thin dosa roasted in ghee until golden", 179, ["veg"], []],
        ["Idli, three pieces", "Steamed rice cakes with sambar and coconut chutney", 99, ["veg"], []],
        ["Medu vada, two pieces", "Crunchy lentil doughnuts with sambar", 109, ["veg"], []],
      ]],
      ["Meals", [
        ["Mini meals", "Rice, sambar, rasam, two poriyals, curd and papad", 229, ["veg"], []],
        ["Bisi bele bath", "Rice and lentils cooked with vegetables and a warm spice blend", 169, ["veg", "spicy"], []],
      ]],
      ["Drinks", [
        ["Filter coffee", "Decoction coffee with frothed milk", 59, ["veg", "popular"], ["sweetness"]],
        ["Spiced buttermilk", "Chilled buttermilk with ginger and curry leaves", 49, ["veg"], []],
      ]],
    ],
  },
  {
    cuisine: "Biryani",
    extraCuisine: "North Indian",
    motif: "biryani",
    names: ["Saffron Handi", "The Dum Pot"],
    tagline: "Layered dum biryani, sealed and slow cooked",
    prep: 25,
    sections: [
      ["Biryani", [
        ["Chicken dum biryani", "Long grain rice and marinated chicken layered and sealed in a handi", 299, ["popular"], ["portion", "spice"]],
        ["Mutton biryani", "Tender mutton pieces with saffron rice and fried onion", 389, [], ["portion"]],
        ["Vegetable dum biryani", "Seasonal vegetables and paneer with fragrant rice", 239, ["veg"], ["portion"]],
        ["Egg biryani", "Boiled eggs roasted in masala over biryani rice", 249, [], ["portion"]],
      ]],
      ["Sides", [
        ["Mirchi ka salan", "Green chillies in a peanut and sesame gravy", 79, ["veg", "spicy"], []],
        ["Burani raita", "Yoghurt with roasted garlic", 59, ["veg"], []],
      ]],
      ["Dessert", [
        ["Double ka meetha", "Bread pudding soaked in saffron milk with nuts", 99, ["veg"], []],
      ]],
    ],
  },
  {
    cuisine: "Chinese",
    motif: "noodles",
    names: ["Ginger Wok Corner", "Wok and Ember"],
    tagline: "Fiery wok tossed noodles, rice and starters",
    prep: 15,
    sections: [
      ["Starters", [
        ["Chilli paneer, dry", "Paneer tossed with peppers, soy and green chilli", 249, ["veg", "spicy"], ["spice"]],
        ["Crispy corn", "Golden fried corn with spring onion and pepper", 199, ["veg"], []],
        ["Chicken lollipop, six pieces", "Frenched wings fried crisp with a chilli dip", 289, [], []],
      ]],
      ["Noodles and rice", [
        ["Hakka noodles", "Wok tossed noodles with shredded vegetables", 199, ["veg", "popular"], ["protein"]],
        ["Schezwan fried rice", "Rice tossed in a hot schezwan sauce", 219, ["veg", "spicy"], ["protein"]],
        ["Vegetable manchurian, gravy", "Vegetable dumplings in a soy and garlic gravy", 229, ["veg"], []],
      ]],
      ["Soups", [
        ["Hot and sour soup", "Peppery, tangy broth with vegetables", 139, ["veg", "spicy"], []],
        ["Sweet corn soup", "Silky corn soup with a hint of pepper", 129, ["veg"], []],
      ]],
    ],
  },
  {
    cuisine: "Italian",
    motif: "pizza",
    names: ["Olive Oven", "Little Basil Pizzeria"],
    tagline: "Stone baked pizza and fresh pasta",
    prep: 20,
    sections: [
      ["Pizza", [
        ["Margherita", "Tomato, mozzarella and basil on a thin crust", 299, ["veg", "popular"], ["pizzaSize", "toppings"]],
        ["Farmhouse", "Capsicum, onion, tomato and sweet corn", 379, ["veg"], ["pizzaSize", "toppings"]],
        ["Pepper chicken", "Peppered chicken, red onion and jalapenos", 429, [], ["pizzaSize", "toppings"]],
      ]],
      ["Pasta", [
        ["Penne arrabbiata", "Penne in a spicy tomato and garlic sauce", 319, ["veg", "spicy"], ["protein"]],
        ["Spaghetti aglio olio", "Garlic, olive oil, chilli flakes and parsley", 299, ["veg"], ["protein"]],
        ["Mushroom fettuccine", "Ribbons of pasta in a creamy mushroom sauce", 349, ["veg"], []],
      ]],
      ["Sides and sweets", [
        ["Cheesy garlic bread", "Toasted bread with garlic butter and mozzarella", 169, ["veg"], []],
        ["Tiramisu cup", "Coffee soaked sponge with mascarpone cream", 199, ["veg"], []],
      ]],
    ],
  },
  {
    cuisine: "Thai",
    motif: "bowl",
    names: ["Lemongrass Bowl", "Kaffir Lime Kitchen"],
    tagline: "Fragrant curries, wok noodles and fresh salads",
    prep: 20,
    sections: [
      ["Curries", [
        ["Green curry with jasmine rice", "Coconut curry with basil, aubergine and green chilli", 359, ["veg", "spicy"], ["protein"]],
        ["Red curry with jasmine rice", "Coconut curry with bamboo shoots and red chilli", 359, ["veg", "spicy"], ["protein"]],
        ["Massaman curry", "Mild peanut curry with potatoes", 379, ["veg"], ["protein"]],
      ]],
      ["Wok", [
        ["Pad thai", "Rice noodles with tamarind, peanuts and bean sprouts", 329, ["veg", "popular"], ["protein"]],
        ["Basil fried rice", "Rice tossed with holy basil and chilli", 289, ["veg", "spicy"], ["protein"]],
      ]],
      ["Small plates", [
        ["Raw papaya salad", "Shredded papaya, lime, peanuts and chilli", 219, ["veg", "spicy"], []],
        ["Corn fritters", "Crisp corn cakes with sweet chilli sauce", 199, ["veg"], []],
      ]],
    ],
  },
  {
    cuisine: "Burgers",
    motif: "burger",
    names: ["Smash Corner", "Bun and Grill Co"],
    tagline: "Smashed patties, crisp fries and thick shakes",
    prep: 12,
    sections: [
      ["Burgers", [
        ["Classic smash burger", "Two smashed patties, cheese, pickles and house sauce", 249, ["popular"], ["addonsBurger", "meal"]],
        ["Crispy chicken burger", "Buttermilk fried chicken, slaw and mayo", 269, [], ["addonsBurger", "meal"]],
        ["Spiced potato burger", "Potato and pea patty with mint mayo", 179, ["veg"], ["addonsBurger", "meal"]],
        ["Mushroom melt burger", "Grilled mushroom, caramelised onion and cheese", 289, ["veg"], ["addonsBurger", "meal"]],
      ]],
      ["Sides", [
        ["Salted fries", "Thick cut fries with sea salt", 119, ["veg"], ["dips"]],
        ["Peri peri fries", "Fries dusted with peri peri spice", 139, ["veg", "spicy"], ["dips"]],
        ["Onion rings", "Beer-batter style onion rings", 139, ["veg"], ["dips"]],
      ]],
      ["Shakes", [
        ["Cold coffee shake", "Blended coffee with vanilla ice cream", 169, ["veg"], []],
        ["Chocolate shake", "Thick chocolate shake", 179, ["veg"], []],
      ]],
    ],
  },
  {
    cuisine: "Healthy",
    motif: "salad",
    names: ["Green Plate", "Daily Bowl"],
    tagline: "Balanced bowls, salads and cold pressed juices",
    prep: 12,
    sections: [
      ["Bowls", [
        ["Quinoa power bowl", "Quinoa, roasted vegetables, chickpeas and tahini", 329, ["veg", "popular"], ["protein"]],
        ["Mediterranean bowl", "Couscous, hummus, olives, cucumber and feta", 309, ["veg"], ["protein"]],
        ["Teriyaki chicken bowl", "Brown rice, teriyaki chicken and greens", 359, [], []],
      ]],
      ["Salads", [
        ["Greek salad", "Tomato, cucumber, olives, onion and feta", 269, ["veg"], ["protein"]],
        ["Roasted beet and feta", "Beetroot, rocket, walnuts and feta", 279, ["veg"], []],
      ]],
      ["Juices", [
        ["Green juice", "Spinach, apple, cucumber and lime", 159, ["veg"], []],
        ["Watermelon cooler", "Watermelon with mint and lime", 129, ["veg"], []],
      ]],
    ],
  },
  {
    cuisine: "Desserts",
    motif: "cake",
    names: ["Sugar Spoon", "Velvet Crumb"],
    tagline: "Cakes, Indian sweets and small batch ice cream",
    prep: 10,
    sections: [
      ["Cakes", [
        ["Chocolate truffle slice", "Dark chocolate sponge with ganache", 189, ["veg", "popular"], []],
        ["Baked cheesecake", "New York style with a biscuit base", 229, ["veg"], []],
        ["Red velvet jar", "Layers of red velvet and cream cheese frosting", 179, ["veg"], []],
      ]],
      ["Indian sweets", [
        ["Gulab jamun, two pieces", "Warm milk dumplings in rose syrup", 89, ["veg"], []],
        ["Rasmalai, two pieces", "Soft cheese discs in saffron milk", 119, ["veg"], []],
        ["Gajar halwa", "Slow cooked carrot pudding with nuts", 129, ["veg"], []],
      ]],
      ["Ice cream", [
        ["Dark chocolate scoop", "Rich, not too sweet", 99, ["veg"], []],
        ["Tender coconut scoop", "Made with fresh coconut", 99, ["veg"], []],
      ]],
    ],
  },
  {
    cuisine: "Cafe",
    extraCuisine: "Desserts",
    motif: "cup",
    names: ["Harbour Beans", "Valley Brew Room"],
    tagline: "Espresso, fresh bakes and all-day sandwiches",
    prep: 10,
    sections: [
      ["Coffee", [
        ["Cappuccino", "Double espresso with steamed milk foam", 149, ["veg", "popular"], ["milk", "sweetness"]],
        ["Cafe latte", "Espresso with a lot of steamed milk", 159, ["veg"], ["milk", "sweetness"]],
        ["Iced americano", "Espresso over ice and water", 139, ["veg"], []],
      ]],
      ["Bakes and sandwiches", [
        ["Butter croissant", "Flaky, baked every morning", 129, ["veg"], []],
        ["Banana walnut loaf", "Moist loaf slice with toasted walnuts", 119, ["veg"], []],
        ["Chicken pesto sandwich", "Grilled chicken, basil pesto and tomato on sourdough", 229, [], []],
      ]],
      ["Tea", [
        ["Masala chai", "Strong tea simmered with ginger and spices", 79, ["veg"], ["sweetness"]],
        ["Lemon iced tea", "Brewed black tea with lemon", 109, ["veg"], []],
      ]],
    ],
  },
];

export interface SeedCatalogue {
  restaurants: Restaurant[];
  menus: Menu[];
}

const CITY_PREFIX: Record<string, string> = { harbourline: "hb", "kestrel-valley": "kv" };
/** One restaurant per city starts closed, so the "closed" state is visible in the demo from the first minute. */
const CLOSED_AT_START: Record<string, number> = { harbourline: 5, "kestrel-valley": 8 };

function buildMenu(restaurantId: string, t: Template): Menu {
  const sections = t.sections.map(([name], i) => ({ id: `${restaurantId}-s${i + 1}`, name, sort: i + 1 }));
  const items: MenuItem[] = [];
  let n = 0;
  t.sections.forEach(([, dishes], si) => {
    for (const [name, description, rupees, tags, presets] of dishes) {
      n++;
      const itemId = `${restaurantId}-i${String(n).padStart(2, "0")}`;
      const optionGroups: OptionGroup[] = presets.map((p, gi) => {
        const [gName, min, max, choices] = PRESETS[p];
        const groupId = `${itemId}-g${gi + 1}`;
        return {
          id: groupId,
          name: gName,
          min,
          max,
          choices: choices.map(([cName, cRupees], ci) => ({ id: `${groupId}-c${ci + 1}`, name: cName, priceDelta: cRupees * 100 })),
        };
      });
      items.push({
        id: itemId,
        restaurantId,
        sectionId: sections[si]!.id,
        name,
        description,
        price: rupees * 100,
        isAvailable: true,
        imageKey: `dish:${t.motif}:${n}`,
        tags,
        version: 1,
        optionGroups,
      });
    }
  });
  return { restaurantId, sections, items };
}

export function buildSeedCatalogue(seed = 29): SeedCatalogue {
  const rand = rng(seed);
  const restaurants: Restaurant[] = [];
  const menus: Menu[] = [];
  listCities().forEach((city, cityIndex) => {
    TEMPLATES.forEach((t, i) => {
      const id = `${CITY_PREFIX[city.id]}-${String(i + 1).padStart(2, "0")}`;
      // Spread restaurants on a rough ring 0.5-3 km around the centre.
      const angle = (i / TEMPLATES.length) * 2 * Math.PI + rand() * 0.4;
      const radius = intBetween(rand, 500, 3000);
      const pos = offset(city.centerLat, city.centerLng, Math.round(Math.cos(angle) * radius), Math.round(Math.sin(angle) * radius));
      restaurants.push({
        id,
        cityId: city.id,
        name: t.names[cityIndex % 2]!,
        cuisines: t.extraCuisine ? [t.cuisine, t.extraCuisine] : [t.cuisine],
        lat: pos.lat,
        lng: pos.lng,
        isOpen: CLOSED_AT_START[city.id] !== i + 1,
        prepMinutesDefault: t.prep,
        rating10: intBetween(rand, 38, 48),
        ratingCount: intBetween(rand, 120, 2400),
        imageKey: `art:${t.motif}:${intBetween(rand, 0, 359)}`,
        tagline: t.tagline,
      });
      menus.push(buildMenu(id, t));
    });
  });
  return { restaurants, menus };
}
