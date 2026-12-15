/**
 * Subscription plans: what each shop may use, and the checks that enforce it.
 *
 * A shop's plan is shops.plan_code until shops.plan_expires passes (NULL = never expires);
 * after that the shop runs on the free plan. Nothing is deleted when a plan lapses: the shop
 * keeps its products and staff, it just can't add more than the free plan allows.
 */
const {query} = require("./db")

const FREE = 'free'
const FEATURES = ['online_orders', 'online_payments', 'exports', 'loyalty']
const CACHE_MS = 60 * 1000

let cache = null, cachedAt = 0

const normalize = (row) => ({
    code: row.code,
    name: row.name,
    description: row.description || '',
    price: Number(row.price) || 0,
    period_days: Number(row.period_days) || 30,
    max_products: row.max_products === null ? null : Number(row.max_products),
    max_staff: row.max_staff === null ? null : Number(row.max_staff),
    online_orders: !!Number(row.online_orders),
    online_payments: !!Number(row.online_payments),
    exports: !!Number(row.exports),
    // Stamp card, rewards and customer emails (older databases without the column: off)
    loyalty: !!Number(row.loyalty),
    sort: Number(row.sort) || 0,
})

// Used only if the plans table can't be read, so a DB hiccup never unlocks paid features
const FALLBACK_FREE = normalize({ code: FREE, name: 'Free', price: 0, period_days: 30, max_products: 100, max_staff: 1, online_orders: 1, online_payments: 0, exports: 0, loyalty: 0 })

const getPlans = async (force = false) => {
    if( !force && cache && Date.now() - cachedAt < CACHE_MS ) return cache
    const rows = await query(`SELECT * FROM plans ORDER BY sort ASC, price ASC`)
    if( rows ) { cache = rows.map(normalize); cachedAt = Date.now() }
    return cache || [FALLBACK_FREE]
}

const clearPlanCache = () => { cache = null }

const getPlan = async (code) => (await getPlans()).find(p => p.code === code) || null

const isExpired = (shop) => !!shop.plan_expires && new Date(shop.plan_expires).getTime() <= Date.now()

/** The plan a shop row (needs plan_code, plan_expires) runs on right now */
const effectivePlan = async (shop) => {
    const plans = await getPlans()
    const free = plans.find(p => p.code === FREE) || FALLBACK_FREE
    if( !shop || !shop.plan_code || isExpired(shop) ) return free
    return plans.find(p => p.code === shop.plan_code) || free
}

const planForShop = async (shop_id) => {
    const row = (await query(`SELECT plan_code, plan_expires FROM shops WHERE ID = ?`, [shop_id]) || [])[0]
    return effectivePlan(row)
}

const usage = async (shop_id) => {
    const [products, staff] = await Promise.all([
        query(`SELECT COUNT(*) AS n FROM products WHERE shop_id = ? AND archived = 0`, [shop_id]),
        query(`SELECT COUNT(*) AS n FROM shop_members WHERE shop_id = ? AND role <> 'owner'`, [shop_id]),
    ])
    return { products: Number(((products || [])[0] || {}).n) || 0, staff: Number(((staff || [])[0] || {}).n) || 0 }
}

/** Sends the standard "your plan doesn't include this" answer */
const planLimit = (res, message) => res.status(403).json({ code: 'plan_limit', severity: 'warn', message })

/**
 * Room for `adding` more active products? Returns an error message, or null when allowed.
 */
const productLimitError = async (shop_id, adding = 1) => {
    const plan = await planForShop(shop_id)
    if( plan.max_products === null ) return null
    const { products } = await usage(shop_id)
    if( products + adding <= plan.max_products ) return null
    const left = Math.max(0, plan.max_products - products)
    return `The ${plan.name} plan allows ${plan.max_products} active products and this shop has ${products}`
        + (adding > 1 && left ? ` (room for ${left} more)` : '')
        + `. Archive some products or upgrade the plan.`
}

const staffLimitError = async (shop_id) => {
    const plan = await planForShop(shop_id)
    if( plan.max_staff === null ) return null
    const { staff } = await usage(shop_id)
    if( staff < plan.max_staff ) return null
    return plan.max_staff === 0
        ? `The ${plan.name} plan doesn't include staff accounts. Upgrade the plan to add staff.`
        : `The ${plan.name} plan allows ${plan.max_staff} staff ${plan.max_staff === 1 ? 'member' : 'members'} besides the owner. Upgrade the plan to add more.`
}

const FEATURE_NAMES = { online_orders: 'Online ordering', online_payments: 'Online payments', exports: 'Excel exports', loyalty: 'Customer rewards and emails' }

const featureError = async (shop_id, feature) => {
    const plan = await planForShop(shop_id)
    return plan[feature] ? null : `${FEATURE_NAMES[feature]} ${['exports', 'loyalty'].includes(feature) ? 'are' : 'is'} not part of the ${plan.name} plan. Upgrade the plan to use it.`
}

/** Route middleware: the current shop's plan must include `feature` (run after resolveShop) */
const requireFeature = (feature) => async (req, res, next) => {
    const error = await featureError(req.shop.ID, feature)
    if( error ) return planLimit(res, error)
    next()
}

module.exports = {
    FREE, FEATURES, getPlans, getPlan, clearPlanCache, effectivePlan, planForShop, usage, isExpired,
    planLimit, productLimitError, staffLimitError, featureError, requireFeature,
}
