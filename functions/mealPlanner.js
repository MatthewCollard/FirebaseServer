"use strict";

/* eslint-disable max-len, require-jsdoc, valid-jsdoc */
const {onRequest} = require("firebase-functions/v2/https");
const {defineSecret} = require("firebase-functions/params");
const {
  MAX_PLAN_INGREDIENTS,
  normalizeIngredient,
  matchesIngredient,
  normalizePreferences,
  normalizeDraft,
  pricePlan,
} = require("./mealPlannerCore");

const OPEN_API_KEY = defineSecret("OPEN_API_KEY");
const MODEL = "gpt-4.1-mini";
const OPENAI_TIMEOUT_MS = 60000;
const allowedOrigins = new Set([
  "https://matthew-collard.web.app",
  "https://matthew-collard.firebaseapp.com",
  "https://zoe-grocery.web.app",
  "https://zoe-grocery.firebaseapp.com",
]);

const recipeSchema = {
  type: "object",
  additionalProperties: false,
  required: ["name", "description", "ingredients", "instructions"],
  properties: {
    name: {type: "string"},
    description: {type: "string"},
    ingredients: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["name", "amount", "estimatedPackagePrice"],
        properties: {
          name: {type: "string"},
          amount: {type: "string"},
          estimatedPackagePrice: {type: "number"},
        },
      },
    },
    instructions: {
      type: "array",
      items: {type: "string"},
    },
  },
};

const planSchema = {
  type: "object",
  additionalProperties: false,
  required: ["days", "shoppingList"],
  properties: {
    days: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["dayOffset", "lunch", "dinner"],
        properties: {
          dayOffset: {type: "integer"},
          lunch: recipeSchema,
          dinner: recipeSchema,
        },
      },
    },
    shoppingList: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: [
          "name",
          "amount",
          "packages",
          "estimatedPackagePrice",
        ],
        properties: {
          name: {type: "string"},
          amount: {type: "string"},
          packages: {type: "integer"},
          estimatedPackagePrice: {type: "number"},
        },
      },
    },
  },
};

const mealOptionSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "name",
    "description",
    "ingredients",
    "instructions",
    "estimatedMealCost",
  ],
  properties: {
    name: {type: "string"},
    description: {type: "string"},
    ingredients: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["name", "amount"],
        properties: {
          name: {type: "string"},
          amount: {type: "string"},
        },
      },
    },
    instructions: {
      type: "array",
      items: {type: "string"},
    },
    estimatedMealCost: {type: "number"},
  },
};

const mealOptionsSchema = {
  type: "object",
  additionalProperties: false,
  required: ["lunchOptions", "dinnerOptions"],
  properties: {
    lunchOptions: {
      type: "array",
      items: mealOptionSchema,
    },
    dinnerOptions: {
      type: "array",
      items: mealOptionSchema,
    },
  },
};

const mealOptionBatchSchema = {
  type: "object",
  additionalProperties: false,
  required: ["options"],
  properties: {
    options: {
      type: "array",
      items: mealOptionSchema,
    },
  },
};

