import { safeError } from '@/lib/safeError';
import { NextResponse } from 'next/server'
import Anthropic from '@anthropic-ai/sdk'
import { createClient } from '@supabase/supabase-js'
import { getSubscriptionSummary } from '@/lib/native-subscriptions/store'
import { createAdminSupabaseClient } from '@/utils/supabase/admin'
import { createServerSupabaseClient } from '@/utils/supabase/server'

const CATEGORY_RULES: Array<{ category: string; keywords: string[] }> = [
  { category: 'Produce', keywords: ['spinach', 'broccoli', 'tomato', 'lettuce', 'avocado', 'banana', 'apple', 'berry', 'berries', 'blueberry', 'blueberries', 'strawberry', 'strawberries', 'raspberry', 'raspberries', 'carrot', 'onion', 'zucchini', 'courgette', 'pepper', 'lemon', 'asparagus', 'cucumber', 'kale', 'aubergine', 'potato', 'potatoes', 'pineapple'] },
  { category: 'Protein', keywords: ['chicken', 'turkey', 'beef', 'pork', 'salmon', 'tuna', 'shrimp', 'prawn', 'egg', 'eggs', 'protein powder', 'vegan protein', 'tofu', 'tempeh', 'falafel', 'lentil', 'lentils', 'chickpea', 'chickpeas', 'bean', 'beans', 'kidney beans', 'black beans'] },
  { category: 'Grains', keywords: ['rice', 'quinoa', 'pasta', 'oat', 'oats', 'bread', 'toast', 'wrap', 'tortilla', 'granola', 'noodle', 'noodles'] },
  { category: 'Pantry', keywords: ['oil', 'salt', 'soy sauce', 'tamari', 'broth', 'stock', 'honey', 'almond butter', 'peanut butter', 'maple syrup', 'nuts', 'seeds', 'chia', 'hummus', 'houmous', 'miso', 'coconut pot', 'soya drink'] },
  { category: 'Dairy', keywords: ['milk', 'cheese', 'butter', 'cream', 'yoghurt', 'yogurt', 'cottage cheese', 'paneer', 'halloumi', 'parmesan', 'skyr'] },
  { category: 'Herbs & Spices', keywords: ['garlic', 'basil', 'cumin', 'paprika', 'oregano', 'turmeric', 'ginger'] },
]

const classifyIngredient = (ingredient: string) => {
  const normalized = ingredient.toLowerCase();
  const match = CATEGORY_RULES.find((rule) => rule.keywords.some((keyword) => normalized.includes(keyword)));
  return match?.category ?? 'Other';
}

const groupIngredients = (ingredients: string[]) => {
  const cleanMap = new Map<string, string>()
  ingredients.forEach((ingredient) => {
    const key = ingredient.trim()
    if (key) {
      const normalized = key.toLowerCase()
      if (!cleanMap.has(normalized)) {
        cleanMap.set(normalized, key)
      }
    }
  })

  const buckets: Record<string, string[]> = {}

  Array.from(cleanMap.values()).forEach((ingredient) => {
    const category = classifyIngredient(ingredient)
    buckets[category] = buckets[category] ?? []
    buckets[category].push(ingredient)
  })

  return Object.entries(buckets).map(([category, items]) => ({ category, items }))
}

const getJsonFromText = (text: string) => {
  const cleaned = text
    .trim()
    .replace(/^```(?:json)?/i, '')
    .replace(/```$/i, '')
    .trim()

  try {
    return JSON.parse(cleaned)
  } catch {
    const firstArray = cleaned.indexOf('[')
    const lastArray = cleaned.lastIndexOf(']')
    if (firstArray >= 0 && lastArray > firstArray) {
      return JSON.parse(cleaned.slice(firstArray, lastArray + 1))
    }
    throw new Error('AI returned invalid JSON')
  }
}

