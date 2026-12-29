"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const {
  matchesIngredient,
  normalizeDraft,
  normalizeIngredient,
  normalizePreferences,
  pricePlan,
} = require("./mealPlannerCore");

/**
 * Provide a small plan that shares one grocery item across meals.
 * @return {Object} a validated-plan fixture
 */
function sampleDraft() {
  const lunch = {
    name: "Pasta bowl",
    description: "A quick pasta bowl.",
    ingredients: [
      {name: "Pasta", amount: "100 g", estimatedPackagePrice: 3.99},
      {name: "Cheese", amount: "25 g", estimatedPackagePrice: 4.29},
    ],
    instructions: ["Boil pasta.", "Toss with cheese."],
  };
  const dinner = {
    name: "Bean pasta",
    description: "A simple bean pasta.",
    ingredients: [
      {name: "Pasta", amount: "100 g", estimatedPackagePrice: 3.99},
      {name: "Beans", amount: "1/2 can", estimatedPackagePrice: 1.99},
    ],
    instructions: ["Boil pasta.", "Add beans."],
  };
  return {
    days: [{dayOffset: 0, lunch, dinner}],
    shoppingList: [
      {
        name: "Pasta",
        amount: "200 g",
        packages: 1,
        estimatedPackagePrice: 3.99,
      },
      {
        name: "Cheese",
        amount: "25 g",
        packages: 1,
        estimatedPackagePrice: 4.29,
      },
      {
        name: "Beans",
        amount: "1/2 can",
        packages: 1,
        estimatedPackagePrice: 1.99,
      },
    ],
  };
}

test("normalizes ingredient keys consistently", () => {
  assert.equal(normalizeIngredient("Crème fraîche"), "creme fraiche");
});

test("normalizes ingredient preferences and rejects conflicts", () => {
  assert.equal(matchesIngredient("lentils", "Red lentil"), true);
  assert.equal(matchesIngredient("Dairy", "cheddar cheese"), true);
  assert.equal(matchesIngredient("Seafood", "shrimp"), true);
  assert.deepEqual(normalizePreferences(["Eggs", "eggs"], ["Lentils"]), {
    includeFoods: ["Eggs"],
    avoidFoods: ["Lentils"],
  });
  assert.throws(
      () => normalizePreferences(["Eggs"], ["egg"]),
      /Choose whether to include or avoid/,
  );
});

test(
    "treats preferred foods as optional and rejects avoided foods in plans",
    () => {
      const draft = sampleDraft();
      assert.doesNotThrow(() => normalizeDraft(draft, 1, {
        includeFoods: ["Beans"],
        avoidFoods: ["Lentils"],
      }));
      assert.doesNotThrow(() =>
        normalizeDraft(draft, 1, {includeFoods: ["Eggs"]}),
      );
      assert.throws(
          () => normalizeDraft(draft, 1, {avoidFoods: ["Pasta"]}),
          /contains foods marked avoid: Pasta/,
      );
      const mentionedAvoidedFood = sampleDraft();
      mentionedAvoidedFood.days[0].lunch.description =
        "A pasta bowl served with rice.";
      assert.throws(
          () => normalizeDraft(
              mentionedAvoidedFood,
              1,
              {avoidFoods: ["Rice"]},
          ),
          /contains foods marked avoid: Rice/,
      );
    },
);

test("rebuilds missing and extraneous shopping-list rows from recipes", () => {
  const draft = sampleDraft();
  draft.shoppingList = draft.shoppingList.filter(
      (item) => item.name !== "Beans",
  );
  draft.shoppingList.push({
    name: "Olive oil",
    amount: "1 tbsp",
    packages: 1,
  });

  const normalized = normalizeDraft(draft, 1);
  assert.deepEqual(
      normalized.shoppingList.map((item) => item.key).sort(),
      ["beans", "cheese", "pasta"],
  );
  const beans = normalized.shoppingList.find((item) => item.key === "beans");
  assert.equal(beans.amount, "1/2 can");
  assert.equal(beans.packages, 1);
  assert.equal(beans.estimatedPackagePrice, 1.99);
});