class RequestError extends Error {
  /** Create an error with an HTTP status safe to show in the UI. */
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/** Check the Firebase Hosting origins permitted to call this endpoint. */
function isAllowedOrigin(origin) {
  return allowedOrigins.has(origin);
}

/** Validate dates, estimate context, and budget from the client. */
function validateInput(body) {
  if (!body || typeof body !== "object") {
    throw new RequestError(400, "A JSON request body is required.");
  }
  const period = body.period;
  const mode = body.mode === undefined ? "plan" : body.mode;
  const dayCount = Number(body.dayCount);
  const budget = Number(body.budget);
  const store = typeof body.store === "string" ? body.store.trim() : "";
  const location = typeof body.location === "string" ? body.location.trim() : "";
  const startDate = typeof body.startDate === "string" ? body.startDate : "";
  let preferences;
  try {
    preferences = normalizePreferences(body.includeFoods, body.avoidFoods);
  } catch (error) {
    throw new RequestError(400, error.message);
  }
  const validPeriod = period === "week" ? dayCount === 7 :
    period === "month" && dayCount >= 28 && dayCount <= 31;
  const date = new Date(`${startDate}T00:00:00.000Z`);

  if (!validPeriod || !["plan", "options"].includes(mode) ||
      (mode === "options" && period !== "week") ||
      !Number.isFinite(budget) || budget < 1 || budget > 10000 ||
      store.length < 2 || store.length > 50 || !/^[\w .,'&()-]+$/.test(store) ||
      location.length < 2 || location.length > 100 ||
      !/^[\w .,'&()-]+$/.test(location) ||
      !/^\d{4}-\d{2}-\d{2}$/.test(startDate) ||
      Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== startDate) {
    throw new RequestError(400, "Check the period, budget, store, location, and start date.");
  }
  const skipMeals = normalizeSkippedMeals(body.skipMeals, startDate, dayCount);
  return {
    period,
    mode,
    dayCount,
    budget,
    store,
    location,
    startDate,
    skipMeals,
    ...preferences,
  };
}

/** Validate skipped date/slot pairs and translate them to plan offsets. */
function normalizeSkippedMeals(skipMeals, startDate, dayCount) {
  if (skipMeals === undefined) return [];
  if (!Array.isArray(skipMeals) || skipMeals.length > dayCount * 2) {
    throw new RequestError(400, "The skipped meals list is invalid.");
  }

  const startTime = Date.parse(`${startDate}T00:00:00.000Z`);
  const seen = new Set();
  return skipMeals.map((meal) => {
    if (!meal || typeof meal.date !== "string" ||
        !/^\d{4}-\d{2}-\d{2}$/.test(meal.date) ||
        !["lunch", "dinner"].includes(meal.slot)) {
      throw new RequestError(400, "Each skipped meal needs a valid date and slot.");
    }
    const time = Date.parse(`${meal.date}T00:00:00.000Z`);
    const offset = (time - startTime) / (24 * 60 * 60 * 1000);
    const key = `${offset}:${meal.slot}`;
    if (!Number.isInteger(offset) || offset < 0 || offset >= dayCount ||
        new Date(time).toISOString().slice(0, 10) !== meal.date ||
        seen.has(key)) {
      throw new RequestError(400, "Skipped meals must be unique dates in this plan.");
    }
    seen.add(key);
    return {date: meal.date, dayOffset: offset, slot: meal.slot};
  });
}

/** Ask OpenAI for one-serving recipes and clearly labeled price estimates. */
function getMealPlanPrompt(input) {
  const skipInstruction = (input.skipMeals || []).length ?
    `For these event slots, return a placeholder named "Skipped" with ` +
    `description "Meal skipped for an event.", empty ingredients, and empty ` +
    `instructions; the placeholder will be removed and excluded from pricing: ${
      input.skipMeals.map((meal) => `${meal.date} ${meal.slot}`).join(", ")
    }.` : "";
  return [
    `Create a practical ${input.dayCount}-day meal plan for one person.`,
    `The start date is ${input.startDate}; dayOffset 0 is that date.`,
    `Estimate typical package prices for ${JSON.stringify(input.store)} in ${JSON.stringify(input.location)}, Canada.`,
    `Aim for an estimated grocery basket within ${input.budget.toFixed(2)} CAD. If that isn't realistic, still return the most affordable complete plan with honest estimates.`,
    "Return one lunch and one dinner recipe object for each day, using dayOffset values 0 through dayCount-1. Never return null for a meal slot.",
    skipInstruction,
    `Keep the whole plan to ${MAX_PLAN_INGREDIENTS} or fewer distinct grocery ingredients.`,
    "Reuse ingredients across meals, choose ordinary affordable groceries, and use realistic amounts for one serving.",
    "Do not include pantry staples in shoppingList unless a recipe actually needs them.",
    "shoppingList must contain every distinct recipe ingredient exactly once, with a combined amount, integer packages needed (1 to 8), and an estimated CAD price for one typical package.",
    "Every recipe ingredient must also include estimatedPackagePrice for one typical package in CAD. Keep each ingredient's estimate consistent throughout the plan and in shoppingList.",
    "Estimate prices from general knowledge for the requested store and area. Prices are not live or verified; never imply that you checked a listing.",
    "Estimate realistic package counts for the full plan. Prefer staying within budget, but never distort amounts or omit items to force a fit; return the complete plan even if its estimate is over budget.",
    "For every unskipped slot, return a complete recipe object; never use a placeholder for an unskipped slot.",
    "Recipes need a 2 to 100 character name, a one-sentence description under 240 characters, 2 to 10 ingredients, and 1 to 8 brief cooking steps.",
    "Use only food and safe, ordinary cooking instructions.",
    input.includeFoods.length ?
      `Treat these foods as soft preferences: favor using them when they naturally fit the dish and overall plan, but do not force them into recipes or require every food to appear: ${input.includeFoods.join(", ")}.` : "",
    input.avoidFoods.length ?
      `Do not use or mention any of these foods in recipe names, descriptions, ingredients, instructions, or the shopping list: ${input.avoidFoods.join(", ")}.` : "",
  ].join(" ");
}

/** Ask OpenAI for twelve costed options for each weekly meal slot. */
function getMealOptionsPrompt(input) {
  const skippedLunches = input.skipMeals.filter((meal) =>
    meal.slot === "lunch",
  ).length;
  const skippedDinners = input.skipMeals.filter((meal) =>
    meal.slot === "dinner",
  ).length;
  const availableMeals = 14 - input.skipMeals.length;
  return [
    "Create exactly 12 distinct lunch recipes and 12 distinct dinner recipes.",
    "Each option is a complete one-person serving and is not assigned to a date.",
    `The week starts ${input.startDate}; there are ${7 - skippedLunches} lunch slots and ${7 - skippedDinners} dinner slots available after event skips.`,
    `The user's weekly budget is ${input.budget.toFixed(2)} CAD for the meals they select.`,
    `If they fill all ${availableMeals} available slots, aim for average meal costs near ${(input.budget / Math.max(availableMeals, 1)).toFixed(2)} CAD without understating costs.`,
    `Estimate prices for ${JSON.stringify(input.store)} in ${JSON.stringify(input.location)}, Canada.`,
    "Each option must include a name, a short description, 2 to 10 ingredients with one-person amounts, 1 to 8 brief instructions, and estimatedMealCost in CAD.",
    "estimatedMealCost is the estimated cost of the amounts actually used for one serving, not the cost of buying full packages. It will be added across selected meals as an approximate budget.",
    "Make options varied, practical, affordable, and suitable for the requested store area. Price estimates are approximate, not live or verified.",
    "Do not use or mention any avoided food in option names, descriptions, ingredients, or instructions.",
    input.includeFoods.length ?
      `Favor these foods when they fit the recipe and overall variety, but treat them as soft preferences: do not force them into any particular option, and it is fine if some options use none: ${input.includeFoods.join(", ")}.` : "",
    input.avoidFoods.length ?
      `Do not use any of these foods in any option: ${input.avoidFoods.join(", ")}.` : "",
    input.skipMeals.length ?
      `Events remove these slots from selection: ${input.skipMeals.map((meal) => `${meal.date} ${meal.slot}`).join(", ")}.` : "",
  ].join(" ");
}

/** Keep only complete, distinct options without avoided terms. */
function normalizeOptionList(options, preferences = {}, existingNames = []) {
  if (!Array.isArray(options)) return [];
  const seen = new Set(existingNames.map(normalizeIngredient));
  const normalized = [];
  options.forEach((recipe) => {
    if (!recipe || typeof recipe.name !== "string" ||
        recipe.name.trim().length < 2 || recipe.name.length > 100 ||
        typeof recipe.description !== "string" ||
        recipe.description.trim().length < 1 ||
        recipe.description.length > 240 ||
        !Array.isArray(recipe.ingredients) ||
        recipe.ingredients.length < 2 || recipe.ingredients.length > 10 ||
        !recipe.ingredients.every((item) =>
          item && typeof item.name === "string" &&
          item.name.trim().length >= 2 && item.name.length <= 80 &&
          typeof item.amount === "string" && item.amount.trim().length > 0 &&
          item.amount.length <= 80,
        ) ||
        !Array.isArray(recipe.instructions) ||
        recipe.instructions.length < 1 || recipe.instructions.length > 8 ||
        !recipe.instructions.every((step) =>
          typeof step === "string" && step.trim().length > 0 &&
          step.length <= 300,
        ) ||
        !Number.isFinite(recipe.estimatedMealCost) ||
        recipe.estimatedMealCost < 0.01 || recipe.estimatedMealCost >= 1000) {
      return;
    }

    const name = recipe.name.trim();
    const key = normalizeIngredient(name);
    if (!key || seen.has(key)) return;
    const ingredients = recipe.ingredients.map((item) => ({
      name: item.name.trim(),
      amount: item.amount.trim(),
    }));
    const instructions = recipe.instructions.map((step) => step.trim());
    const normalizedRecipe = {
      name,
      description: recipe.description.trim(),
      cost: Math.round(recipe.estimatedMealCost * 100) / 100,
      ingredients,
      instructions,
    };
    const recipeText = [
      name,
      normalizedRecipe.description,
      ...ingredients.flatMap((item) => [item.name, item.amount]),
      ...instructions,
    ];
    const containsAvoidedFood = (preferences.avoidFoods || []).some((food) =>
      recipeText.some((text) => matchesIngredient(food, text)),
    );
    if (containsAvoidedFood) return;

    seen.add(key);
    normalized.push(normalizedRecipe);
  });
  return normalized;
}

/** Normalize the initial lunch and dinner option lists. */
function normalizeMealOptions(value, preferences = {}) {
  return {
    lunchOptions: normalizeOptionList(
        value && value.lunchOptions,
        preferences,
    ),
    dinnerOptions: normalizeOptionList(
        value && value.dinnerOptions,
        preferences,
    ),
  };
}

/** Generate additional clean, distinct options to replace filtered recipes. */
function getMealOptionReplacementPrompt(input, category, count, existing) {
  return [
    `Create exactly ${count} additional ${category} recipe option(s) for one person.`,
    `Estimate typical costs for ${JSON.stringify(input.store)} in ${JSON.stringify(input.location)}, Canada.`,
    `Keep each estimatedMealCost near ${input.budget.toFixed(2)} CAD divided across the available weekly meal slots.`,
    "Each option needs a unique name, short description, 2 to 10 ingredients, 1 to 8 instructions, and estimatedMealCost in CAD.",
    existing.length ?
      `Do not repeat these existing recipe names: ${existing.map((recipe) => recipe.name).join(", ")}.` : "",
    input.includeFoods.length ?
      `Treat these as soft preferences and favor them only when they fit naturally; do not force them into every option: ${input.includeFoods.join(", ")}.` : "",
    input.avoidFoods.length ?
      `Never use or mention these avoided foods anywhere in an option: ${input.avoidFoods.join(", ")}.` : "",
    "Return only the requested options in the required schema.",
  ].join(" ");
}

/** Generate twelve valid options per category, replacing rejected candidates. */
async function generateMealOptions(apiKey, input) {
  const systemPrompt = "You are a practical meal planner. Return exactly " +
    "the structured recipe options requested, with realistic one-serving " +
    "cost estimates in CAD.";
  const prompt = getMealOptionsPrompt(input);
  const initialOptions = await callOpenAI(
      apiKey,
      systemPrompt,
      prompt,
      "weekly_meal_options",
      mealOptionsSchema,
  );
  const options = normalizeMealOptions(initialOptions, input);

  const fillOptions = async (category) => {
    const key = `${category}Options`;
    let attempts = 0;
    while (options[key].length < 12 && attempts < 2) {
      const needed = 12 - options[key].length;
      const batch = await callOpenAI(
          apiKey,
          systemPrompt,
          getMealOptionReplacementPrompt(
              input,
              category,
              needed,
              options[key],
          ),
          "weekly_meal_option_replacements",
          mealOptionBatchSchema,
      );
      const replacements = normalizeOptionList(
          batch && batch.options,
          input,
          options[key].map((recipe) => recipe.name),
      );
      options[key].push(...replacements.slice(0, needed));
      attempts++;
    }
    if (options[key].length < 12) {
      throw new Error(
          `The generated meal options are incomplete after filtering ` +
          `${category} recipes; only ${options[key].length} valid options remain.`,
      );
    }
    options[key] = options[key].slice(0, 12);
  };

  await Promise.all(["lunch", "dinner"].map(fillOptions));
  return options;
}

/** Generate and validate a plan, retrying once if a recipe is incomplete. */
async function generateDraft(apiKey, input) {
  const systemPrompt = "You are a careful meal planner. Follow the JSON schema exactly. " +
    "Estimate typical grocery package prices in CAD; never claim " +
    "that estimates are live or verified.";
  const prompt = getMealPlanPrompt(input);
  const requestPlan = async (userPrompt) => normalizeDraft(
      await callOpenAI(
          apiKey,
          systemPrompt,
          userPrompt,
          "affordable_meal_plan",
      ),
      input.dayCount,
      input,
      input.skipMeals,
  );

  try {
    return await requestPlan(prompt);
  } catch (error) {
    if (!error) {
      throw error;
    }
    let correction;
    if (error.message === "A generated recipe is incomplete.") {
      correction = " The previous draft had an incomplete unskipped recipe " +
        "slot. Regenerate the entire plan and ensure every unskipped slot " +
        "has a name, description, 2 to 10 ingredients, and 1 to 8 instructions.";
    } else if (error.message.startsWith(
        "The generated plan contains foods marked avoid:",
    )) {
      correction = ` The previous draft mentioned avoided foods. Do not use ` +
        `or mention these terms anywhere in any recipe: ${input.avoidFoods.join(", ")}.`;
    } else {
      throw error;
    }
    const retryPrompt = prompt + correction;
    return requestPlan(retryPrompt);
  }
}

/** Fetch and parse a response from OpenAI with a bounded timeout. */
async function fetchJSON(url, options) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), OPENAI_TIMEOUT_MS);
  try {
    const response = await fetch(url, Object.assign({}, options, {signal: controller.signal}));
    const result = await response.json();
    if (!response.ok) {
      throw new RequestError(
          502,
          `OpenAI returned an error (${response.status}).`,
      );
    }
    return result;
  } catch (error) {
    if (error instanceof RequestError) throw error;
    if (error.name === "AbortError") {
      throw new RequestError(504, "OpenAI took too long to respond.");
    }
    throw new RequestError(502, "Couldn't reach OpenAI. Please try again.");
  } finally {
    clearTimeout(timer);
  }
}