const getMealPlanErrorDetails = (err: unknown) => {
  const error = err as {
    name?: string
    message?: string
    status?: number
    code?: string
    type?: string
    request_id?: string
    response?: {
      status?: number
      data?: {
        error?: {
          message?: string
          type?: string
          code?: string
          status?: number
          request_id?: string
        }
      }
    }
    error?: {
      message?: string
      type?: string
      code?: string
      status?: number
      request_id?: string
    }
  }

  const providerError = error?.response?.data?.error ?? error?.error
  const message = [
    error?.message,
    providerError?.message,
  ]
    .filter(Boolean)
    .join(' ')
    .trim() || String(err)

  return {
    name: error?.name,
    status: error?.status ?? error?.response?.status ?? providerError?.status,
    type: error?.type ?? providerError?.type,
    code: error?.code ?? providerError?.code,
    requestId: error?.request_id ?? providerError?.request_id,
    message,
  }
}

const getPublicMealPlanError = (err: unknown) => {
  const details = getMealPlanErrorDetails(err)
  const lowerMessage = details.message.toLowerCase()
  const lowerType = String(details.type ?? '').toLowerCase()
  const lowerCode = String(details.code ?? '').toLowerCase()

  if (
    lowerMessage.includes('credit balance') ||
    lowerMessage.includes('balance is too low') ||
    lowerMessage.includes('purchase credits') ||
    lowerMessage.includes('insufficient credits') ||
    lowerMessage.includes('quota') ||
    lowerType.includes('billing') ||
    lowerCode.includes('billing') ||
    lowerCode.includes('quota') ||
    (
      details.status === 400 &&
      (lowerMessage.includes('billing') ||
        lowerMessage.includes('credit') ||
        lowerMessage.includes('balance'))
    ) ||
    (
      details.status === 403 &&
      (lowerMessage.includes('billing') ||
        lowerMessage.includes('credit') ||
        lowerMessage.includes('balance'))
    )
  ) {
    return {
      status: 503,
      message:
        'Meal planner is temporarily unavailable. Please try again later or contact support.',
    }
  }

  if (
    details.status === 401 ||
    details.status === 403 ||
    lowerType.includes('authentication') ||
    lowerType.includes('permission') ||
    lowerMessage.includes('api key') ||
    lowerMessage.includes('x-api-key') ||
    lowerMessage.includes('not authorized') ||
    lowerMessage.includes('permission')
  ) {
    return {
      status: 503,
      message: 'Meal planner is temporarily unavailable because the AI service is not configured correctly.',
    }
  }

  if (
    details.status === 429 ||
    lowerType.includes('rate') ||
    lowerCode.includes('rate') ||
    lowerMessage.includes('rate limit')
  ) {
    return {
      status: 429,
      message: 'Meal planner is busy right now. Please wait a minute and try again.',
    }
  }

  if (lowerMessage.includes('invalid json') || lowerMessage.includes('ai returned invalid json')) {
    return {
      status: 502,
      message: 'Meal planner returned an unreadable plan. Please try again.',
    }
  }

  if (lowerMessage.includes('server is missing required configuration')) {
    return {
      status: 503,
      message: 'Meal planner is temporarily unavailable because the server is not configured correctly.',
    }
  }

  return {
    status: 500,
    message: 'We could not generate your meal plan right now. Please try again shortly.',
  }
}

const logMealPlanError = (err: unknown) => {
  console.error('[generate-meal-plan] failed', safeError(err))
}

const isLikelyBillingProviderError = (details: ReturnType<typeof getMealPlanErrorDetails>) => {
  const raw = JSON.stringify(details).toLowerCase()
  const hasBillingKeyword =
    raw.includes('credit') ||
    raw.includes('balance') ||
    raw.includes('billing') ||
    raw.includes('quota') ||
    raw.includes('insufficient')

  const status = Number(details.status ?? 0)
  const hasBillingStatus = status === 400 || status === 402 || status === 403 || status === 429
  const fromAnthropic =
    raw.includes('anthropic') ||
    raw.includes('claude') ||
    String(details.name ?? '').toLowerCase().includes('anthropic')

  return hasBillingKeyword && (hasBillingStatus || fromAnthropic)
}

