/**
 * Public storefront: no login. Shops are addressed by slug and only appear when online ordering is on.
 * Customers track and cancel orders with the secret token returned when the order is placed.
 */
const {query, withRetry, withTransaction} = require("../core/db")
const {rateLimit} = require("../middleware/rateLimit")
const {money, ORDER_COLUMNS, withItems, newToken} = require("../core/orders")
const {takeStock, OutOfStockError} = require("../core/stock")
const {returnReserved} = require("../core/orderStock")
const {shopKey, checkPayment, systemCancel, anyShopKey} = require("../core/payments")
const {createCheckout, expireCheckout, PaymongoError} = require("../core/paymongo")
const {appUrl} = require("../core/mailer")
const {record} = require("../core/audit")
const {newOrderToShop, orderPlacedToCustomer, lowStockToShop} = require("../core/notifications")
const Product = require("../model/Product")
const {resolveLine, roundQty} = require("../core/units")
const {modifiersForShop, modifiersLabel, storeModifiers} = require("../core/modifiers")
const {effectivePlan} = require("../core/plans")
const {loadPayment, checkSubscriptionPayment} = require("../core/subscriptions")
const {parseHours, checkOrderTime} = require("../core/hours")
const {parseZones} = require("../core/shopOnline")
const {saveProof, removeProof} = require("../core/productImages")
const {publicQrCodes} = require("../core/qrCodes")
const {LOYALTY_COLUMNS, loyaltyFrom, upsertCustomer, phoneKey} = require("../core/customers")
const {customerFromRequest} = require("../core/customerAuth")

const MAX_LINES = 100
const MAX_QUANTITY = 999
const TEN_MINUTES = 10 * 60 * 1000

const PUBLIC_SHOP = `ID, name, slug, address, phone, messenger, viber, logo, accent, opening_hours, hours, prep_minutes, order_ahead, menu_grouped,
    online_enabled, pickup_enabled, delivery_enabled, delivery_fee, delivery_zones, min_order, hide_out_of_stock,
    payments_enabled, (paymongo_secret_enc IS NOT NULL) AS has_payment_key, qr_enabled, qr_codes, plan_code, plan_expires, status, ${LOYALTY_COLUMNS}`

/** How customers reach the shop, shown on the shop page and the order page */
const contacts = (shop) => ({ phone: shop.phone || null, messenger: shop.messenger || null, viber: shop.viber || null })



const publicShop = (shop) => ({
    name: shop.name,
    slug: shop.slug,
    address: shop.address,
    phone: shop.phone,
    ...contacts(shop),
    opening_hours: shop.opening_hours,
    hours: parseHours(shop.hours),
    prep_minutes: Number(shop.prep_minutes) || 0,
    order_ahead: !!Number(shop.order_ahead),
    // Products listed under category headings (the owner can switch to one list)
    menu_grouped: shop.menu_grouped === undefined ? true : !!Number(shop.menu_grouped),
    logo: shop.logo || null,
    accent: shop.accent || null,
    pickup_enabled: !!Number(shop.pickup_enabled),
    delivery_enabled: !!Number(shop.delivery_enabled),
    delivery_fee: money(shop.delivery_fee),
    delivery_zones: parseZones(shop.delivery_zones),
    min_order: money(shop.min_order),
    online_payment: !!Number(shop.payments_enabled) && !!Number(shop.has_payment_key) && !!shop.plan && shop.plan.online_payments,
    qr_codes: publicQrCodes(shop),
    // The stamp card, when the shop runs one (null otherwise)
    loyalty: (() => {
        const l = loyaltyFrom(shop, shop.plan)
        return l.active ? { stamps_needed: l.stamps_needed, stamp_min_spend: l.stamp_min_spend, stamp_reward: l.stamp_reward,
            birthday_reward: l.birthday_reward || null, welcome_reward: l.welcome_reward || null } : null
    })(),
})

