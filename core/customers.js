/**
 * A shop's customers and its stamp card.
 *
 * Customers are one row per shop and mobile number (phone_key). Online orders create or update them on their own;
 * register sales are linked when the cashier picks a customer. Spending figures are worked out from the linked sales,
 * so they never drift from the receipts.
 *
 * Loyalty is a stamp card: one stamp per sale of at least stamp_min_spend; stamps_needed stamps earn stamp_reward.
 * A birthday reward (once a year, in the birthday month) and a welcome reward (once, after making an account) are optional.
 * Rewards are things the shop gives by hand ("Free drink", "₱50 off"); redeeming one records it.
 */
const crypto = require("crypto")
const {query} = require("./db")
const {phoneKey} = require("./phone")
const {planForShop} = require("./plans")

/** The sale total of transaction alias t: items, plus service charge, less senior/PWD discount */
const SALE_TOTAL = `((SELECT COALESCE(SUM(ti.price * ti.quantity), 0) FROM transaction_items ti WHERE ti.transaction_id = t.ID)
    + COALESCE(t.service_charge, 0) - COALESCE(t.discount, 0) - COALESCE(t.vat_exempt, 0))`

const LOYALTY_COLUMNS = `loyalty_enabled, stamps_needed, stamp_min_spend, stamp_reward, birthday_reward, welcome_reward`

const money = (n) => Math.round(Number(n || 0) * 100) / 100

const cleanText = (value, max) => {
    if( value === undefined || value === null ) return ''
    if( typeof value !== 'string' ) return null
    const v = value.trim().replace(/\s+/g, ' ')
    return v.length > max ? null : v
}

/** Shop row (with LOYALTY_COLUMNS) + its plan → the settings, and whether the stamp card is running */
const loyaltyFrom = (shop, plan) => {
    const settings = {
        enabled: !!Number(shop.loyalty_enabled),
        stamps_needed: Math.max(2, Number(shop.stamps_needed) || 10),
        stamp_min_spend: money(shop.stamp_min_spend),
        stamp_reward: shop.stamp_reward || '',
        birthday_reward: shop.birthday_reward || '',
        welcome_reward: shop.welcome_reward || '',
    }
    return { ...settings, allowed: !!(plan && plan.loyalty), active: settings.enabled && !!(plan && plan.loyalty) && !!settings.stamp_reward }
}

const loyaltyForShop = async (shop_id) => {
    const shop = (await query(`SELECT ${LOYALTY_COLUMNS} FROM shops WHERE ID = ?`, [shop_id]) || [])[0]
    if( !shop ) return loyaltyFrom({}, null)
    return loyaltyFrom(shop, await planForShop(shop_id))
}

/** What a customer can redeem now: [{ type, reward }] */
const availableRewards = async (customer, loyalty) => {
    if( !customer || !loyalty.active ) return []
    const rewards = []
    if( customer.stamps >= loyalty.stamps_needed ) rewards.push({ type: 'stamps', reward: loyalty.stamp_reward })
    const used = await query(
        `SELECT type, MAX(date_created) AS last FROM loyalty_events WHERE customer_id = ? AND type IN ('birthday', 'welcome') GROUP BY type`,
        [customer.ID]
    ) || []
    const last = (type) => (used.find(u => u.type === type) || {}).last
    if( loyalty.birthday_reward && customer.birthday ) {
        const month = new Date(customer.birthday).getMonth()
        const now = new Date()
        const usedAt = last('birthday')
        if( month === now.getMonth() && !(usedAt && new Date(usedAt).getFullYear() === now.getFullYear()) )
            rewards.push({ type: 'birthday', reward: loyalty.birthday_reward })
    }
    if( loyalty.welcome_reward && customer.account_since && !last('welcome') )
        rewards.push({ type: 'welcome', reward: loyalty.welcome_reward })
    return rewards
}

/**
 * Inside a sale's database transaction: one stamp when the sale is big enough. Returns the stamps earned (0 or 1).
 */
const earnStamp = async (q, loyalty, { shop_id, customer_id, amount, transaction_id, user_id = null }) => {
    if( !customer_id || !loyalty.active || money(amount) < loyalty.stamp_min_spend ) return 0
    await q(`UPDATE customers SET stamps = stamps + 1 WHERE ID = ? AND shop_id = ?`, [customer_id, shop_id])
    await q(`INSERT INTO loyalty_events (shop_id, customer_id, type, stamps, transaction_id, user_id) VALUES (?, ?, 'earn', 1, ?, ?)`,
        [shop_id, customer_id, transaction_id, user_id])
    return 1
}

