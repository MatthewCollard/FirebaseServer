"use strict";

/* eslint-disable require-jsdoc, valid-jsdoc */
const MAX_PLAN_INGREDIENTS = 50;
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
function normalizeDraft(
    value,
    dayCount,
    preferences = {},
    skippedMeals = [],
) {
  if (!value || !Array.isArray(value.days) ||
      value.days.length !== dayCount ||
      !Array.isArray(value.shoppingList)) {
    throw new Error("The generated plan has an invalid shape.");
  }

  const seenDays = new Set();
  const ingredients = new Set();
  const skippedSlots = new Set(skippedMeals.map((meal) =>
    `${meal.dayOffset}:${meal.slot}`,
  ));
  const days = value.days.map((day) => {
    if (!Number.isInteger(day.dayOffset) || day.dayOffset < 0 ||
        day.dayOffset >= dayCount || seenDays.has(day.dayOffset)) {
      throw new Error("The generated plan has invalid or duplicate dates.");
    }
    seenDays.add(day.dayOffset);
    const normalizedDay = {dayOffset: day.dayOffset};
    ["lunch", "dinner"].forEach((slot) => {
      normalizedDay[slot] = skippedSlots.has(`${day.dayOffset}:${slot}`) ?
        null : normalizeRecipe(day[slot], ingredients);
    });
    return normalizedDay;
  });

  if (seenDays.size !== dayCount) {
    throw new Error("The generated plan is missing one or more days.");
  }
  if (ingredients.size > MAX_PLAN_INGREDIENTS) {
    throw new Error(
        `This plan needs estimates for ${ingredients.size} ingredients; ` +
        `the plan limit is ${MAX_PLAN_INGREDIENTS}.`,
    );
  }

  const recipeText = days.flatMap((day) =>
    ["lunch", "dinner"].flatMap((slot) => {
      if (!day[slot]) return [];
      return [
        day[slot].name,
        day[slot].description,
        ...day[slot].ingredients.flatMap((item) => [
          item.name,
          item.amount,
        ]),
        ...day[slot].instructions,
      ];
    }),
  );
  const avoidFoods = preferences.avoidFoods || [];
  const includedAvoidedFoods = avoidFoods.filter((food) =>
    recipeText.some((text) =>
      matchesIngredient(food, text),
    ),
  );
  if (includedAvoidedFoods.length) {
    throw new Error(
        "The generated plan contains foods marked avoid: " +
        `${includedAvoidedFoods.join(", ")}.`,
    );
  }

  const ingredientDetails = new Map();
  days.forEach((day) => {
    ["lunch", "dinner"].forEach((slot) => {
      if (!day[slot]) return;
      day[slot].ingredients.forEach((item) => {
        const key = normalizeIngredient(item.name);
        const detail = ingredientDetails.get(key) || {
          name: item.name,
          amounts: [],
          prices: [],
          uses: 0,
        };
        detail.amounts.push(item.amount);
        detail.prices.push(item.estimatedPackagePrice);
        detail.uses++;
        ingredientDetails.set(key, detail);
      });
    });
  });

  const shoppingItems = new Map();
  let ignoredItems = 0;
  let invalidEstimates = 0;
  value.shoppingList.forEach((item) => {
    if (!item || typeof item.name !== "string") {
      throw new Error("The generated shopping list contains invalid items.");
    }
    const key = normalizeIngredient(item.name);
    if (!key) {
      throw new Error("The generated shopping list contains invalid items.");
    }
    if (!ingredients.has(key)) {
      ignoredItems++;
      return;
    }
    if (!Number.isInteger(item.packages) ||
        item.packages < 1 || item.packages > 8 ||
        typeof item.amount !== "string" || item.amount.trim().length === 0 ||
        item.amount.length > 80) {
      throw new Error("The generated shopping list contains invalid items.");
    }
    const estimate = isValidEstimate(item.estimatedPackagePrice) ?
      Math.round(item.estimatedPackagePrice * 100) / 100 : null;
    if (item.estimatedPackagePrice !== undefined && estimate === null) {
      invalidEstimates++;
    }
    const existing = shoppingItems.get(key);
    if (existing) {
      existing.packages = Math.max(existing.packages, item.packages);
      if (existing.estimatedPackagePrice === null) {
        existing.estimatedPackagePrice = estimate;
      }
    } else {
      shoppingItems.set(key, {
        amount: item.amount.trim(),
        packages: item.packages,
        estimatedPackagePrice: estimate,
      });
    }
  });
  if (ignoredItems) {
    console.warn(
        "Ignored shopping-list rows not used in recipes:",
        ignoredItems,
    );
  }
  if (invalidEstimates) {
    console.warn(
        "Replaced invalid shopping-list price estimates:",
        invalidEstimates,
    );
  }
  let rebuiltItems = 0;
  const shoppingList = Array.from(
      ingredientDetails.entries(),
  ).map(([key, detail]) => {
    const item = shoppingItems.get(key);
    if (!item) rebuiltItems++;
    return {
      name: detail.name,
      amount: item ? item.amount : formatIngredientAmounts(detail.amounts),
      packages: item ? item.packages : Math.min(8, detail.uses),
      estimatedPackagePrice: item &&
        isValidEstimate(item.estimatedPackagePrice) ?
          Math.round(item.estimatedPackagePrice * 100) / 100 :
          median(detail.prices),
      uses: detail.uses,
      key,
    };
  });
  if (rebuiltItems) {
    console.warn(
        "Rebuilt missing shopping-list rows from recipe ingredients:",
        rebuiltItems,
    );
  }
  return {days, shoppingList};
}

