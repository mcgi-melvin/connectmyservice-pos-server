const crypto = require("crypto")
const {query} = require("./db")
const {parseModifiers} = require("./modifiers")

const STATUSES = ['pending', 'confirmed', 'ready', 'completed', 'cancelled']

/** Allowed status moves for staff. Customers may only cancel while pending. */
const NEXT = {
    pending: ['confirmed', 'cancelled'],
    confirmed: ['ready', 'cancelled'],
    ready: ['completed', 'cancelled'],
    completed: [],
    cancelled: []
}

const money = (value) => Math.round(Number(value || 0) * 100) / 100

const ORDER_COLUMNS = `ID, number, token, status, fulfillment, scheduled_for, ready_at, payment_method, payment_status, payment_channel, payment_ref, payment_proof,
    paymongo_session_id, paymongo_checkout_url, paid_at, stock_reserved, customer_name, customer_phone, customer_email,
    address, landmark, delivery_zone, latitude, longitude, note,
    subtotal, delivery_fee, total, cancel_reason, cancelled_by, transaction_id, customer_id, date_created, date_updated`

const normalise = (order) => order && ({
    ...order,
    subtotal: money(order.subtotal),
    delivery_fee: money(order.delivery_fee),
    total: money(order.total),
    latitude: order.latitude === null || order.latitude === undefined ? null : Number(order.latitude),
    longitude: order.longitude === null || order.longitude === undefined ? null : Number(order.longitude),
})

const withItems = async (orders) => {
    if( !orders || !orders.length ) return []
    const ids = orders.map(o => o.ID)
    const items = await query(
        `SELECT order_id, product_id, product_name, unit_id, unit_name, units_per, price_type, modifiers, note, price, cost, quantity FROM order_items
         WHERE order_id IN (${ids.map(() => '?').join(',')})`,
        ids
    ) || []
    return orders.map(o => ({
        ...normalise(o),
        items: items.filter(i => i.order_id === o.ID).map(({order_id, ...i}) => ({
            ...i, unit_id: i.unit_id === null ? null : String(i.unit_id), price: money(i.price), cost: i.cost === null ? null : money(i.cost),
            quantity: Number(i.quantity), units_per: Number(i.units_per), modifiers: parseModifiers(i.modifiers), note: i.note || null
        }))
    }))
}

const newToken = () => crypto.randomBytes(20).toString('hex')

module.exports = { STATUSES, NEXT, money, ORDER_COLUMNS, normalise, withItems, newToken }