type MealEntry = {
  name: string
  ingredients: string[]
  macros: Record<string, number>
  prep_time: string
}

type DietaryPreference = 'none' | 'vegetarian' | 'vegan' | 'glutenFree' | 'dairyFree'

type MealPlanDay = {
  day: string
  meals: Record<string, MealEntry>
}

const DIETARY_RULES: Record<DietaryPreference, string> = {
  vegetarian:
    'STRICT RULE: Every single meal must be 100% vegetarian. Do NOT include any meat, poultry, fish, seafood or meat-based stocks. If a dish traditionally contains meat, use a vegetarian alternative or choose a different dish entirely.',
  vegan:
    'STRICT RULE: Every single meal must be 100% vegan. No meat, fish, dairy, eggs or honey.',
  glutenFree:
    'STRICT RULE: Every single meal must be completely gluten-free. No wheat, barley, rye or regular oats.',
  dairyFree:
    'STRICT RULE: Every single meal must be dairy-free. No milk, cheese, butter, cream or yoghurt.',
  none: '',
}

const DIETARY_EXCLUSIONS: Record<DietaryPreference, string[]> = {
  vegetarian: [
    'bacon', 'beef', 'beef stock', 'chicken', 'chicken stock', 'cod', 'fish', 'ham',
    'lamb', 'lamb stock', 'meat', 'pork', 'prawn', 'prawns', 'salmon', 'seafood',
    'shrimp', 'tuna', 'turkey', 'turkey stock',
  ],
  vegan: [
    'bacon', 'beef', 'beef stock', 'butter', 'cheese', 'chicken', 'chicken stock',
    'cod', 'cream', 'dairy', 'egg', 'eggs', 'fish', 'ham', 'honey', 'lamb',
    'lamb stock', 'meat', 'milk', 'pork', 'prawn', 'prawns', 'salmon', 'seafood',
    'shrimp', 'tuna', 'turkey', 'turkey stock', 'yoghurt', 'yogurt',
  ],
  glutenFree: [
    'barley', 'bread', 'breadcrumbs', 'bulgur', 'couscous', 'flour', 'granola',
    'noodle', 'noodles', 'oat', 'oats', 'pasta', 'rye', 'seitan', 'toast', 'tortilla',
    'wrap', 'wheat', 'wholemeal', 'wholewheat',
  ],
  dairyFree: [
    'butter', 'cheese', 'cream', 'creme fraiche', 'dairy', 'ghee', 'milk', 'paneer',
    'parmesan', 'yoghurt', 'yogurt',
  ],
  none: [],
}

const normalizeDietaryPreference = (value: unknown): DietaryPreference => {
  if (typeof value !== 'string') return 'none'
  const normalized = value.trim().toLowerCase().replace(/[\s_-]/g, '')

  if (normalized === 'vegetarian') return 'vegetarian'
  if (normalized === 'vegan') return 'vegan'
  if (normalized === 'glutenfree') return 'glutenFree'
  if (normalized === 'dairyfree') return 'dairyFree'
  return 'none'
}

const getDietaryExclusionList = (dietaryPreference: DietaryPreference) => {
  return DIETARY_EXCLUSIONS[dietaryPreference].join(', ')
}

