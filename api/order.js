/**
 * Online orders, staff side. Every shop member (including cashiers) can work the order queue.
 */
const {verifyAuth} = require("../middleware/user")
const {resolveShop} = require("../middleware/shop")
const {query, withRetry} = require("../core/db")
const {STATUSES, NEXT, ORDER_COLUMNS, withItems} = require("../core/orders")
const {createSale} = require("../core/sales")
const {returnReserved} = require("../core/orderStock")
const {checkPayment} = require("../core/payments")
const {audit} = require("../core/audit")
const {statusToCustomer, lowStockToShop} = require("../core/notifications")
const {proofPath} = require("../core/productImages")
const {formatWhen} = require("../core/hours")
const {loyaltyForShop, earnStamp, touch} = require("../core/customers")

const MEMBER = [verifyAuth, resolveShop]

/** Online orders still waiting for payment are not actionable yet */
const AWAITING_PAYMENT = `(payment_method = 'online' AND payment_status <> 'paid')`

const loadOrder = async (shop_id, id) => {
    const order = (await query(`SELECT ${ORDER_COLUMNS}, shop_id FROM orders WHERE ID = ? AND shop_id = ? LIMIT 1`, [id, shop_id]) || [])[0]
    return order ? (await withItems([order]))[0] : null
}

/** Minutes until an order is ready, from the shop's "ready in …" choice: a whole number from 5 to 240, or null */
const readyMinutes = (raw) => {
    if( raw === undefined || raw === null || raw === '' ) return null
    const value = Number(raw)
    return Number.isInteger(value) && value >= 5 && value <= 240 ? value : undefined
}

const STATUS_VERB = { confirmed: 'accepted', ready: 'marked ready', completed: 'completed', cancelled: 'cancelled' }