/** Request structured meal-plan JSON from the OpenAI Responses API. */
async function callOpenAI(
    apiKey,
    systemPrompt,
    userPrompt,
    schemaName,
    schema = planSchema,
) {
  const result = await fetchJSON("https://api.openai.com/v1/responses", {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: MODEL,
      max_output_tokens: 12000,
      input: [
        {role: "system", content: systemPrompt},
        {role: "user", content: userPrompt},
      ],
      text: {
        format: {
          type: "json_schema",
          name: schemaName,
          strict: true,
          schema,
        },
      },
    }),
  });
  const text = result.output && result.output
      .reduce((all, item) => all.concat(item.content || []), [])
      .filter((item) => item.type === "output_text")
      .map((item) => item.text)
      .join("");
  if (!text) throw new RequestError(502, "OpenAI returned no recipe plan.");
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new RequestError(502, "OpenAI returned a plan that couldn't be read.");
  }
}

/** Add exact calendar dates and package totals to the client response. */
function makeResponse(input, pricedPlan) {
  const date = new Date(`${input.startDate}T00:00:00.000Z`);
  const meals = pricedPlan.meals.map((meal) => {
    const mealDate = new Date(date);
    mealDate.setUTCDate(date.getUTCDate() + meal.dayOffset);
    return Object.assign({}, meal, {date: mealDate.toISOString().slice(0, 10)});
  });
  const shoppingList = pricedPlan.shoppingList.map((item) =>
    Object.assign({}, item, {
      title: "Estimated package price",
      source: `OpenAI estimate for ${input.store}`,
    }),
  );
  return {
    meals,
    shoppingList,
    basketTotal: pricedPlan.total,
    overBudget: pricedPlan.overBudget,
    currency: "CAD",
    priceType: "estimate",
  };
}