const getPreferenceExclusions = (preferences: unknown) => {
  if (typeof preferences !== 'string') return []

  const normalized = ` ${preferences.toLowerCase().replace(/[^a-z0-9]+/g, ' ')} `
  const exclusions = new Set<string>()

  const addTerms = (terms: string[]) => {
    terms.forEach((term) => exclusions.add(term))
  }

  if (
    normalized.includes(' no fish ') ||
    normalized.includes(' fish free ') ||
    normalized.includes(' without fish ') ||
    normalized.includes(' avoid fish ')
  ) {
    addTerms(['fish', 'seafood', 'cod', 'salmon', 'tuna', 'prawn', 'prawns', 'shrimp'])
  }

  if (
    normalized.includes(' no seafood ') ||
    normalized.includes(' seafood free ') ||
    normalized.includes(' without seafood ') ||
    normalized.includes(' avoid seafood ')
  ) {
    addTerms(['seafood', 'fish', 'cod', 'salmon', 'tuna', 'prawn', 'prawns', 'shrimp'])
  }

  if (normalized.includes(' no shellfish ') || normalized.includes(' shellfish free ')) {
    addTerms(['shellfish', 'prawn', 'prawns', 'shrimp'])
  }

  const directNoTerms: Record<string, string[]> = {
    beef: ['beef'],
    chicken: ['chicken'],
    pork: ['pork', 'bacon', 'ham'],
    turkey: ['turkey'],
    lamb: ['lamb'],
    egg: ['egg', 'eggs'],
    eggs: ['egg', 'eggs'],
    dairy: ['milk', 'cheese', 'butter', 'cream', 'yoghurt', 'yogurt', 'paneer', 'halloumi', 'parmesan', 'skyr'],
    milk: ['milk'],
    cheese: ['cheese', 'paneer', 'halloumi', 'parmesan'],
    nuts: ['nuts', 'almond butter', 'peanut butter'],
  }

  Object.entries(directNoTerms).forEach(([term, terms]) => {
    if (
      normalized.includes(` no ${term} `) ||
      normalized.includes(` without ${term} `) ||
      normalized.includes(` avoid ${term} `) ||
      normalized.includes(` ${term} free `)
    ) {
      addTerms(terms)
    }
  })

  return Array.from(exclusions)
}

const getCombinedExclusions = (dietaryPreference: DietaryPreference, preferenceExclusions: string[] = []) => {
  return Array.from(new Set([...DIETARY_EXCLUSIONS[dietaryPreference], ...preferenceExclusions]))
}

const hasFlaggedDietaryTerm = (text: string, exclusions: string[]) => {
  if (!exclusions.length) return false

  const normalized = ` ${text.toLowerCase().replace(/[^a-z0-9]+/g, ' ')} `

  return exclusions.some((term) => {
    const escaped = term.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
    return escaped && normalized.includes(` ${escaped} `)
  })
}

const filterMealPlanForExclusions = (plan: unknown[], exclusions: string[]): MealPlanDay[] => {
  if (exclusions.length === 0) return plan as MealPlanDay[]

  return plan
    .map((day, dayIndex) => {
      const aiDay = day as { day?: unknown; meals?: Record<string, unknown> }
      const meals = Object.entries(aiDay.meals ?? {}).reduce<Record<string, MealEntry>>((safeMeals, [mealType, meal]) => {
        const candidate = meal as Partial<MealEntry>
        const ingredients = Array.isArray(candidate.ingredients)
          ? candidate.ingredients.filter((ingredient): ingredient is string => typeof ingredient === 'string')
          : []
        const searchable = [candidate.name, ...ingredients].filter(Boolean).join(' ')

        if (!hasFlaggedDietaryTerm(searchable, exclusions)) {
          safeMeals[mealType] = {
            name: typeof candidate.name === 'string' ? candidate.name : '',
            ingredients,
            macros: candidate.macros && typeof candidate.macros === 'object' ? candidate.macros : {},
            prep_time: typeof candidate.prep_time === 'string' ? candidate.prep_time : '',
          }
        }

        return safeMeals
      }, {})

      return {
        day: typeof aiDay.day === 'string' ? aiDay.day : `Day ${dayIndex + 1}`,
        meals,
      }
    })
    .filter((day) => Object.keys(day.meals).length > 0)
}

export const maxDuration = 60