const findShop = async (slug) => {
    if( typeof slug !== 'string' || slug.length > 60 ) return null
    const shop = (await query(`SELECT ${PUBLIC_SHOP} FROM shops WHERE slug = ? LIMIT 1`, [slug]) || [])[0]
    if( !shop || !Number(shop.online_enabled) || shop.status !== 'active' ) return null
    // A shop whose plan no longer includes online ordering is treated as closed online
    shop.plan = await effectivePlan(shop)
    return shop.plan.online_orders ? shop : null
}

/** The current link of the shop that used to be at this slug, or null (it was never a shop's old link) */
const movedSlug = async (slug) => {
    if( typeof slug !== 'string' || slug.length > 60 ) return null
    const row = (await query(
        `SELECT shops.slug FROM shop_slug_history INNER JOIN shops ON shops.ID = shop_slug_history.shop_id WHERE shop_slug_history.slug = ? LIMIT 1`,
        [slug]
    ) || [])[0]
    return row && row.slug !== slug ? row.slug : null
}

const text = (value, max) => {
    if( value === undefined || value === null ) return ''
    if( typeof value !== 'string' ) return null
    const v = value.trim().replace(/\s+/g, ' ')
    return v.length > max ? null : v
}

/** Customer-facing view of an order: never exposes internal IDs */
const publicOrder = (order, shop) => ({
    number: order.number,
    token: order.token,
    status: order.status,
    fulfillment: order.fulfillment,
    scheduled_for: order.scheduled_for,
    ready_at: order.ready_at,
    payment_method: order.payment_method,
    payment_status: order.payment_status,
    payment_channel: order.payment_channel,
    payment_ref: order.payment_ref,
    checkout_url: order.payment_status === 'pending' && order.status === 'pending' ? order.paymongo_checkout_url : null,
    customer_name: order.customer_name,
    customer_phone: order.customer_phone,
    address: order.address,
    landmark: order.landmark,
    delivery_zone: order.delivery_zone,
    note: order.note,
    subtotal: order.subtotal,
    delivery_fee: order.delivery_fee,
    total: order.total,
    cancel_reason: order.cancel_reason,
    cancelled_by: order.cancelled_by,
    date_created: order.date_created,
    date_updated: order.date_updated,
    // product_id and unit_id let the customer order the same again
    items: order.items.map(i => ({ product_id: i.product_id, unit_id: i.unit_id, product_name: i.product_name, unit_name: i.unit_name, price: i.price, quantity: i.quantity, modifiers: i.modifiers, note: i.note })),
    shop: shop && { name: shop.name, slug: shop.slug, address: shop.address, ...contacts(shop), qr_codes: publicQrCodes(shop) },
})

/** Internal: shop_id is kept on the loaded order for payment and stock helpers */
const loadOrderByToken = async (token) => {
    if( typeof token !== 'string' || !/^[a-f0-9]{40}$/.test(token) ) return null
    const order = (await query(`SELECT ${ORDER_COLUMNS}, shop_id FROM orders WHERE token = ? LIMIT 1`, [token]) || [])[0]
    if( !order ) return null
    const shop = (await query(`SELECT name, slug, phone, messenger, viber, address, qr_enabled, qr_codes FROM shops WHERE ID = ?`, [order.shop_id]) || [])[0]
    return { order: (await withItems([order]))[0], shop }
}

