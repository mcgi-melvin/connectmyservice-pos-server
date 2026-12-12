/**
 * Shop owners paying the platform for a plan.
 *
 * Paid online through the PLATFORM's PayMongo account (PLATFORM_PAYMONGO_SECRET in .env), never
 * a shop's own key. Like order payments, a checkout only counts once PayMongo itself says it was
 * paid; a webhook just triggers that check. Admins can also record a payment made another way
 * (cash, bank transfer) from the admin dashboard.
 */
const {query, withTransaction} = require("./db")
const {KEY_PATTERN, createCheckout, retrieveCheckout, expireCheckout} = require("./paymongo")
const {appUrl, sendMail} = require("./mailer")
const {getPlan, clearPlanCache} = require("./plans")
const {record} = require("./audit")

const DAY_MS = 24 * 60 * 60 * 1000
const PENDING_HOURS = 24
const CHECK_INTERVAL_MS = 10 * 1000
const lastChecked = new Map()

const platformKey = () => {
    const key = (process.env.PLATFORM_PAYMONGO_SECRET || '').trim()
    return KEY_PATTERN.test(key) ? key : null
}

const contactEmail = () => (process.env.PLATFORM_CONTACT_EMAIL || '').trim() || null

const PAYMENT_COLUMNS = `ID, shop_id, user_id, plan_code, amount, days, method, status, paymongo_session_id, checkout_url, period_end, note, paid_at, date_created`

const toPayment = (row) => row && ({ ...row, ID: String(row.ID), amount: Number(row.amount), days: Number(row.days) })

/**
 * Extends (or starts) a shop's plan inside a transaction. Paying again for the plan the shop is
 * already on adds the days after the current end date; switching plans starts from today.
 * Returns the new end date.
 */
const extendPlan = async (q, shop_id, plan_code, days) => {
    const shop = (await q(`SELECT plan_code, plan_expires FROM shops WHERE ID = ? FOR UPDATE`, [shop_id]))[0]
    if( !shop ) throw new Error('Shop not found')
    const now = Date.now()
    const currentEnd = shop.plan_expires ? new Date(shop.plan_expires).getTime() : null
    // Same plan with no end date (e.g. complimentary): stays without an end date
    if( shop.plan_code === plan_code && shop.plan_expires === null ) return null
    const start = shop.plan_code === plan_code && currentEnd && currentEnd > now ? currentEnd : now
    const end = new Date(start + days * DAY_MS)
    await q(`UPDATE shops SET plan_code = ?, plan_expires = ? WHERE ID = ?`, [plan_code, end, shop_id])
    return end
}

const formatDate = (date) => date ? new Date(date).toLocaleDateString('en-PH', { year: 'numeric', month: 'long', day: 'numeric' }) : 'no end date'

const ownerOf = async (shop_id) => (await query(
    `SELECT users.email, users.first_name, shops.name FROM shops INNER JOIN users ON users.ID = shops.owner_id WHERE shops.ID = ?`, [shop_id]
) || [])[0]

/** Starts a PayMongo checkout for a plan. Returns { payment, checkout_url } or throws with .userMessage */
const startCheckout = async (shop, user, plan) => {
    const key = platformKey()
    if( !key ) throw Object.assign(new Error('No platform key'), { userMessage: 'Online plan payments are not set up yet. Contact us to upgrade.' })

    const inserted = await query(
        `INSERT INTO subscription_payments (shop_id, user_id, plan_code, amount, days, method, status) VALUES (?, ?, ?, ?, ?, 'paymongo', 'pending')`,
        [shop.ID, user.ID, plan.code, plan.price, plan.period_days]
    )
    if( !inserted ) throw Object.assign(new Error('Insert failed'), { userMessage: 'Could not start the payment. Please try again.' })
    const id = (await query(`SELECT ID FROM subscription_payments WHERE shop_id = ? AND status = 'pending' AND paymongo_session_id IS NULL ORDER BY date_created DESC, ID DESC LIMIT 1`, [shop.ID]) || [])[0]
    if( !id ) throw Object.assign(new Error('Insert lookup failed'), { userMessage: 'Could not start the payment. Please try again.' })
    const paymentId = String(id.ID)

    try {
        const checkout = await createCheckout(key, {
            lines: [{ name: `${plan.name} plan, ${plan.period_days} days`, amount: plan.price, quantity: 1 }],
            description: `${shop.name}: ${plan.name} plan`,
            reference: `sub-${paymentId}`,
            successUrl: appUrl(`/store/manage/plan?paid=${paymentId}`),
            cancelUrl: appUrl('/store/manage/plan'),
            customer: { email: user.email, name: `${user.first_name || ''} ${user.last_name || ''}`.trim() },
        })
        await query(`UPDATE subscription_payments SET paymongo_session_id = ?, checkout_url = ? WHERE ID = ?`, [checkout.id, checkout.checkout_url, paymentId])
        return { payment_id: paymentId, checkout_url: checkout.checkout_url }
    } catch (e) {
        await query(`UPDATE subscription_payments SET status = 'failed', note = ? WHERE ID = ?`, [String(e.message).slice(0, 255), paymentId])
        throw Object.assign(e, { userMessage: 'The payment page could not be opened. Please try again in a moment.' })
    }
}