test("replaces invalid shopping-list estimates from recipe ingredients", () => {
  const draft = sampleDraft();
  draft.shoppingList.find((item) => item.name === "Beans")
      .estimatedPackagePrice = 0;

  const normalized = normalizeDraft(draft, 1);
  const beans = normalized.shoppingList.find((item) => item.key === "beans");
  assert.equal(beans.estimatedPackagePrice, 1.99);
  assert.equal(beans.packages, 1);
});

test("estimates a basket and allocates its cents across meals", () => {
  const draft = normalizeDraft(sampleDraft(), 1);
  const products = new Map([
    ["pasta", {price: 3.99, title: "Pasta 500g", source: "Walmart"}],
    ["cheese", {price: 4.29, title: "Cheese 200g", source: "Walmart"}],
    ["beans", {price: 1.99, title: "Beans 1 can", source: "Walmart"}],
  ]);
  const priced = pricePlan(draft, products, 11);

  assert.equal(priced.total, 10.27);
  const mealTotal = priced.meals.reduce(
      (sum, meal) => sum + meal.recipe.cost, 0,
  );
  assert.equal(mealTotal, priced.total);
  assert.equal(priced.shoppingList.length, 3);
});

test("returns plans above budget with an over-budget indicator", () => {
  const draft = normalizeDraft(sampleDraft(), 1);
  const products = new Map([
    ["pasta", {price: 3.99, title: "Pasta 500g", source: "Walmart"}],
    ["cheese", {price: 4.29, title: "Cheese 200g", source: "Walmart"}],
    ["beans", {price: 1.99, title: "Beans 1 can", source: "Walmart"}],
  ]);

  const priced = pricePlan(draft, products, 10);

  assert.equal(priced.overBudget, true);
  assert.equal(priced.total, 10.27);
  assert.equal(priced.meals.length, 2);
});

test("excludes skipped meal ingredients from estimates and meal costs", () => {
  const normalized = normalizeDraft(
      sampleDraft(),
      1,
      {},
      [{dayOffset: 0, slot: "lunch"}],
  );
  const products = new Map([
    ["pasta", {price: 3.99, title: "Pasta 500g", source: "Walmart"}],
    ["beans", {price: 1.99, title: "Beans 1 can", source: "Walmart"}],
  ]);
  const priced = pricePlan(normalized, products, 5);

  assert.equal(normalized.days[0].lunch, null);
  assert.deepEqual(
      normalized.shoppingList.map((item) => item.key).sort(),
      ["beans", "pasta"],
  );
  assert.equal(priced.meals.length, 1);
  assert.equal(priced.meals[0].slot, "dinner");
  assert.equal(priced.total, 5.98);
  assert.equal(priced.overBudget, true);
});

test("rejects incomplete or duplicate day plans", () => {
  const draft = sampleDraft();
  draft.days.push(draft.days[0]);

  assert.throws(() => normalizeDraft(draft, 2), /duplicate dates/);
});

test("rejects ingredients without an AI price estimate", () => {
  const draft = normalizeDraft(sampleDraft(), 1);
  const products = new Map([
    ["pasta", {price: 3.99, title: "Pasta 500g", source: "Walmart"}],
    ["beans", {price: 1.99, title: "Beans 1 can", source: "Walmart"}],
  ]);

  assert.throws(
      () => pricePlan(draft, products, 20),
      /No AI price estimate is available for Cheese/,
  );
});

test("rejects invalid estimated package prices", () => {
  const draft = sampleDraft();
  draft.days[0].lunch.ingredients[0].estimatedPackagePrice = 0;

  assert.throws(
      () => normalizeDraft(draft, 1),
      /invalid ingredient/,
  );
});
