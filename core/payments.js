/**
 * Online payment state for orders: confirming payments with PayMongo and expiring unpaid orders.
 */
const {query, withTransaction} = require("./db")
const {decrypt, retrieveCheckout, expireCheckout} = require("./paymongo")
const {ORDER_COLUMNS, withItems} = require("./orders")
const {returnReserved} = require("./orderStock")
const {record} = require("./audit")
const {newOrderToShop, orderPlacedToCustomer, statusToCustomer} = require("./notifications")
const {effectivePlan} = require("./plans")

const UNPAID_TIMEOUT_MINUTES = Number(process.env.UNPAID_ORDER_MINUTES) || 60
const CHECK_INTERVAL_MS = 10 * 1000
const lastChecked = new Map()

/** The shop's PayMongo secret key, or null when online payments are off or no key is saved */
const shopKey = async (shop_id) => {
    const row = (await query(`SELECT payments_enabled, paymongo_secret_enc, plan_code, plan_expires FROM shops WHERE ID = ?`, [shop_id]) || [])[0]
    if( !row || !Number(row.payments_enabled) || !row.paymongo_secret_enc ) return null
    if( !(await effectivePlan(row)).online_payments ) return null
    return decrypt(row.paymongo_secret_enc)
}

/** Key for checking an existing payment: works even if the shop has since switched payments off */
const anyShopKey = async (shop_id) => {
    const row = (await query(`SELECT paymongo_secret_enc FROM shops WHERE ID = ?`, [shop_id]) || [])[0]
    return row && row.paymongo_secret_enc ? decrypt(row.paymongo_secret_enc) : null
}

const loadOrder = async (id) => {
    const order = (await query(`SELECT ${ORDER_COLUMNS}, shop_id FROM orders WHERE ID = ? LIMIT 1`, [id]) || [])[0]
    return order ? (await withItems([order]))[0] : null
}

/**
 * Asks PayMongo whether the order's checkout was paid and records it once.
 * force skips the 10-second throttle (webhooks, staff "check payment").
 * Returns the payment_status after the check.
 */
const checkPayment = async (order, { force = false } = {}) => {
    if( !order || order.payment_method !== 'online' || order.payment_status !== 'pending' || !order.paymongo_session_id ) return order && order.payment_status
    const now = Date.now()
    if( !force && now - (lastChecked.get(order.ID) || 0) < CHECK_INTERVAL_MS ) return order.payment_status
    lastChecked.set(order.ID, now)

    const key = await anyShopKey(order.shop_id)
    if( !key ) return order.payment_status
    let result
    try {
        result = await retrieveCheckout(key, order.paymongo_session_id)
    } catch (e) {
        console.error(`Payment check for order ${order.ID} failed:`, e.message)
        return order.payment_status
    }
    if( !result.paid ) return order.payment_status

    const updated = await query(
        `UPDATE orders SET payment_status = 'paid', paid_at = CURRENT_TIMESTAMP() WHERE ID = ? AND payment_status = 'pending'`,
        [order.ID]
    )
    if( updated && updated.affectedRows ) {
        lastChecked.delete(order.ID)
        const fresh = await loadOrder(order.ID)
        record(order.shop_id, null, 'order.paid', 'order', order.ID, `Order #${order.number} paid online (₱${fresh.total.toFixed(2)})`)
        newOrderToShop(order.shop_id, fresh)
        orderPlacedToCustomer(order.shop_id, fresh)
    }
    return 'paid'
}

/**
 * Cancels an order on behalf of the system (unpaid timeout, payment setup failure) and returns its stock.
 */
const systemCancel = async (order, reason, payment_status = 'failed') => {
    const changed = await withTransaction(async (q) => {
        const result = await q(
            `UPDATE orders SET status = 'cancelled', cancelled_by = 'system', cancel_reason = ?, payment_status = ?
             WHERE ID = ? AND status = 'pending' AND payment_status <> 'paid'`,
            [reason, payment_status, order.ID]
        )
        if( !result.affectedRows ) return false
        await returnReserved(q, order, null)
        return true
    })
    if( changed ) {
        const fresh = await loadOrder(order.ID)
        if( fresh ) statusToCustomer(order.shop_id, fresh)
    }
    return changed
}

/**
 * Online orders left unpaid for too long: confirm with PayMongo one last time, otherwise
 * expire the checkout and cancel the order so its stock is released.
 */
const sweepUnpaidOrders = async () => {
    const stale = await query(
        `SELECT ID FROM orders WHERE payment_method = 'online' AND payment_status = 'pending' AND status = 'pending'
         AND date_created < (CURRENT_TIMESTAMP() - INTERVAL ${UNPAID_TIMEOUT_MINUTES} MINUTE) LIMIT 50`
    ) || []
    for( const row of stale ) {
        const order = await loadOrder(row.ID)
        if( !order ) continue
        if( await checkPayment(order, { force: true }) === 'paid' ) continue
        const key = await anyShopKey(order.shop_id)
        if( key && order.paymongo_session_id && !await expireCheckout(key, order.paymongo_session_id) ) {
            // Expiry is refused when a payment is in progress or done; check again next sweep
            if( await checkPayment(order, { force: true }) === 'paid' ) continue
        }
        await systemCancel(order, 'Payment was not completed in time')
    }
}

module.exports = { shopKey, anyShopKey, checkPayment, systemCancel, sweepUnpaidOrders, loadOrder, UNPAID_TIMEOUT_MINUTES }