/** Records a confirmed payment exactly once and moves the shop onto the plan */
const applyPaid = async (payment) => {
    const result = await withTransaction(async (q) => {
        const row = (await q(`SELECT ${PAYMENT_COLUMNS} FROM subscription_payments WHERE ID = ? FOR UPDATE`, [payment.ID]))[0]
        if( !row || row.status === 'paid' ) return null
        const end = await extendPlan(q, row.shop_id, row.plan_code, Number(row.days))
        await q(`UPDATE subscription_payments SET status = 'paid', paid_at = CURRENT_TIMESTAMP(), period_end = ? WHERE ID = ?`, [end, row.ID])
        return { row, end }
    })
    if( !result ) return
    const plan = await getPlan(result.row.plan_code)
    const planName = plan ? plan.name : result.row.plan_code
    record(result.row.shop_id, result.row.user_id, 'plan.paid', 'shop', result.row.shop_id,
        `Paid ₱${Number(result.row.amount).toFixed(2)} for the ${planName} plan (until ${formatDate(result.end)})`)
    const owner = await ownerOf(result.row.shop_id)
    if( owner && owner.email ) sendMail({
        to: owner.email,
        subject: `Payment received: ${planName} plan`,
        heading: `Thanks, ${owner.first_name || 'there'}!`,
        lines: [`We received ₱${Number(result.row.amount).toFixed(2)} for ${owner.name}.`, `Your ${planName} plan now runs until ${formatDate(result.end)}.`],
        link: { url: appUrl('/store/manage/plan'), label: 'View your plan' },
    }).catch(() => {})
}

/** Asks PayMongo about a pending plan payment. Returns its status afterwards. */
const checkSubscriptionPayment = async (payment, { force = false } = {}) => {
    if( !payment || payment.method !== 'paymongo' || payment.status !== 'pending' || !payment.paymongo_session_id ) return payment && payment.status
    const now = Date.now()
    if( !force && now - (lastChecked.get(payment.ID) || 0) < CHECK_INTERVAL_MS ) return payment.status
    lastChecked.set(payment.ID, now)
    const key = platformKey()
    if( !key ) return payment.status
    let result
    try {
        result = await retrieveCheckout(key, payment.paymongo_session_id)
    } catch (e) {
        console.error(`Plan payment check ${payment.ID} failed:`, e.message)
        return payment.status
    }
    if( !result.paid ) return payment.status
    await applyPaid(payment)
    lastChecked.delete(payment.ID)
    return 'paid'
}

const loadPayment = async (where, params) => toPayment((await query(`SELECT ${PAYMENT_COLUMNS} FROM subscription_payments WHERE ${where} LIMIT 1`, params) || [])[0])

/** Admin: put a shop on a plan, optionally recording a payment received outside PayMongo */
const grantPlan = async ({ shop_id, plan_code, plan_expires, admin_id, amount = null, note = null }) => {
    await withTransaction(async (q) => {
        await q(`SELECT ID FROM shops WHERE ID = ? FOR UPDATE`, [shop_id])
        await q(`UPDATE shops SET plan_code = ?, plan_expires = ? WHERE ID = ?`, [plan_code, plan_expires, shop_id])
        if( amount !== null ) {
            const days = plan_expires ? Math.max(1, Math.round((new Date(plan_expires).getTime() - Date.now()) / DAY_MS)) : 0
            await q(`INSERT INTO subscription_payments (shop_id, user_id, plan_code, amount, days, method, status, period_end, note, paid_at)
                     VALUES (?, ?, ?, ?, ?, 'manual', 'paid', ?, ?, CURRENT_TIMESTAMP())`, [shop_id, admin_id, plan_code, amount, days, plan_expires, note])
        }
    })
}

/** Pending checkouts older than a day: check one last time, then expire them */
const sweepSubscriptionPayments = async () => {
    const stale = await query(
        `SELECT ${PAYMENT_COLUMNS} FROM subscription_payments WHERE status = 'pending' AND method = 'paymongo'
         AND date_created < (CURRENT_TIMESTAMP() - INTERVAL ${PENDING_HOURS} HOUR) LIMIT 50`
    ) || []
    for( const row of stale.map(toPayment) ) {
        if( await checkSubscriptionPayment(row, { force: true }) === 'paid' ) continue
        const key = platformKey()
        if( key && row.paymongo_session_id && !await expireCheckout(key, row.paymongo_session_id) ) {
            if( await checkSubscriptionPayment(row, { force: true }) === 'paid' ) continue
        }
        await query(`UPDATE subscription_payments SET status = 'expired' WHERE ID = ? AND status = 'pending'`, [row.ID])
    }
}

module.exports = {
    platformKey, contactEmail, startCheckout, checkSubscriptionPayment, loadPayment, grantPlan,
    sweepSubscriptionPayments, toPayment, PAYMENT_COLUMNS, formatDate, clearPlanCache,
}
