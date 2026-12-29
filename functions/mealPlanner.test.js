"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const {
  generateDraft,
  generateMealOptions,
  getMealOptionsPrompt,
  getMealPlanPrompt,
  normalizeMealOptions,
  validateInput,
} = require("./mealPlanner")._test;

test("prompts for one-serving recipes and store-specific estimates", () => {
  const prompt = getMealPlanPrompt({
    dayCount: 7,
    startDate: "2026-12-28",
    store: "Walmart",
    location: "Oakville, Ontario",
    budget: 165,
    includeFoods: ["Salmon"],
    avoidFoods: [],
    skipMeals: [{date: "2026-12-30", slot: "dinner"}],
  });

  assert.match(prompt, /for one person/);
  assert.match(prompt, /Walmart/);
  assert.match(prompt, /Oakville, Ontario/);
  assert.match(prompt, /within 165\.00 CAD/);
  assert.match(prompt, /still return the most affordable complete plan/);
  assert.match(prompt, /2026-12-30 dinner/);
  assert.match(prompt, /placeholder named "Skipped"/);
  assert.match(prompt, /Never return null for a meal slot/);
  assert.match(prompt, /never use a placeholder for an unskipped slot/);
  assert.match(
      prompt,
      /return the complete plan even if its estimate is over budget/,
  );
  assert.match(prompt, /Prices are not live or verified/);
  assert.match(prompt, /soft preferences/);
  assert.match(prompt, /do not force them into recipes/);
});

test("validates skipped meals against the requested date range", () => {
  const request = {
    period: "week",
    dayCount: 7,
    budget: 85,
    store: "Walmart",
    location: "Oakville, Ontario",
    startDate: "2026-12-28",
    includeFoods: ["Salmon"],
    avoidFoods: [],
  };
  const input = validateInput(Object.assign({}, request, {
    skipMeals: [{date: "2026-12-30", slot: "dinner"}],
  }));

  assert.deepEqual(input.skipMeals, [{
    date: "2026-12-30",
    dayOffset: 2,
    slot: "dinner",
  }]);
  assert.equal(validateInput(Object.assign({}, request, {
    mode: "options",
  })).mode, "options");
  assert.throws(() => validateInput(Object.assign({}, request, {
    period: "month",
    dayCount: 30,
    mode: "options",
  })), /Check the period, budget, store, location, and start date/);
  assert.throws(() => validateInput(Object.assign({}, request, {
    skipMeals: [{date: "2027-01-04", slot: "lunch"}],
  })), /unique dates in this plan/);
  assert.throws(() => validateInput(Object.assign({}, request, {
    skipMeals: [
      {date: "2026-12-30", slot: "dinner"},
      {date: "2026-12-30", slot: "dinner"},
    ],
  })), /unique dates in this plan/);
});