/** Marks the customer as seen now (a sale or an order) */
const touch = (q, customer_id) => q(`UPDATE customers SET last_seen = CURRENT_TIMESTAMP() WHERE ID = ?`, [customer_id])

/**
 * Inside a database transaction: finds the shop's customer with this mobile number, or adds one, and refreshes
 * the details given (blank ones are left as they were). Returns the customer ID, or null for an unusable number.
 * opt_in only ever turns marketing emails on; customers turn them off from their account or an unsubscribe link.
 */
const upsertCustomer = async (q, shop_id, { name, phone, email, address, landmark, delivery_zone, opt_in = false }) => {
    const key = phoneKey(phone)
    if( !key || !name ) return null
    await q(
        `INSERT INTO customers (shop_id, name, phone, phone_key, email, address, landmark, delivery_zone, marketing_opt_in, unsub_token, last_seen)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP())
         ON DUPLICATE KEY UPDATE name = VALUES(name), phone = VALUES(phone), email = COALESCE(VALUES(email), email),
            address = COALESCE(VALUES(address), address), landmark = COALESCE(VALUES(landmark), landmark),
            delivery_zone = COALESCE(VALUES(delivery_zone), delivery_zone),
            marketing_opt_in = GREATEST(marketing_opt_in, VALUES(marketing_opt_in)), last_seen = CURRENT_TIMESTAMP()`,
        [shop_id, name, phone, key, email || null, address || null, landmark || null, delivery_zone || null, opt_in ? 1 : 0, crypto.randomBytes(20).toString('hex')]
    )
    const row = (await q(`SELECT ID FROM customers WHERE shop_id = ? AND phone_key = ?`, [shop_id, key]))[0]
    return row ? row.ID : null
}

/** Spending figures for these customer IDs: Map(ID → { orders, spent, first, last }) */
const statsFor = async (shop_id, ids) => {
    const map = new Map()
    if( !ids.length ) return map
    const rows = await query(
        `SELECT t.customer_id, COUNT(*) AS orders, COALESCE(SUM(${SALE_TOTAL}), 0) AS spent, MIN(t.date_created) AS first, MAX(t.date_created) AS last
         FROM transactions t WHERE t.shop_id = ? AND t.customer_id IN (${ids.map(() => '?').join(',')}) GROUP BY t.customer_id`,
        [shop_id, ...ids]
    ) || []
    for( const r of rows ) map.set(String(r.customer_id), { orders: Number(r.orders), spent: money(r.spent), first: r.first, last: r.last })
    return map
}

/** Tags typed as "VIP, wholesale" → "VIP, Wholesale" (trimmed, de-duplicated, at most 10) */
const cleanTags = (value) => {
    const list = (Array.isArray(value) ? value : String(value || '').split(','))
        .map(t => String(t).trim().replace(/\s+/g, ' ').slice(0, 30)).filter(Boolean)
    const seen = new Set()
    return list.filter(t => !seen.has(t.toLowerCase()) && seen.add(t.toLowerCase())).slice(0, 10)
}
const tagList = (tags) => cleanTags(tags)

/** YYYY-MM-DD → the same string, or '' for blank, or null when invalid */
const cleanBirthday = (value) => {
    if( value === undefined || value === null || value === '' ) return ''
    if( typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) ) return null
    const d = new Date(`${value}T00:00:00`)
    if( isNaN(d) || d > new Date() || d.getFullYear() < 1900 ) return null
    return value
}

/** A DATE column as YYYY-MM-DD (mysql2 returns a Date at local midnight) */
const ymd = (value) => {
    if( !value ) return null
    if( typeof value === 'string' ) return value.slice(0, 10)
    const d = new Date(value)
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

module.exports = {
    SALE_TOTAL, LOYALTY_COLUMNS, loyaltyFrom, loyaltyForShop, availableRewards, earnStamp, touch, upsertCustomer, statsFor,
    cleanText, cleanTags, tagList, cleanBirthday, ymd, money, phoneKey,
}