module.exports = [
    {
        method: "get",
        path: "/public/shops/:slug",
        callback: async (req, res) => {
            const shop = await findShop(req.params.slug)
            if( !shop ) {
                // An old link (shared post, printed QR poster): tell the page where the shop lives now
                const moved_to = await movedSlug(req.params.slug)
                return res.status(404).json({ message: "This shop isn't taking online orders", ...(moved_to && {moved_to}) })
            }
            res.json(publicShop(shop))
        }
    },
    {
        method: "get",
        path: "/public/shops/:slug/catalog",
        callback: async (req, res) => {
            const shop = await findShop(req.params.slug)
            if( !shop ) return res.status(404).json({ message: "This shop isn't taking online orders" })

            const hideOut = !!Number(shop.hide_out_of_stock)
            const modifiers = await modifiersForShop(shop.ID)
            const categoryRows = await query(`SELECT ID, name FROM product_categories WHERE shop_id = ? ORDER BY sort ASC, name ASC`, [shop.ID]) || []
            // The owner's order: categories first (uncategorised last), then each product's place in its category, then name
            const categoryRank = new Map(categoryRows.map((c, i) => [String(c.ID), i]))
            const rankOf = (p) => (p.category_id === null ? Infinity : categoryRank.get(String(p.category_id)) ?? Infinity)
            const products = (await new Product().getAll(shop.ID))
                .filter(p => p.units.length && !Number(p.online_hidden))
                .sort((a, b) => rankOf(a) - rankOf(b) || (Number(a.sort) || 0) - (Number(b.sort) || 0) || a.name.localeCompare(b.name))
                .map(p => {
                    const tracked = !!Number(p.track_stock)
                    const stock = Math.max(0, roundQty(p.stock))
                    return {
                        ID: p.ID,
                        name: p.name,
                        description: p.description || null,
                        calories: p.calories === null ? null : Number(p.calories),
                        image: p.image || null,
                        category_id: p.category_id,
                        base_unit: p.base_unit,
                        allow_decimal: !!Number(p.allow_decimal),
                        units: p.units.map(u => ({ ID: u.ID, name: u.name, units_per: u.units_per, price: u.price, is_default: u.is_default })),
                        modifier_groups: modifiers.get(p.ID) || [],
                        // null = not tracked (unlimited); otherwise base units available
                        stock: tracked ? stock : null,
                        low_stock: tracked && stock > 0 && stock <= Number(p.low_stock_threshold),
                        featured_rank: p.featured_rank === null || p.featured_rank === undefined ? null : Number(p.featured_rank),
                    }
                })
                .filter(p => !(hideOut && p.stock === 0))
            const usedCategories = new Set(products.map(p => String(p.category_id)))
            const categories = categoryRows.filter(c => usedCategories.has(String(c.ID)))
            // The owner's Featured row, in their order
            const featured = products.filter(p => p.featured_rank !== null).sort((a, b) => a.featured_rank - b.featured_rank).map(p => p.ID)
            products.forEach(p => delete p.featured_rank)

            // Popular: the shop's best sellers over the last 30 days, by the number of sales they were on
            const shown = new Set(products.map(p => p.ID))
            const popular = ((await query(
                `SELECT i.product_id, COUNT(DISTINCT i.transaction_id) AS sales
                 FROM transactions t INNER JOIN transaction_items i ON i.transaction_id = t.ID
                 WHERE t.shop_id = ? AND t.date_created >= NOW() - INTERVAL 30 DAY
                 GROUP BY i.product_id ORDER BY sales DESC LIMIT 12`,
                [shop.ID]
            )) || []).map(row => row.product_id).filter(id => shown.has(id)).slice(0, 8)

            res.json({ categories, products, popular, featured })
        }
    },
    {
        method: "post",
        path: "/public/shops/:slug/orders",
        callback: async (req, res) => {
            const shop = await findShop(req.params.slug)
            if( !shop ) return res.status(404).json({ message: "This shop isn't taking online orders" })

            const body = req.body || {}
            const fulfillment = body.fulfillment === 'delivery' ? 'delivery' : 'pickup'
            if( fulfillment === 'pickup' && !Number(shop.pickup_enabled) ) return res.status(400).json({ message: "This shop doesn't offer pickup" })
            if( fulfillment === 'delivery' && !Number(shop.delivery_enabled) ) return res.status(400).json({ message: "This shop doesn't offer delivery" })
            const payment_method = ['online', 'qr'].includes(body.payment_method) ? body.payment_method : 'cash'
            const paymentKey = payment_method === 'online' ? await shopKey(shop.ID) : null
            if( payment_method === 'online' && !paymentKey ) return res.status(400).json({ message: "This shop doesn't accept online payment right now. Please choose cash." })
            // QR payment: which of the shop's codes the customer paid with (the only one, when there's just one)
            const qrCodes = payment_method === 'qr' ? publicQrCodes(shop) : []
            if( payment_method === 'qr' && !qrCodes.length ) return res.status(400).json({ message: "This shop doesn't take QR payments right now. Please choose cash." })
            const qrCode = qrCodes.length === 1 ? qrCodes[0] : qrCodes.find(c => c.id === body.qr_code)
            if( payment_method === 'qr' && !qrCode ) return res.status(400).json({ message: "Choose which QR code you paid with" })

            const when = checkOrderTime(shop, body.scheduled_for)
            if( when.error ) return res.status(400).json({ message: when.error })

            const name = text(body.customer_name, 100), phone = text(body.customer_phone, 40)
            const email = text(body.customer_email, 100), address = text(body.address, 255), note = text(body.note, 500)
            if( !name ) return res.status(400).json({ message: "Your name is required" })
            if( !phone || !/^[0-9+()\-\s]{7,40}$/.test(phone) ) return res.status(400).json({ message: "Enter a valid phone number" })
            if( email === null || (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) ) return res.status(400).json({ message: "Enter a valid email or leave it blank" })
            if( address === null || note === null ) return res.status(400).json({ message: "Address or note is too long" })
            if( fulfillment === 'delivery' && !address ) return res.status(400).json({ message: "A delivery address is required" })
            const landmark = text(body.landmark, 255)
            if( landmark === null ) return res.status(400).json({ message: "Landmark is too long" })

            // Delivery areas: the fee comes from the area the customer picks
            const zones = parseZones(shop.delivery_zones)
            const zone = fulfillment === 'delivery' && zones.length ? zones.find(z => z.name === body.delivery_zone) : null
            if( fulfillment === 'delivery' && zones.length && !zone ) return res.status(400).json({ message: "Choose your delivery area" })

            // Optional map pin from the customer's phone
            let latitude = null, longitude = null
            if( fulfillment === 'delivery' && body.latitude !== undefined && body.latitude !== null && body.latitude !== '' ) {
                latitude = Number(body.latitude); longitude = Number(body.longitude)
                if( !Number.isFinite(latitude) || !Number.isFinite(longitude) || Math.abs(latitude) > 90 || Math.abs(longitude) > 180 )
                    return res.status(400).json({ message: "Your location couldn't be read. Remove it and type your address instead." })
                latitude = Math.round(latitude * 1e6) / 1e6; longitude = Math.round(longitude * 1e6) / 1e6
            }

            // QR payment: the reference number from the payment app, and/or a screenshot
            const payment_ref = payment_method === 'qr' ? text(body.payment_ref, 60) : ''
            if( payment_ref === null ) return res.status(400).json({ message: "The reference number is too long" })
            const proofData = payment_method === 'qr' && typeof body.payment_proof === 'string' && body.payment_proof ? body.payment_proof : null
            if( payment_method === 'qr' && !payment_ref && !proofData )
                return res.status(400).json({ message: "Enter the reference number from your payment receipt, or attach a screenshot" })

            let lines = body.items
            if( !Array.isArray(lines) || !lines.length || lines.length > MAX_LINES ) return res.status(400).json({ message: "Your cart is empty" })

            // Price every line from the database, never from the client
            const items = []
            // Register-only products can't be ordered online
            const hidden = new Set(((await query(`SELECT ID FROM products WHERE shop_id = ? AND online_hidden = 1`, [shop.ID])) || []).map(r => r.ID))
            for( const line of lines ) {
                if( line && hidden.has(line.product_id) ) return res.status(400).json({ message: "An item in your cart is no longer available" })
                const { item, error, product, message } = await resolveLine(shop.ID, line, MAX_QUANTITY)
                if( error === 'modifiers' ) return res.status(400).json({ message })
                if( error === 'product' || error === 'archived' ) return res.status(400).json({ message: "An item in your cart is no longer available" })
                if( error === 'unit' ) return res.status(400).json({ message: `${product.name} is no longer sold that way. Please add it to your cart again.` })
                if( error ) return res.status(400).json({ message: "Your cart has an invalid item" })

                // Same item with the same add-ons and note: one line
                const existing = items.find(i => i.product_id === item.product_id && i.unit_id === item.unit_id
                    && storeModifiers(i.modifiers) === storeModifiers(item.modifiers) && (i.note || '') === (item.note || ''))
                if( existing ) {
                    existing.quantity = roundQty(existing.quantity + item.quantity)
                    if( existing.quantity > MAX_QUANTITY ) return res.status(400).json({ message: "Your cart has an invalid item" })
                    continue
                }
                items.push(item)
            }

            const subtotal = money(items.reduce((sum, i) => sum + i.price * i.quantity, 0))
            if( subtotal < money(shop.min_order) )
                return res.status(400).json({ message: `The minimum order is ₱${money(shop.min_order).toFixed(2)}` })
            const delivery_fee = fulfillment === 'delivery' ? (zone ? zone.fee : money(shop.delivery_fee)) : 0
            const total = money(subtotal + delivery_fee)
            const token = newToken()
            // Signed in to their account at this shop: the order goes on it; otherwise matched by mobile number
            const account = await customerFromRequest(req, shop.ID)
            const optIn = body.marketing_opt_in === true

            let payment_proof = null
            if( proofData ) {
                const saved = await saveProof(proofData)
                if( saved.error ) return res.status(400).json({ message: `Payment screenshot: ${saved.error}` })
                payment_proof = saved.file
            }

            // Order, items and stock reservation are saved together. Retried if two orders race for the same number.
            let placed
            try {
                placed = await withRetry(async (q) => {
                    await q(
                        `INSERT INTO orders (shop_id, number, token, fulfillment, scheduled_for, payment_method, payment_status, payment_channel, payment_ref, payment_proof,
                            customer_name, customer_phone, customer_email, address, landmark, delivery_zone, latitude, longitude, note, subtotal, delivery_fee, total)
                         SELECT ?, COALESCE(MAX(number), 1000) + 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? FROM orders WHERE shop_id = ?`,
                        [shop.ID, token, fulfillment, when.scheduled, payment_method, payment_method === 'cash' ? 'unpaid' : 'pending', qrCode ? qrCode.provider : null, payment_ref || null, payment_proof,
                            name, phone, email || null, fulfillment === 'delivery' ? address : null, fulfillment === 'delivery' ? landmark || null : null,
                            zone ? zone.name : null, latitude, longitude, note || null, subtotal, delivery_fee, total, shop.ID]
                    )
                    const row = (await q(`SELECT ID, number FROM orders WHERE token = ?`, [token]))[0]
                    const details = { name, phone, email, opt_in: optIn,
                        ...(fulfillment === 'delivery' && { address, landmark, delivery_zone: zone ? zone.name : '' }) }
                    let customer_id = null
                    if( account ) {
                        customer_id = account.ID
                        // A new number that's already another customer's: keep the account's number
                        const keep = !phoneKey(phone) || !!(await q(`SELECT ID FROM customers WHERE shop_id = ? AND phone_key = ? AND ID <> ?`, [shop.ID, phoneKey(phone), account.ID]))[0] ? 1 : 0
                        await q(
                            `UPDATE customers SET name = ?, phone = IF(? , phone, ?), phone_key = IF(?, phone_key, ?),
                                address = COALESCE(?, address), landmark = COALESCE(?, landmark), delivery_zone = COALESCE(?, delivery_zone),
                                marketing_opt_in = GREATEST(marketing_opt_in, ?), last_seen = CURRENT_TIMESTAMP() WHERE ID = ?`,
                            [name, keep, phone, keep, phoneKey(phone), details.address || null, details.landmark || null, details.delivery_zone || null, optIn ? 1 : 0, account.ID]
                        )
                    } else customer_id = await upsertCustomer(q, shop.ID, details)
                    if( customer_id ) await q(`UPDATE orders SET customer_id = ? WHERE ID = ?`, [customer_id, row.ID])
                    for( const item of items ) {
                        await q(
                            `INSERT INTO order_items (order_id, product_id, product_name, unit_id, unit_name, units_per, modifiers, note, price, cost, quantity) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                            [row.ID, item.product_id, item.product_name, item.unit_id, item.unit_name, item.units_per, storeModifiers(item.modifiers), item.note || null, item.price, item.cost, item.quantity]
                        )
                    }
                    const lowStock = await takeStock(q, shop.ID, items, { reason: 'online_order', reference: row.ID, requireAvailable: true })
                    await q(`UPDATE orders SET stock_reserved = 1 WHERE ID = ?`, [row.ID])
                    return { ...row, lowStock }
                })
            } catch (e) {
                await removeProof(payment_proof)
                if( e instanceof OutOfStockError ) return res.status(409).json({ message: e.userMessage, code: 'out_of_stock' })
                console.error(e)
                return res.status(500).json({ message: "Your order could not be placed. Please try again." })
            }
            lowStockToShop(shop.ID, placed.lowStock)

            let loaded = await loadOrderByToken(token)
            if( payment_method !== 'online' ) {
                newOrderToShop(shop.ID, loaded.order)
                orderPlacedToCustomer(shop.ID, loaded.order)
                return res.status(201).json({ message: "Order placed", order: publicOrder(loaded.order, loaded.shop) })
            }

            // Online payment: send the customer to PayMongo's hosted checkout
            const orderPage = appUrl(`/s/${shop.slug}/order/${token}`)
            try {
                // PayMongo needs whole quantities: a line sold by weight is sent as one line with its total
                const lines = items.map(i => {
                    const label = modifiersLabel(i.modifiers)
                    const name = label ? `${i.product_name} (${label})` : i.product_name
                    return Number.isInteger(i.quantity)
                        ? { name, amount: i.price, quantity: i.quantity }
                        : { name: `${name} × ${i.quantity} ${i.unit_name}`, amount: money(i.price * i.quantity), quantity: 1 }
                })
                if( delivery_fee > 0 ) lines.push({ name: 'Delivery fee', amount: delivery_fee, quantity: 1 })
                const session = await createCheckout(paymentKey, {
                    lines,
                    description: `${shop.name} order #${placed.number}`,
                    reference: `${shop.slug}-${placed.number}`,
                    successUrl: `${orderPage}?paid=1`,
                    cancelUrl: orderPage,
                    customer: { name, email, phone },
                })
                await query(`UPDATE orders SET paymongo_session_id = ?, paymongo_checkout_url = ? WHERE ID = ?`, [session.id, session.checkout_url, placed.ID])
                loaded = await loadOrderByToken(token)
                record(shop.ID, null, 'order.placed', 'order', placed.ID, `Order #${placed.number} placed, waiting for online payment`)
                res.status(201).json({ message: "Order placed. Continue to payment.", order: publicOrder(loaded.order, loaded.shop), checkout_url: session.checkout_url })
            } catch (e) {
                console.error(`Checkout for order ${placed.ID} failed:`, e.message)
                await systemCancel({ ...loaded.order, shop_id: shop.ID }, 'Online payment could not be started')
                const message = e instanceof PaymongoError
                    ? "Online payment isn't available right now. Please try again or choose cash."
                    : "Your order could not be placed. Please try again."
                res.status(502).json({ message })
            }
        },
        middlewares: [rateLimit({ windowMs: TEN_MINUTES, max: 10, message: "Too many orders from this device. Please wait a few minutes." })]
    },
    {
        method: "get",
        path: "/public/orders/:token",
        callback: async (req, res) => {
            let loaded = await loadOrderByToken(req.params.token)
            if( !loaded ) return res.status(404).json({ message: "Order not found" })
            if( loaded.order.payment_status === 'pending' ) {
                const before = loaded.order.payment_status
                if( await checkPayment(loaded.order) !== before ) loaded = await loadOrderByToken(req.params.token)
            }
            res.json(publicOrder(loaded.order, loaded.shop))
        },
        middlewares: [rateLimit({ windowMs: 60 * 1000, max: 60 })]
    },
    {
        method: "post",
        path: "/public/orders/:token/cancel",
        callback: async (req, res) => {
            const loaded = await loadOrderByToken(req.params.token)
            if( !loaded ) return res.status(404).json({ message: "Order not found" })
            const order = loaded.order
            if( order.status !== 'pending' )
                return res.status(400).json({ message: "The shop has already accepted this order. Please contact them to cancel." })
            const paidMessage = "This order is already paid. Please contact the shop to cancel and get a refund."
            if( order.payment_status === 'paid' ) return res.status(400).json({ message: paidMessage })
            if( order.payment_status === 'pending' && order.paymongo_session_id ) {
                // Close the checkout first so a payment can't land on a cancelled order
                const key = await anyShopKey(order.shop_id)
                if( key && !await expireCheckout(key, order.paymongo_session_id) && await checkPayment(order, { force: true }) === 'paid' )
                    return res.status(400).json({ message: paidMessage })
            }

            await withTransaction(async (q) => {
                const result = await q(
                    `UPDATE orders SET status = 'cancelled', cancelled_by = 'customer', cancel_reason = ?,
                        payment_status = IF(payment_status = 'pending', 'failed', payment_status)
                     WHERE ID = ? AND status = 'pending' AND payment_status <> 'paid'`,
                    [text(req.body && req.body.reason, 255) || null, order.ID]
                )
                if( result.affectedRows ) await returnReserved(q, order, null)
            })
            record(order.shop_id, null, 'order.cancelled', 'order', order.ID, `Order #${order.number} cancelled by the customer`)
            const updated = await loadOrderByToken(req.params.token)
            res.json({ message: "Order cancelled", order: publicOrder(updated.order, updated.shop) })
        },
        middlewares: [rateLimit({ windowMs: TEN_MINUTES, max: 20 })]
    },
    {
        /**
         * PayMongo webhook (event: checkout_session.payment.paid). The body is only a hint:
         * the payment is always confirmed by asking PayMongo with the shop's own key.
         */
        method: "post",
        path: "/webhooks/paymongo",
        callback: async (req, res) => {
            const event = req.body && req.body.data && req.body.data.attributes
            const sessionId = event && event.data && event.data.id
            if( event && event.type === 'checkout_session.payment.paid' && typeof sessionId === 'string' && /^cs_[A-Za-z0-9]+$/.test(sessionId) ) {
                const row = (await query(`SELECT token FROM orders WHERE paymongo_session_id = ? LIMIT 1`, [sessionId]) || [])[0]
                const loaded = row && await loadOrderByToken(row.token)
                if( loaded ) await checkPayment(loaded.order, { force: true })
                else {
                    // Not a customer order: maybe a shop paying for its plan (checked with the platform's key)
                    const payment = await loadPayment(`paymongo_session_id = ?`, [sessionId])
                    if( payment ) await checkSubscriptionPayment(payment, { force: true })
                }
            }
            res.json({ received: true })
        },
        middlewares: [rateLimit({ windowMs: 60 * 1000, max: 120 })]
    }
]
