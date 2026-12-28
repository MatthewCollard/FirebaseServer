"use strict";

/* eslint-disable require-jsdoc, valid-jsdoc */
const MAX_INGREDIENT_SEARCHES = 18;
const FOOD_GROUPS = {
  dairy: ["milk", "buttermilk", "cheese", "butter", "cream", "yogurt", "whey"],
  seafood: [
    "fish", "salmon", "tuna", "cod", "shrimp", "prawn", "crab", "lobster",
    "mussel", "clam", "scallop", "oyster",
  ],
};

/** Normalize ingredient names for joining plans to store results. */
function normalizeIngredient(name) {
  return String(name)
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .trim();
}

/** Match ingredient phrases while treating common plural forms alike. */
function matchesIngredient(food, ingredient) {
  const normalizeWords = (value) =>
    normalizeIngredient(value).split(" ").map((word) => {
      if (word.length > 4 && word.endsWith("ies")) {
        return `${word.slice(0, -3)}y`;
      }
      if (word.length > 3 && word.endsWith("s") &&
          !["asparagus", "citrus", "hummus", "molasses"].includes(word)) {
        return word.slice(0, -1);
      }
      return word;
    });
  const actual = normalizeWords(ingredient);
  const key = normalizeIngredient(food);
  const terms = FOOD_GROUPS[key] || [food];
  return terms.some((term) => {
    const wanted = normalizeWords(term);
    return wanted.length > 0 && wanted.length <= actual.length &&
      actual.some((_, index) =>
        wanted.every((word, offset) => actual[index + offset] === word),
      );
  });
}