export async function GET(req: Request) {
  const requestId = req.headers.get('x-request-id') ?? crypto.randomUUID()
  const headers = { 'Cache-Control': 'private, no-store' }
  try {
    const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL
    const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY
    if (!supabaseUrl || !serviceRoleKey) {
      return NextResponse.json({ error: 'Meal plans are temporarily unavailable.', requestId }, { status: 503, headers })
    }

    const admin = createClient(supabaseUrl, serviceRoleKey, { auth: { persistSession: false } })
    const authSupabase = await createServerSupabaseClient()
    const bearerToken = req.headers.get('authorization')?.match(/^Bearer\s+(.+)$/i)?.[1]
    const authResult = bearerToken
      ? await admin.auth.getUser(bearerToken)
      : await authSupabase.auth.getUser()
    const user = authResult.data.user
    if (!user) return NextResponse.json({ error: 'Unauthorized', requestId }, { status: 401, headers })

    let isPro: boolean
    try {
      isPro = (await getSubscriptionSummary(createAdminSupabaseClient(), user.id)).isPro
    } catch (error) {
      console.error('[generate-meal-plan] entitlement lookup failed', safeError(error))
      return NextResponse.json(
        { error: 'We could not verify your Pro access. Please try again.', requestId },
        { status: 503, headers },
      )
    }
    if (!isPro) {
      return NextResponse.json(
        { error: 'Meal plan access requires Dad Health Pro.', code: 'pro_required', requestId },
        { status: 403, headers },
      )
    }

    const { data, error } = await admin
      .from('meal_plans')
      .select('id, plan, grocery_list, created_at')
      .eq('user_id', user.id)
      .eq('source', 'ai_generated')
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle()
    if (error) {
      console.error('[generate-meal-plan] saved plan lookup failed', { requestId, ...safeError(error) })
      return NextResponse.json({ error: 'We could not load your saved meal plan.', requestId }, { status: 500, headers })
    }
    return NextResponse.json({ savedPlan: data ?? null, requestId }, { headers })
  } catch (error) {
    console.error('[generate-meal-plan] saved plan request failed', { requestId, ...safeError(error) })
    return NextResponse.json({ error: 'We could not load your saved meal plan.', requestId }, { status: 500, headers })
  }
}