/** Check that an AI-provided package estimate is a plausible CAD amount. */
function isValidEstimate(price) {
  return Number.isFinite(price) && price >= 0.01 && price < 1000;
}

/** Use a median to combine repeated ingredient estimates. */
function median(values) {
  const sorted = values.filter(isValidEstimate)
      .sort((left, right) => left - right);
  if (!sorted.length) {
    throw new Error(
        "The generated plan is missing an ingredient price estimate.",
    );
  }
  const middle = Math.floor(sorted.length / 2);
  const value = sorted.length % 2 ? sorted[middle] :
      (sorted[middle - 1] + sorted[middle]) / 2;
  return Math.round(value * 100) / 100;
}

/** Combine repeated recipe amounts into a concise shopping-list amount. */
function formatIngredientAmounts(amounts) {
  const counts = new Map();
  amounts.forEach((amount) =>
    counts.set(amount, (counts.get(amount) || 0) + 1),
  );
  const combined = Array.from(counts.entries()).map(([amount, count]) =>
    count > 1 ? `${amount} x ${count}` : amount,
  ).join("; ");
  if (combined.length <= 80) return combined;
  const suffix = ` (+${amounts.length - 1} uses)`;
  return `${amounts[0].slice(0, 80 - suffix.length)}${suffix}`;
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
        item.amount.length > 80 ||
        !isValidEstimate(item.estimatedPackagePrice)) {
      throw new Error("A generated recipe has an invalid ingredient.");
    }
    const name = item.name.trim();
    const key = normalizeIngredient(name);
    if (!key) throw new Error("A generated recipe has an invalid ingredient.");
    ingredientKeys.add(key);
    return {
      name,
      amount: item.amount.trim(),
      estimatedPackagePrice: Math.round(item.estimatedPackagePrice * 100) / 100,
    };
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
      throw new Error(`No AI price estimate is available for ${item.name}.`);
    }
    const cents = Math.round(product.price * item.packages * 100);
    itemCosts.set(item.key, {cents, product});
    totalCents += cents;
  });

  const usageCounts = new Map();
  const usageIndexes = new Map();
  draft.days.forEach((day) => {
    ["lunch", "dinner"].forEach((slot) => {
      if (!day[slot]) return;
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
      if (!day[slot]) return;
      let costCents = 0;
      day[slot].ingredients.forEach((ingredient) => {
        const key = normalizeIngredient(ingredient.name);
        const item = itemCosts.get(key);
        if (!item) {
          throw new Error(
              `An AI price estimate is missing for ${ingredient.name}.`,
          );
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
    throw new Error(
        "The estimated grocery basket total couldn't be reconciled.",
    );
  }
  const total = totalCents / 100;

  const shoppingList = draft.shoppingList.map((item) => {
    const priced = itemCosts.get(item.key);
    return {
      name: item.name,
      amount: item.amount,
      packages: item.packages,
      uses: usageCounts.get(item.key),
      price: priced.product.price,
      total: priced.cents / 100,
      title: priced.product.title,
      source: priced.product.source,
    };
  });
  return {meals, shoppingList, total, overBudget: total > budget};
}

module.exports = {
  MAX_PLAN_INGREDIENTS,
  normalizeIngredient,
  matchesIngredient,
  normalizePreferences,
  normalizeDraft,
  pricePlan,
};