test(
    "generates twelve costed options for each meal type",
    async () => {
      const option = (category, index) => ({
        name: `${category} idea ${index + 1}`,
        description: "A quick meal for one.",
        ingredients: [
          {name: `${category} ingredient ${index + 1}`, amount: "1 cup"},
          {name: "Fresh herbs", amount: "1 tbsp"},
        ],
        instructions: ["Cook until ready."],
        estimatedMealCost: 3 + index / 10,
      });
      const rawOptions = {
        lunchOptions: Array.from({length: 12}, (_, index) =>
          option("Lunch", index),
        ),
        dinnerOptions: Array.from({length: 12}, (_, index) =>
          option("Dinner", index),
        ),
      };
      const violatingOptions = JSON.parse(JSON.stringify(rawOptions));
      violatingOptions.lunchOptions[0].description = "A rice bowl for one.";
      const replacementOptions = {
        options: [option("Lunch", 12)],
      };
      const originalFetch = global.fetch;
      let requestBody;
      const prompts = [];
      global.fetch = async (url, options) => {
        requestBody = JSON.parse(options.body);
        prompts.push(requestBody.input[1].content);
        const responseOptions = prompts.length === 1 ?
          violatingOptions : replacementOptions;
        return {
          ok: true,
          json: async () => ({
            output: [{
              content: [{
                type: "output_text",
                text: JSON.stringify(responseOptions),
              }],
            }],
          }),
        };
      };

      try {
        const input = {
          dayCount: 7,
          startDate: "2026-12-28",
          store: "Walmart",
          location: "Oakville, Ontario",
          budget: 165,
          includeFoods: ["Salmon"],
          avoidFoods: ["Rice"],
          skipMeals: [{date: "2026-12-30", slot: "lunch"}],
        };
        const prompt = getMealOptionsPrompt(input);
        const options = await generateMealOptions("test-key", input);

        assert.match(prompt, /exactly 12 distinct lunch recipes/);
        assert.match(prompt, /6 lunch slots and 7 dinner slots/);
        assert.match(prompt, /165\.00 CAD/);
        assert.match(prompt, /Do not use or mention any avoided food/);
        assert.match(prompt, /soft preferences/);
        assert.match(prompt, /some options use none/);
        assert.equal(options.lunchOptions.length, 12);
        assert.equal(options.dinnerOptions.length, 12);
        assert.equal(
            options.lunchOptions.concat(options.dinnerOptions).some((recipe) =>
              recipe.ingredients.some((item) => item.name === "Salmon"),
            ),
            false,
        );
        assert.equal(
            options.lunchOptions.some((recipe) =>
              JSON.stringify(recipe).toLowerCase().includes("rice"),
            ),
            false,
        );
        assert.equal(prompts.length, 2);
        assert.match(prompts[1], /Never use or mention these avoided foods/);
        assert.match(prompts[1], /Rice/);
        assert.match(prompts[1], /soft preferences/);
        const schema = requestBody.text.format.schema;
        const optionSchema = schema.properties.options.items;
        assert.equal(schema.properties.options.type, "array");
        assert.equal(
            optionSchema.properties.estimatedMealCost.type,
            "number",
        );
        assert.deepEqual(
            normalizeMealOptions({lunchOptions: [], dinnerOptions: []}),
            {lunchOptions: [], dinnerOptions: []},
        );
      } finally {
        global.fetch = originalFetch;
      }
    },
);

test(
    "retries once when OpenAI leaves an unskipped recipe incomplete",
    async () => {
      const recipe = (name, ingredient1, ingredient2) => ({
        name,
        description: "A simple meal.",
        ingredients: [
          {name: ingredient1, amount: "100 g", estimatedPackagePrice: 2},
          {name: ingredient2, amount: "1/2 cup", estimatedPackagePrice: 3},
        ],
        instructions: ["Cook the ingredients."],
      });
      const shoppingItem = (name, amount, price) => ({
        name,
        amount,
        packages: 1,
        estimatedPackagePrice: price,
      });
      const completePlan = {
        days: [{
          dayOffset: 0,
          lunch: recipe("Rice bowl", "Rice", "Peas"),
          dinner: recipe("Bean noodles", "Noodles", "Beans"),
        }],
        shoppingList: [
          shoppingItem("Rice", "100 g", 2),
          shoppingItem("Peas", "1/2 cup", 3),
          shoppingItem("Noodles", "100 g", 2),
          shoppingItem("Beans", "1/2 cup", 3),
        ],
      };
      const incompletePlan = {
        days: [{
          dayOffset: 0,
          lunch: {
            name: "Rice bowl",
            description: "A simple meal.",
            ingredients: [],
            instructions: [],
          },
          dinner: completePlan.days[0].dinner,
        }],
        shoppingList: completePlan.shoppingList,
      };
      const originalFetch = global.fetch;
      const prompts = [];
      const mealSchemaTypes = [];
      global.fetch = async (url, options) => {
        const request = JSON.parse(options.body);
        prompts.push(request.input[1].content);
        const daySchema = request.text.format.schema.properties.days.items;
        mealSchemaTypes.push(daySchema.properties.lunch.type);
        const responsePlan = prompts.length === 1 ?
          incompletePlan : completePlan;
        return {
          ok: true,
          json: async () => ({
            output: [{
              content: [{
                type: "output_text",
                text: JSON.stringify(responsePlan),
              }],
            }],
          }),
        };
      };

      try {
        const draft = await generateDraft("test-key", {
          dayCount: 1,
          startDate: "2026-12-28",
          store: "Walmart",
          location: "Oakville, Ontario",
          budget: 20,
          includeFoods: [],
          avoidFoods: [],
          skipMeals: [],
        });

        assert.equal(prompts.length, 2);
        assert.deepEqual(mealSchemaTypes, ["object", "object"]);
        assert.match(prompts[1], /previous draft had an incomplete/i);
        assert.equal(draft.days[0].lunch.name, "Rice bowl");
      } finally {
        global.fetch = originalFetch;
      }
    },
);