exports.generateMealPlan = onRequest({
  region: "us-central1",
  timeoutSeconds: 120,
  memory: "512MiB",
  maxInstances: 1,
  concurrency: 1,
  secrets: [OPEN_API_KEY],
}, async (req, res) => {
  const origin = req.get("origin");
  if (!isAllowedOrigin(origin)) return res.status(403).json({error: "This app origin isn't allowed."});
  res.set("Access-Control-Allow-Origin", origin);
  res.set("Vary", "Origin");
  if (req.method === "OPTIONS") {
    res.set("Access-Control-Allow-Methods", "POST, OPTIONS");
    res.set("Access-Control-Allow-Headers", "Content-Type");
    return res.status(204).send("");
  }
  if (req.method !== "POST") return res.status(405).json({error: "Use POST to generate a plan."});

  try {
    const input = validateInput(req.body);
    const openApiKey = OPEN_API_KEY.value();
    if (!openApiKey) {
      throw new RequestError(503, "The recipe service isn't configured yet.");
    }
    if (input.mode === "options") {
      const options = await generateMealOptions(openApiKey, input);
      return res.status(200).json(Object.assign({}, options, {
        currency: "CAD",
        priceType: "estimate",
      }));
    }
    const draft = await generateDraft(openApiKey, input);
    const estimates = new Map(draft.shoppingList.map((item) => [
      item.key,
      {
        price: item.estimatedPackagePrice,
        title: "Estimated package price",
        source: `OpenAI estimate for ${input.store}`,
      },
    ]));
    const pricedPlan = pricePlan(draft, estimates, input.budget);
    return res.status(200).json(makeResponse(input, pricedPlan));
  } catch (error) {
    const message = error && error.message ? error.message : "";
    const invalidPlan = message.startsWith("The generated plan") ||
      message.startsWith("The generated meal options") ||
      message.startsWith("A generated") ||
      message.startsWith("The generated shopping list");
    const unavailablePrice = message.startsWith("This plan needs estimates") ||
      message.startsWith("No AI price estimate") ||
      message.startsWith("An AI price estimate");
    const status = error instanceof RequestError ? error.status :
      unavailablePrice ? 422 : invalidPlan ? 502 : 500;
    const publicMessage = error instanceof RequestError || unavailablePrice ?
      message : invalidPlan ? message :
        "Couldn't generate an estimated meal plan. Please try again.";
    console.error("Meal plan generation failed:", error && error.message);
    return res.status(status).json({error: publicMessage});
  }
});

exports._test = {
  isAllowedOrigin,
  validateInput,
  normalizeSkippedMeals,
  getMealPlanPrompt,
  getMealOptionsPrompt,
  normalizeMealOptions,
  generateMealOptions,
  generateDraft,
  makeResponse,
  MAX_PLAN_INGREDIENTS,
};