module.exports = [
    {
        method: "get",
        path: "/orders",
        callback: async (req, res) => {
            const status = req.query.status
            const filter = status === 'active'
                ? `AND status IN ('pending', 'confirmed', 'ready')`
                : STATUSES.includes(status) ? 'AND status = ?' : ''
            const params = [req.shop.ID]
            if( STATUSES.includes(status) ) params.push(status)
            const orders = await query(
                `SELECT ${ORDER_COLUMNS}, shop_id FROM orders WHERE shop_id = ? ${filter} ORDER BY date_created DESC LIMIT 200`,
                params
            )
            if( !orders ) return res.status(500).json({ message: "Could not load orders" })
            res.json(await withItems(orders))
        },
        middlewares: MEMBER
    },
    {
        method: "get",
        path: "/orders/counts",
        callback: async (req, res) => {
            const rows = await query(
                `SELECT status, COUNT(*) AS n FROM orders
                 WHERE shop_id = ? AND status IN ('pending', 'confirmed', 'ready') AND NOT ${AWAITING_PAYMENT}
                 GROUP BY status`,
                [req.shop.ID]
            ) || []
            const counts = { pending: 0, confirmed: 0, ready: 0 }
            for( const row of rows ) counts[row.status] = Number(row.n)
            res.json(counts)
        },
        middlewares: MEMBER
    },
    {
        method: "get",
        path: "/orders/:id",
        callback: async (req, res) => {
            const order = await loadOrder(req.shop.ID, req.params.id)
            if( !order ) return res.status(404).json({ message: "Order not found" })
            res.json(order)
        },
        middlewares: MEMBER
    },
    {
        /** Ask PayMongo now whether an online order has been paid */
        method: "post",
        path: "/orders/:id/check-payment",
        callback: async (req, res) => {
            const order = await loadOrder(req.shop.ID, req.params.id)
            if( !order ) return res.status(404).json({ message: "Order not found" })
            const status = await checkPayment(order, { force: true })
            res.json({
                message: status === 'paid' ? `Order #${order.number} is paid` : `No payment yet for order #${order.number}`,
                order: await loadOrder(req.shop.ID, order.ID)
            })
        },
        middlewares: MEMBER
    },
    {
        /** The customer's QR payment screenshot (staff only; these files are never public) */
        method: "get",
        path: "/orders/:id/payment-proof",
        callback: async (req, res) => {
            const order = await loadOrder(req.shop.ID, req.params.id)
            const file = order && proofPath(order.payment_proof)
            if( !file ) return res.status(404).json({ message: "No payment screenshot for this order" })
            res.set('Cache-Control', 'private, max-age=3600')
            res.sendFile(file, (e) => e && !res.headersSent && res.status(404).json({ message: "The screenshot file is missing" }))
        },
        middlewares: MEMBER
    },
    {
        /** QR payment checked in the shop's bank or e-wallet app: mark it received */
        method: "post",
        path: "/orders/:id/mark-paid",
        callback: async (req, res) => {
            const order = await loadOrder(req.shop.ID, req.params.id)
            if( !order ) return res.status(404).json({ message: "Order not found" })
            if( order.payment_method !== 'qr' ) return res.status(400).json({ message: "Only QR payments are marked by hand" })
            if( order.payment_status === 'paid' ) return res.json({ message: `Order #${order.number} is already paid`, order })
            if( order.status === 'cancelled' ) return res.status(400).json({ message: "This order was cancelled" })
            await query(`UPDATE orders SET payment_status = 'paid', paid_at = CURRENT_TIMESTAMP() WHERE ID = ? AND shop_id = ? AND payment_status <> 'paid'`, [order.ID, req.shop.ID])
            audit(req, 'order.paid', 'order', order.ID, `Order #${order.number}: ${order.payment_channel || 'QR'} payment received (₱${order.total.toFixed(2)}${order.payment_ref ? `, ref ${order.payment_ref}` : ''})`)
            res.json({ message: `Order #${order.number} marked paid`, order: await loadOrder(req.shop.ID, order.ID) })
        },
        middlewares: MEMBER
    },
    {
        /** Change when an accepted order should be ready: { minutes } from now */
        method: "post",
        path: "/orders/:id/ready-time",
        callback: async (req, res) => {
            const minutes = readyMinutes(req.body && req.body.minutes)
            if( !minutes ) return res.status(400).json({ message: "Choose 5 to 240 minutes" })
            const order = await loadOrder(req.shop.ID, req.params.id)
            if( !order ) return res.status(404).json({ message: "Order not found" })
            if( order.status !== 'confirmed' ) return res.status(400).json({ message: "Only orders being prepared can get a new time" })
            await query(`UPDATE orders SET ready_at = CURRENT_TIMESTAMP() + INTERVAL ? MINUTE WHERE ID = ? AND shop_id = ?`, [minutes, order.ID, req.shop.ID])
            const updated = await loadOrder(req.shop.ID, order.ID)
            audit(req, 'order.ready_time', 'order', order.ID, `Order #${order.number} now ready ${formatWhen(updated.ready_at)}`)
            statusToCustomer(req.shop.ID, updated)
            res.json({ message: `Order #${order.number} will be ready ${formatWhen(updated.ready_at)}`, order: updated })
        },
        middlewares: MEMBER
    },
    {
        method: "post",
        path: "/orders/:id/status",
        callback: async (req, res) => {
            const { status } = req.body || {}
            const order = await loadOrder(req.shop.ID, req.params.id)
            if( !order ) return res.status(404).json({ message: "Order not found" })
            if( !NEXT[order.status].includes(status) )
                return res.status(400).json({ message: `A ${order.status} order can't be moved to ${status || 'that status'}` })
            if( status !== 'cancelled' && order.payment_method === 'online' && order.payment_status !== 'paid' )
                return res.status(400).json({ message: "This order hasn't been paid yet. Wait for the payment or cancel it." })
            if( status !== 'cancelled' && order.payment_method === 'qr' && order.payment_status !== 'paid' )
                return res.status(400).json({ message: `Check the ${order.payment_channel || 'QR'} payment in your app and mark it received first.` })
            // Accepting: when it should be ready. Orders for later default to their chosen time.
            const minutes = status === 'confirmed' ? readyMinutes(req.body.ready_minutes) : null
            if( minutes === undefined ) return res.status(400).json({ message: "Choose 5 to 240 minutes" })

            const reason = typeof req.body.reason === 'string' ? req.body.reason.trim().slice(0, 255) : ''
            const loyalty = status === 'completed' && order.customer_id ? await loyaltyForShop(req.shop.ID) : null
            let lowStock = []
            const ok = await withRetry(async (q) => {
                // The status guard in WHERE stops two staff members from moving the same order twice
                const result = await q(
                    `UPDATE orders SET status = ?,
                        cancel_reason = IF(? = 'cancelled', ?, cancel_reason), cancelled_by = IF(? = 'cancelled', 'shop', cancelled_by)
                     WHERE ID = ? AND shop_id = ? AND status = ?`,
                    [status, status, reason || null, status, order.ID, req.shop.ID, order.status]
                )
                if( !result.affectedRows ) return false
                if( minutes ) await q(`UPDATE orders SET ready_at = CURRENT_TIMESTAMP() + INTERVAL ? MINUTE WHERE ID = ?`, [minutes, order.ID])
                else if( status === 'confirmed' && order.scheduled_for ) await q(`UPDATE orders SET ready_at = scheduled_for WHERE ID = ?`, [order.ID])

                if( status === 'cancelled' ) await returnReserved(q, order, req.user.ID)
                if( status === 'completed' ) {
                    // Record the sale. Stock was reserved at checkout; older orders without a reservation take it now.
                    const sale = await createSale(q, {
                        shop_id: req.shop.ID, user_id: req.user.ID, amount_paid: order.subtotal, source: 'online',
                        items: order.items, takeStockFor: Number(order.stock_reserved) ? null : 'online_order', customer_id: order.customer_id || null
                    })
                    if( order.customer_id ) {
                        await touch(q, order.customer_id)
                        await earnStamp(q, loyalty, { shop_id: req.shop.ID, customer_id: order.customer_id, amount: order.subtotal, transaction_id: sale.ID, user_id: req.user.ID })
                    }
                    lowStock = sale.lowStock
                    await q(`UPDATE orders SET transaction_id = ? WHERE ID = ?`, [sale.ID, order.ID])
                }
                return true
            })
            if( !ok ) return res.status(409).json({ message: "This order was just updated by someone else. Refresh and try again." })

            const updated = await loadOrder(req.shop.ID, order.ID)
            audit(req, `order.${status}`, 'order', order.ID, `Order #${order.number} ${STATUS_VERB[status]}${status === 'cancelled' && reason ? `: ${reason}` : ''}`)
            statusToCustomer(req.shop.ID, updated)
            lowStockToShop(req.shop.ID, lowStock)

            const refundNote = status === 'cancelled' && order.payment_status === 'paid'
                ? (order.payment_method === 'qr' ? ` Send the customer their money back through ${order.payment_channel || 'the same app'}.` : ' Refund the customer from your PayMongo dashboard.') : ''
            res.json({ message: `Order #${order.number} ${status}.${refundNote}`, order: updated })
        },
        middlewares: MEMBER
    }
]