/** Validate, deduplicate, and cross-check user food preferences. */
function normalizePreferences(includeFoods = [], avoidFoods = []) {
  const normalizeList = (foods, label) => {
    if (!Array.isArray(foods) || foods.length > 12) {
      throw new Error(`Choose up to 12 foods to ${label}.`);
    }
    const seen = new Set();
    return foods.map((food) => {
      if (typeof food !== "string" || food.trim().length < 2 ||
          food.trim().length > 50 ||
          !/^[\p{L}\p{N} .,'&()-]+$/u.test(food.trim())) {
        throw new Error(
            `Each food to ${label} must be 2 to 50 letters or characters.`,
        );
      }
      const name = food.trim();
      const key = normalizeIngredient(name);
      if (seen.has(key)) return null;
      seen.add(key);
      return name;
    }).filter(Boolean);
  };
  const included = normalizeList(includeFoods, "include");
  const avoided = normalizeList(avoidFoods, "avoid");
  const conflicts = included.filter((food) =>
    avoided.some((excluded) => matchesIngredient(food, excluded)),
  );
  if (conflicts.length) {
    throw new Error(
        `Choose whether to include or avoid: ${conflicts.join(", ")}.`,
    );
  }
  return {
    includeFoods: included,
    avoidFoods: avoided,
  };
}

/** Validate an OpenAI plan and normalize its recipes and basket. */
function normalizeDraft(value, dayCount, preferences = {}) {
  if (!value || !Array.isArray(value.days) ||
      value.days.length !== dayCount ||
      !Array.isArray(value.shoppingList)) {
    throw new Error("The generated plan has an invalid shape.");
  }

  const seenDays = new Set();
  const ingredients = new Set();
  const days = value.days.map((day) => {
    if (!Number.isInteger(day.dayOffset) || day.dayOffset < 0 ||
        day.dayOffset >= dayCount || seenDays.has(day.dayOffset)) {
      throw new Error("The generated plan has invalid or duplicate dates.");
    }
    seenDays.add(day.dayOffset);
    return {
      dayOffset: day.dayOffset,
      lunch: normalizeRecipe(day.lunch, ingredients),
      dinner: normalizeRecipe(day.dinner, ingredients),
    };
  });

  if (seenDays.size !== dayCount) {
    throw new Error("The generated plan is missing one or more days.");
  }
  if (ingredients.size > MAX_INGREDIENT_SEARCHES) {
    throw new Error(
        `This plan needs prices for ${ingredients.size} ingredients; ` +
        `the live-price limit is ${MAX_INGREDIENT_SEARCHES}.`,
    );
  }

  const allIngredients = days.flatMap((day) =>
    ["lunch", "dinner"].flatMap((slot) =>
      day[slot].ingredients.map((item) => item.name),
    ),
  );
  const includeFoods = preferences.includeFoods || [];
  const avoidFoods = preferences.avoidFoods || [];
  const missingFoods = includeFoods.filter((food) =>
    !allIngredients.some((ingredient) =>
      matchesIngredient(food, ingredient),
    ),
  );
  if (missingFoods.length) {
    throw new Error(
        `The generated plan didn't include: ${missingFoods.join(", ")}.`,
    );
  }
  const includedAvoidedFoods = avoidFoods.filter((food) =>
    allIngredients.some((ingredient) =>
      matchesIngredient(food, ingredient),
    ),
  );
  if (includedAvoidedFoods.length) {
    throw new Error(
        "The generated plan contains foods marked avoid: " +
        `${includedAvoidedFoods.join(", ")}.`,
    );
  }

  const shoppingList = value.shoppingList.map((item) => {
    const key = normalizeIngredient(item.name);
    if (!key || !ingredients.has(key) || !Number.isInteger(item.packages) ||
        item.packages < 1 || item.packages > 8 ||
        typeof item.amount !== "string" || item.amount.length > 80) {
      throw new Error("The generated shopping list contains invalid items.");
    }
    return {
      name: item.name.trim(),
      amount: item.amount.trim(),
      packages: item.packages,
      key,
    };
  });
  const shoppingKeys = new Set(shoppingList.map((item) => item.key));
  if (shoppingKeys.size !== shoppingList.length ||
      shoppingKeys.size !== ingredients.size ||
      Array.from(ingredients).some((key) => !shoppingKeys.has(key))) {
    throw new Error("The generated shopping list doesn't match its recipes.");
  }
  return {days, shoppingList};
}

/** Validate one recipe and register each ingredient in the plan. */
function normalizeRecipe(recipe, ingredientKeys) {
  if (!recipe || typeof recipe.name !== "string" ||
      recipe.name.trim().length < 2 || recipe.name.length > 100 ||
      typeof recipe.description !== "string" ||
      recipe.description.length > 240 ||
      !Array.isArray(recipe.ingredients) ||
      recipe.ingredients.length < 2 ||
      recipe.ingredients.length > 10 ||
      !Array.isArray(recipe.instructions) || recipe.instructions.length < 1 ||
      recipe.instructions.length > 8) {
    throw new Error("A generated recipe is incomplete.");
  }
  const ingredients = recipe.ingredients.map((item) => {
    if (!item || typeof item.name !== "string" || item.name.trim().length < 2 ||
        item.name.length > 80 || typeof item.amount !== "string" ||
        item.amount.length > 80) {
      throw new Error("A generated recipe has an invalid ingredient.");
    }
    const name = item.name.trim();
    ingredientKeys.add(normalizeIngredient(name));
    return {name, amount: item.amount.trim()};
  });
  const instructions = recipe.instructions.map((step) => {
    if (typeof step !== "string" || step.length > 300) {
      throw new Error("A generated recipe has an invalid instruction.");
    }
    return step.trim();
  });
  return {
    name: recipe.name.trim(),
    description: recipe.description.trim(),
    ingredients,
    instructions,
  };
}

/** Price a validated basket and distribute its cents across its meals. */
function pricePlan(draft, productPrices, budget) {
  const itemCosts = new Map();
  let totalCents = 0;
  draft.shoppingList.forEach((item) => {
    const product = productPrices.get(item.key);
    if (!product) {
      throw new Error(`No matching store listing was found for ${item.name}.`);
    }
    const cents = Math.round(product.price * item.packages * 100);
    itemCosts.set(item.key, {cents, product});
    totalCents += cents;
  });

  const usageCounts = new Map();
  const usageIndexes = new Map();
  draft.days.forEach((day) => {
    ["lunch", "dinner"].forEach((slot) => {
      day[slot].ingredients.forEach((ingredient) => {
        const key = normalizeIngredient(ingredient.name);
        usageCounts.set(key, (usageCounts.get(key) || 0) + 1);
      });
    });
  });

  let allocatedCents = 0;
  const meals = [];
  draft.days.forEach((day) => {
    ["lunch", "dinner"].forEach((slot) => {
      let costCents = 0;
      day[slot].ingredients.forEach((ingredient) => {
        const key = normalizeIngredient(ingredient.name);
        const item = itemCosts.get(key);
        if (!item) {
          throw new Error(`A store price is missing for ${ingredient.name}.`);
        }
        const count = usageCounts.get(key);
        const share = Math.floor(item.cents / count);
        const remainder = item.cents - share * count;
        const currentUse = usageIndexes.get(key) || 0;
        usageIndexes.set(key, currentUse + 1);
        costCents += share + (currentUse < remainder ? 1 : 0);
      });
      allocatedCents += costCents;
      meals.push({
        dayOffset: day.dayOffset,
        slot,
        recipe: Object.assign({}, day[slot], {cost: costCents / 100}),
      });
    });
  });

  if (allocatedCents !== totalCents) {
    throw new Error("The store basket total couldn't be reconciled.");
  }
  const total = totalCents / 100;
  if (total > budget) {
    throw new Error(
        `The live-priced basket is ${total.toFixed(2)} CAD, above your ` +
        `${budget.toFixed(2)} CAD budget. Try a higher budget or regenerate.`,
    );
  }

  const shoppingList = draft.shoppingList.map((item) => {
    const priced = itemCosts.get(item.key);
    return {
      name: item.name,
      amount: item.amount,
      packages: item.packages,
      price: priced.product.price,
      total: priced.cents / 100,
      title: priced.product.title,
      source: priced.product.source,
    };
  });
  return {meals, shoppingList, total};
}

module.exports = {
  MAX_INGREDIENT_SEARCHES,
  normalizeIngredient,
  matchesIngredient,
  normalizePreferences,
  normalizeDraft,
  pricePlan,
};
