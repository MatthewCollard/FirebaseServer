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
      {name: "Pasta", amount: "200 g"},
      {name: "Cheese", amount: "50 g"},
    ],
    instructions: ["Boil pasta.", "Toss with cheese."],
  };
  const dinner = {
    name: "Bean pasta",
    description: "A simple bean pasta.",
    ingredients: [
      {name: "Pasta", amount: "200 g"},
      {name: "Beans", amount: "1 can"},
    ],
    instructions: ["Boil pasta.", "Add beans."],
  };
  return {
    days: [{dayOffset: 0, lunch, dinner}],
    shoppingList: [
      {name: "Pasta", amount: "400 g", packages: 1},
      {name: "Cheese", amount: "50 g", packages: 1},
      {name: "Beans", amount: "1 can", packages: 1},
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
    "requires requested foods and rejects avoided foods in generated plans",
    () => {
      const draft = sampleDraft();
      assert.doesNotThrow(() => normalizeDraft(draft, 1, {
        includeFoods: ["Beans"],
        avoidFoods: ["Lentils"],
      }));
      assert.throws(
          () => normalizeDraft(draft, 1, {includeFoods: ["Eggs"]}),
          /didn't include: Eggs/,
      );
      assert.throws(
          () => normalizeDraft(draft, 1, {avoidFoods: ["Pasta"]}),
          /contains foods marked avoid: Pasta/,
      );
    },
);

test("prices an exact basket and allocates its cents across meals", () => {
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

test("rejects baskets above the budget", () => {
  const draft = normalizeDraft(sampleDraft(), 1);
  const products = new Map([
    ["pasta", {price: 3.99, title: "Pasta 500g", source: "Walmart"}],
    ["cheese", {price: 4.29, title: "Cheese 200g", source: "Walmart"}],
    ["beans", {price: 1.99, title: "Beans 1 can", source: "Walmart"}],
  ]);

  assert.throws(
      () => pricePlan(draft, products, 10),
      /above your 10\.00 CAD budget/,
  );
});

test("rejects incomplete or duplicate day plans", () => {
  const draft = sampleDraft();
  draft.days.push(draft.days[0]);

  assert.throws(() => normalizeDraft(draft, 2), /duplicate dates/);
});

test("rejects ingredients without a matching store listing", () => {
  const draft = normalizeDraft(sampleDraft(), 1);
  const products = new Map([
    ["pasta", {price: 3.99, title: "Pasta 500g", source: "Walmart"}],
    ["beans", {price: 1.99, title: "Beans 1 can", source: "Walmart"}],
  ]);

  assert.throws(
      () => pricePlan(draft, products, 20),
      /No matching store listing was found for Cheese/,
  );
});