export async function POST(req: Request) {
  const requestId = req.headers.get('x-request-id') ?? crypto.randomUUID()

  try {
    const anthropicKey = process.env.ANTHROPIC_API_KEY
    const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL
    const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY

    if (!anthropicKey || !supabaseUrl || !serviceRoleKey) {
      const missing = [
        !anthropicKey && 'ANTHROPIC_API_KEY',
        !supabaseUrl && 'NEXT_PUBLIC_SUPABASE_URL',
        !serviceRoleKey && 'SUPABASE_SERVICE_ROLE_KEY',
      ].filter(Boolean)

      console.error('[generate-meal-plan] Missing env vars:', missing)
      return NextResponse.json(
        { error: 'Meal plans are temporarily unavailable.' },
        { status: 503 },
      )
    }

    const nativeSupabase = createClient(supabaseUrl, serviceRoleKey, { auth: { persistSession: false } })
    const authSupabase = await createServerSupabaseClient()
    const bearerToken = req.headers.get('authorization')?.match(/^Bearer\s+(.+)$/i)?.[1]
    const authResult = bearerToken
      ? await nativeSupabase.auth.getUser(bearerToken)
      : await authSupabase.auth.getUser()
    const user = authResult.data.user

    if (!user) {
      return NextResponse.json({ error: 'Unauthorized', requestId }, { status: 401 })
    }

    let isPro: boolean
    try {
      isPro = (await getSubscriptionSummary(createAdminSupabaseClient(), user.id)).isPro
    } catch (error) {
      console.error('[generate-meal-plan] entitlement lookup failed', safeError(error))
      return NextResponse.json(
        { error: 'We could not verify your Pro access. Please try again.' },
        { status: 503 },
      )
    }

    if (!isPro) {
      return NextResponse.json(
        { error: 'Meal plan generation requires Dad Health Pro.', code: 'pro_required', requestId },
        { status: 403 },
      )
    }

    const body = await req.json().catch(() => null)

    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return NextResponse.json(
        { error: 'Please provide valid meal plan preferences.', code: 'invalid_input', requestId },
        { status: 400 },
      )
    }

    const { calorieTarget, preferences = '', dietaryPreference: rawDietaryPreference, mealsPerDay, adults } = body

    const invalidInput =
      !Number.isInteger(calorieTarget) || calorieTarget < 1200 || calorieTarget > 4500
        ? 'Calories must be between 1200 and 4500.'
        : !Number.isInteger(mealsPerDay) || mealsPerDay < 2 || mealsPerDay > 5
          ? 'Choose between 2 and 5 meals per day.'
          : !Number.isInteger(adults) || adults < 1 || adults > 6
            ? 'Choose between 1 and 6 adults.'
            : typeof preferences !== 'string' || preferences.length > 300
              ? 'Meal preferences must be 300 characters or fewer.'
              : null

    if (invalidInput) {
      return NextResponse.json(
        { error: invalidInput, code: 'invalid_input', requestId },
        { status: 400 },
      )
    }

    const dietaryPreference = normalizeDietaryPreference(rawDietaryPreference)

    const quota = await nativeSupabase.rpc("consume_ai_generation_rate_limit", {
      p_user_id: user.id,
      p_generation_type: "meal_plan",
    });

    const limit = Array.isArray(quota.data) && quota.data.length === 1
      ? quota.data[0]
      : null;

    if (
      quota.error ||
      !limit ||
      typeof limit.allowed !== "boolean" ||
      !Number.isInteger(limit.retry_after_seconds) ||
      (limit.allowed
        ? limit.retry_after_seconds !== 0
        : limit.retry_after_seconds < 1 || limit.retry_after_seconds > 3600)
    ) {
      return NextResponse.json(
        {
          code: "temporarily_unavailable",
          error: "Meal plan generation is temporarily unavailable. Please try again.",
          requestId,
        },
        { status: 503 },
      );
    }

    if (!limit.allowed) {
      return NextResponse.json(
        {
          code: "rate_limited",
          error: "You have reached your hourly generation limit. Please wait and try again.",
          requestId,
        },
        {
          status: 429,
          headers: {
            "Retry-After": String(limit.retry_after_seconds),
          },
        },
      );
    }

    const anthropic = new Anthropic({
  apiKey: anthropicKey,
  timeout: 40000,
  maxRetries: 0,
})

    const anthropicModel = process.env.ANTHROPIC_MODEL || 'claude-sonnet-4-6'

    // ── Variety seed: unique per request so Claude never returns a cached/similar plan ──
    const varietySeed = Math.random().toString(36).substring(2, 8)
    const weekOffset = Math.floor(Date.now() / (1000 * 60 * 60 * 24 * 7))

    const dietaryRule = DIETARY_RULES[dietaryPreference]
    const preferenceExclusions = getPreferenceExclusions(preferences)
    const combinedExclusions = getCombinedExclusions(dietaryPreference, preferenceExclusions)
    const dietaryExclusions = getDietaryExclusionList(dietaryPreference)
    const preferenceExclusionList = preferenceExclusions.join(', ')

    const prompt = `
You are a meal planner for dads.

${dietaryRule}

Create a 5-day meal plan. Session: ${varietySeed}-${weekOffset}

Requirements:
- Calories per day: ${calorieTarget}
- Dietary preference: ${dietaryPreference}
- Preferences: ${preferences || 'none'}
- Meals per day: ${mealsPerDay}
- Adults: ${adults}
- Each meal must satisfy ALL dietary requirements above without exception.
- Do not include any meal that violates the dietary rules, even partially.
${dietaryExclusions ? `- Explicitly exclude these ingredients and related dishes: ${dietaryExclusions}.` : ''}
${preferenceExclusionList ? `- STRICT PREFERENCE RULE: The user's preferences explicitly exclude these ingredients and related dishes: ${preferenceExclusionList}. Treat this as mandatory, not optional.` : ''}
- Use British English spelling and wording only (for example: favourite, yoghurt, courgette, aubergine, mince, wholemeal).
- Use UK context where examples are needed, with a natural Manchester/United Kingdom tone.
- Use metric measurements for ingredients and prep directions (g, kg, ml, l, tsp, tbsp).
- Keep meal names and ingredient choices realistic for UK supermarkets.
- Keep the response culturally neutral and practical for families living in the UK.
- IMPORTANT: Generate COMPLETELY DIFFERENT meals each time — never repeat the same meal twice across the 5 days.
- Vary cuisines across the week: include at least 2 different cultural influences (e.g. Italian, Asian, Mexican, Middle Eastern, British).
- Vary protein sources each day — do not use the same main protein on consecutive days.
- Keep every ingredient list under 4 items.
- Keep meal names short.
- Keep macros compact using only protein, carbs, fat.
- Do not include explanations or notes.

Return ONLY JSON in this format:
[
  {
    "day": "Day 1",
    "meals": {
      "breakfast": { "name": "", "ingredients": [], "macros": {}, "prep_time": "" },
      "lunch": { "name": "", "ingredients": [], "macros": {}, "prep_time": "" },
      "dinner": { "name": "", "ingredients": [], "macros": {}, "prep_time": "" },
      "snack": { "name": "", "ingredients": [], "macros": {}, "prep_time": "" }
    }
  }
]
`

    const response = await anthropic.messages.create({
  model: anthropicModel,
  max_tokens: 4000,
  temperature: 0.2,
  system: 'You are a meal planning API. Return ONLY valid JSON.',
  messages: [{ role: 'user', content: prompt }],
}) as Anthropic.Message


    const textBlock = response.content.find((block) => {
      return (block && typeof block === 'object' && (block as { type?: unknown }).type === 'text')
    }) as { type: 'text'; text: string } | undefined

    const text = textBlock?.text ?? ''
    const plan = getJsonFromText(text)

    if (!Array.isArray(plan)) {
      throw new Error('Invalid meal plan response from AI')
    }

    const validatedPlan = filterMealPlanForExclusions(plan, combinedExclusions)

    if (validatedPlan.length === 0) {
      throw new Error('AI returned a meal plan that violated dietary requirements')
    }

    const ingredients: string[] = []

    validatedPlan.forEach((day) => {
      Object.values(day.meals ?? {}).forEach((meal) => {
        if (Array.isArray(meal.ingredients)) {
          meal.ingredients.forEach((ingredient) => {
            if (typeof ingredient === 'string') ingredients.push(ingredient)
          })
        }
      })
    })


    const groceryList = groupIngredients(ingredients)

    const { data, error } = await nativeSupabase
      .from('meal_plans')
      .insert({
        user_id: user.id,
        source: 'ai_generated',
        plan: validatedPlan,
        grocery_list: groceryList,
        preferences: preferences || dietaryPreference !== 'none' ? { text: preferences, dietaryPreference } : null,
        adults: Number(adults) || 1,
      })
      .select()
      .single()

    if (error) throw error

    return NextResponse.json(data)
  } catch (err) {
    // Add extra context for Anthropic issues (helps diagnose prod 404s)
    const details = getMealPlanErrorDetails(err)


    logMealPlanError(err)

    const isBillingIssue = isLikelyBillingProviderError(details)

    if (isBillingIssue) {
      return NextResponse.json(
        {
          error: 'Meal planner is temporarily unavailable. Please try again later.',
          code: 'provider_unavailable',
          requestId,
        },
        { status: 503 },
      )
    }

    const publicError = getPublicMealPlanError(err)

    let extraMessage: string | null = null

    const message = String(details.message ?? '').toLowerCase()

    if (details.status === 404) {
      extraMessage =
        'The meal planning service is temporarily unavailable. Please try again in a few minutes.'
    } else if (details.status === 401 || details.status === 403) {
      extraMessage =
        'The AI service is currently unavailable. Please try again later.'
    } else if (details.status === 429) {
      extraMessage =
        'Too many requests right now. Please wait a minute and try again.'
    } else if (message.includes('timeout')) {
      extraMessage =
        'The meal planner took too long to respond. Please try again.'
    } else if (message.includes('invalid json')) {
      extraMessage =
        'The AI returned an invalid meal plan. Please try again.'
    }

    return NextResponse.json(
      { error: extraMessage ?? publicError.message },
      { status: publicError.status },
    )

  }
}
