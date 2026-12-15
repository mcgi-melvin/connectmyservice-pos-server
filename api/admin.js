/**
 * Platform admin (users.role = 'admin', granted with install/make-admin.js).
 * Sees every shop and account, suspends them, edits plans and records plan payments.
 * Never sees passwords or shops' payment keys.
 */
const {verifyAuth, requireRole} = require("../middleware/user")
const {query, withTransaction} = require("../core/db")
const {getPlans, getPlan, clearPlanCache, effectivePlan} = require("../core/plans")
const {grantPlan, PAYMENT_COLUMNS, toPayment, formatDate, platformKey} = require("../core/subscriptions")
const {record} = require("../core/audit")

const ADMIN = [verifyAuth, requireRole('admin')]
const DAY_MS = 24 * 60 * 60 * 1000

const adminLog = (req, action, entity, entity_id, summary) => {
    query(`INSERT INTO admin_log (admin_id, action, entity, entity_id, summary) VALUES (?, ?, ?, ?, ?)`,
        [req.user.ID, action, entity, entity_id ? String(entity_id) : null, String(summary).slice(0, 255)]).catch(() => {})
}

// limit/offset are validated integers, inlined because prepared statements reject them as placeholders
const page = (req, max = 100) => {
    const limit = Math.min(max, Math.max(1, parseInt(req.query.limit, 10) || 25))
    const offset = Math.max(0, parseInt(req.query.offset, 10) || 0)
    return { limit, offset }
}

const searchTerm = (value) => typeof value === 'string' && value.trim() ? `%${value.trim().slice(0, 100).replace(/[\\%_]/g, '\\$&')}%` : null

const reason = (value) => typeof value === 'string' ? value.trim().replace(/\s+/g, ' ').slice(0, 255) : ''

const SHOP_COLUMNS = `s.ID, s.name, s.slug, s.owner_id, s.plan_code, s.plan_expires, s.status, s.suspended_reason, s.suspended_at,
    s.online_enabled, s.payments_enabled, s.date_created,
    u.username AS owner_username, u.email AS owner_email, u.first_name AS owner_first_name, u.last_name AS owner_last_name,
    (SELECT COUNT(*) FROM products p WHERE p.shop_id = s.ID AND p.archived = 0) AS products,
    (SELECT COUNT(*) FROM shop_members m WHERE m.shop_id = s.ID AND m.role <> 'owner') AS staff,
    (SELECT COUNT(*) FROM transactions t WHERE t.shop_id = s.ID AND t.date_created >= (CURRENT_TIMESTAMP() - INTERVAL 30 DAY)) AS sales_30d,
    (SELECT COALESCE(SUM(i.price * i.quantity), 0) FROM transactions t INNER JOIN transaction_items i ON i.transaction_id = t.ID
        WHERE t.shop_id = s.ID AND t.date_created >= (CURRENT_TIMESTAMP() - INTERVAL 30 DAY)) AS revenue_30d,
    (SELECT MAX(t.date_created) FROM transactions t WHERE t.shop_id = s.ID) AS last_sale`

const toShop = async (row) => {
    const plan = await effectivePlan(row)
    return {
        ...row,
        online_enabled: !!Number(row.online_enabled),
        payments_enabled: !!Number(row.payments_enabled),
        products: Number(row.products), staff: Number(row.staff),
        sales_30d: Number(row.sales_30d), revenue_30d: Math.round(Number(row.revenue_30d) * 100) / 100,
        plan: { code: plan.code, name: plan.name },
        plan_expired: row.plan_code !== plan.code,
    }
}

const loadShop = async (id) => {
    const row = (await query(`SELECT ${SHOP_COLUMNS} FROM shops s INNER JOIN users u ON u.ID = s.owner_id WHERE s.ID = ? LIMIT 1`, [id]) || [])[0]
    return row ? toShop(row) : null
}

const USER_COLUMNS = `u.ID, u.username, u.email, u.first_name, u.last_name, u.role, u.suspended_at, u.suspended_reason, u.last_login, u.date_created,
    (SELECT COUNT(*) FROM shops s WHERE s.owner_id = u.ID) AS shops_owned,
    (SELECT COUNT(*) FROM shop_members m WHERE m.user_id = u.ID AND m.role <> 'owner') AS staff_of`

const toUser = (row) => ({ ...row, shops_owned: Number(row.shops_owned), staff_of: Number(row.staff_of), is_admin: row.role === 'admin' })

const parseExpiry = (value) => {
    if( value === null || value === '' || value === undefined ) return { value: null }
    if( typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) ) return { error: "End date must be YYYY-MM-DD" }
    const date = new Date(`${value}T23:59:59`)
    if( isNaN(date) ) return { error: "Invalid end date" }
    if( date.getTime() < Date.now() ) return { error: "End date can't be in the past" }
    if( date.getTime() > Date.now() + 5 * 366 * DAY_MS ) return { error: "End date is too far ahead (max 5 years)" }
    return { value: date }
}

const limitValue = (value, label) => {
    if( value === null || value === '' ) return { value: null }
    const n = Number(value)
    if( !Number.isInteger(n) || n < 0 || n > 1000000 ) return { error: `${label} must be a whole number, or empty for unlimited` }
    return { value: n }
}

module.exports = [
    {
        method: "get",
        path: "/admin/overview",
        callback: async (req, res) => {
            const [shops, users, sales, orders, revenue, expiring, recent] = await Promise.all([
                query(`SELECT plan_code, plan_expires, status, date_created FROM shops`),
                query(`SELECT COUNT(*) AS total, SUM(suspended_at IS NOT NULL) AS suspended,
                              SUM(date_created >= (CURRENT_TIMESTAMP() - INTERVAL 30 DAY)) AS new_30d FROM users`),
                query(`SELECT COUNT(DISTINCT t.ID) AS count, COALESCE(SUM(i.price * i.quantity), 0) AS total
                       FROM transactions t LEFT JOIN transaction_items i ON i.transaction_id = t.ID
                       WHERE t.date_created >= (CURRENT_TIMESTAMP() - INTERVAL 30 DAY)`),
                query(`SELECT COUNT(*) AS count FROM orders WHERE date_created >= (CURRENT_TIMESTAMP() - INTERVAL 30 DAY)`),
                query(`SELECT COALESCE(SUM(CASE WHEN paid_at >= (CURRENT_TIMESTAMP() - INTERVAL 30 DAY) THEN amount END), 0) AS last_30d,
                              COALESCE(SUM(amount), 0) AS all_time FROM subscription_payments WHERE status = 'paid'`),
                query(`SELECT s.ID, s.name, s.plan_code, s.plan_expires FROM shops s
                       WHERE s.plan_expires IS NOT NULL AND s.plan_expires > CURRENT_TIMESTAMP() AND s.plan_expires < (CURRENT_TIMESTAMP() + INTERVAL 7 DAY)
                       ORDER BY s.plan_expires ASC LIMIT 20`),
                query(`SELECT s.ID, s.name, s.date_created, u.username AS owner_username FROM shops s INNER JOIN users u ON u.ID = s.owner_id
                       ORDER BY s.date_created DESC LIMIT 5`),
            ])
            const byPlan = {}
            const monthAgo = Date.now() - 30 * DAY_MS
            let suspended = 0, new30 = 0
            for( const shop of shops || [] ) {
                const plan = await effectivePlan(shop)
                byPlan[plan.code] = (byPlan[plan.code] || 0) + 1
                if( shop.status === 'suspended' ) suspended++
                if( new Date(shop.date_created).getTime() >= monthAgo ) new30++
            }
            const plans = await getPlans()
            const u = (users || [])[0] || {}, s = (sales || [])[0] || {}, r = (revenue || [])[0] || {}
            res.json({
                shops: { total: (shops || []).length, suspended, new_30d: new30, by_plan: plans.map(p => ({ code: p.code, name: p.name, count: byPlan[p.code] || 0 })) },
                users: { total: Number(u.total) || 0, suspended: Number(u.suspended) || 0, new_30d: Number(u.new_30d) || 0 },
                sales_30d: { count: Number(s.count) || 0, total: Math.round(Number(s.total) * 100) / 100 },
                orders_30d: Number(((orders || [])[0] || {}).count) || 0,
                plan_revenue: { last_30d: Number(r.last_30d) || 0, all_time: Number(r.all_time) || 0 },
                expiring: expiring || [],
                recent_shops: recent || [],
                online_plan_payments: !!platformKey(),
            })
        },
        middlewares: ADMIN
    },
    {
        /** Query: q (name, slug, owner), status (active|suspended), plan (code), limit, offset */
        method: "get",
        path: "/admin/shops",
        callback: async (req, res) => {
            const { limit, offset } = page(req)
            const where = [], params = []
            const term = searchTerm(req.query.q)
            if( term ) { where.push(`(s.name LIKE ? OR s.slug LIKE ? OR u.username LIKE ? OR u.email LIKE ?)`); params.push(term, term, term, term) }
            if( req.query.status === 'active' || req.query.status === 'suspended' ) { where.push(`s.status = ?`); params.push(req.query.status) }
            if( typeof req.query.plan === 'string' && req.query.plan ) {
                // Effective plan: an expired paid plan counts as free
                if( req.query.plan === 'free' ) where.push(`(s.plan_code = 'free' OR (s.plan_expires IS NOT NULL AND s.plan_expires <= CURRENT_TIMESTAMP()))`)
                else { where.push(`s.plan_code = ? AND (s.plan_expires IS NULL OR s.plan_expires > CURRENT_TIMESTAMP())`); params.push(req.query.plan) }
            }
            const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : ''
            const rows = await query(`SELECT ${SHOP_COLUMNS} FROM shops s INNER JOIN users u ON u.ID = s.owner_id ${whereSql}
                                      ORDER BY s.date_created DESC LIMIT ${limit + 1} OFFSET ${offset}`, params)
            if( !rows ) return res.status(500).json({message: "Could not load shops"})
            const total = (await query(`SELECT COUNT(*) AS n FROM shops s INNER JOIN users u ON u.ID = s.owner_id ${whereSql}`, params) || [])[0]
            res.json({ items: await Promise.all(rows.slice(0, limit).map(toShop)), has_more: rows.length > limit, total: Number((total || {}).n) || 0 })
        },
        middlewares: ADMIN
    },
    {
        method: "get",
        path: "/admin/shops/:id",
        callback: async (req, res) => {
            const shop = await loadShop(req.params.id)
            if( !shop ) return res.status(404).json({message: "Shop not found"})
            const [members, payments, log] = await Promise.all([
                query(`SELECT u.ID AS user_id, u.username, u.email, u.first_name, u.last_name, u.suspended_at, m.role
                       FROM shop_members m INNER JOIN users u ON u.ID = m.user_id WHERE m.shop_id = ?
                       ORDER BY FIELD(m.role, 'owner', 'manager', 'cashier'), u.username`, [shop.ID]),
                query(`SELECT ${PAYMENT_COLUMNS} FROM subscription_payments WHERE shop_id = ? ORDER BY date_created DESC LIMIT 20`, [shop.ID]),
                query(`SELECT a.ID, a.action, a.summary, a.date_created, u.username AS admin_username FROM admin_log a
                       LEFT JOIN users u ON u.ID = a.admin_id WHERE a.entity = 'shop' AND a.entity_id = ? ORDER BY a.date_created DESC LIMIT 20`, [shop.ID]),
            ])
            res.json({
                shop,
                members: members || [],
                payments: (payments || []).map(toPayment).map(({ paymongo_session_id, checkout_url, ...p }) => p),
                log: (log || []).map(l => ({ ...l, ID: String(l.ID) })),
            })
        },
        middlewares: ADMIN
    },
    {
        /** { status: 'active' | 'suspended', reason } */
        method: "put",
        path: "/admin/shops/:id/status",
        callback: async (req, res) => {
            const status = req.body.status
            if( status !== 'active' && status !== 'suspended' ) return res.status(400).json({message: "Status must be active or suspended"})
            const why = reason(req.body.reason)
            if( status === 'suspended' && why.length < 3 ) return res.status(400).json({message: "Give a reason (the shop's staff will see it)"})
            const shop = await loadShop(req.params.id)
            if( !shop ) return res.status(404).json({message: "Shop not found"})
            const result = status === 'suspended'
                ? await query(`UPDATE shops SET status = 'suspended', suspended_reason = ?, suspended_at = CURRENT_TIMESTAMP() WHERE ID = ?`, [why, shop.ID])
                : await query(`UPDATE shops SET status = 'active', suspended_reason = NULL, suspended_at = NULL WHERE ID = ?`, [shop.ID])
            if( !result ) return res.status(500).json({message: "Could not update the shop"})
            const summary = status === 'suspended' ? `Suspended ${shop.name}: ${why}` : `Restored ${shop.name}`
            adminLog(req, status === 'suspended' ? 'shop.suspended' : 'shop.restored', 'shop', shop.ID, summary)
            record(shop.ID, null, status === 'suspended' ? 'shop.suspended' : 'shop.restored', 'shop', shop.ID, status === 'suspended' ? `Shop suspended by the platform: ${why}` : 'Shop restored by the platform')
            res.json({ message: status === 'suspended' ? "Shop suspended" : "Shop restored", shop: await loadShop(shop.ID) })
        },
        middlewares: ADMIN
    },
    {
        /**
         * Put a shop on a plan: { plan_code, plan_expires: 'YYYY-MM-DD' | null, amount?, note? }.
         * amount records a payment received outside PayMongo (cash, bank transfer).
         */
        method: "put",
        path: "/admin/shops/:id/plan",
        callback: async (req, res) => {
            const plan = await getPlan(typeof req.body.plan_code === 'string' ? req.body.plan_code : '')
            if( !plan ) return res.status(400).json({message: "Choose a plan"})
            const expiry = parseExpiry(req.body.plan_expires)
            if( expiry.error ) return res.status(400).json({message: expiry.error})
            let amount = null
            if( req.body.amount !== undefined && req.body.amount !== null && req.body.amount !== '' ) {
                amount = Number(req.body.amount)
                if( !Number.isFinite(amount) || amount <= 0 || amount > 1000000 ) return res.status(400).json({message: "Amount must be more than 0"})
                amount = Math.round(amount * 100) / 100
            }
            const note = reason(req.body.note) || null
            const shop = await loadShop(req.params.id)
            if( !shop ) return res.status(404).json({message: "Shop not found"})

            await grantPlan({ shop_id: shop.ID, plan_code: plan.code, plan_expires: plan.code === 'free' ? null : expiry.value, admin_id: req.user.ID, amount, note })
            const until = plan.code === 'free' || !expiry.value ? 'with no end date' : `until ${formatDate(expiry.value)}`
            const summary = `Set ${shop.name} to ${plan.name} ${until}${amount !== null ? ` (recorded ₱${amount.toFixed(2)} payment)` : ''}`
            adminLog(req, 'shop.plan', 'shop', shop.ID, summary)
            record(shop.ID, null, 'plan.changed', 'shop', shop.ID, `Plan changed to ${plan.name} ${until}`)
            res.json({ message: "Plan updated", shop: await loadShop(shop.ID) })
        },
        middlewares: ADMIN
    },
    {
        /** Query: q (username, email, name), status (active|suspended), limit, offset */
        method: "get",
        path: "/admin/users",
        callback: async (req, res) => {
            const { limit, offset } = page(req)
            const where = [], params = []
            const term = searchTerm(req.query.q)
            if( term ) { where.push(`(u.username LIKE ? OR u.email LIKE ? OR CONCAT(u.first_name, ' ', u.last_name) LIKE ?)`); params.push(term, term, term) }
            if( req.query.status === 'suspended' ) where.push(`u.suspended_at IS NOT NULL`)
            if( req.query.status === 'active' ) where.push(`u.suspended_at IS NULL`)
            const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : ''
            const rows = await query(`SELECT ${USER_COLUMNS} FROM users u ${whereSql} ORDER BY u.date_created DESC LIMIT ${limit + 1} OFFSET ${offset}`, params)
            if( !rows ) return res.status(500).json({message: "Could not load accounts"})
            const total = (await query(`SELECT COUNT(*) AS n FROM users u ${whereSql}`, params) || [])[0]
            res.json({ items: rows.slice(0, limit).map(toUser), has_more: rows.length > limit, total: Number((total || {}).n) || 0 })
        },
        middlewares: ADMIN
    },
    {
        method: "get",
        path: "/admin/users/:id",
        callback: async (req, res) => {
            const user = (await query(`SELECT ${USER_COLUMNS} FROM users u WHERE u.ID = ? LIMIT 1`, [req.params.id]) || [])[0]
            if( !user ) return res.status(404).json({message: "Account not found"})
            const shops = await query(`SELECT s.ID, s.name, s.slug, s.status, m.role FROM shop_members m INNER JOIN shops s ON s.ID = m.shop_id
                                       WHERE m.user_id = ? ORDER BY FIELD(m.role, 'owner', 'manager', 'cashier'), s.name`, [user.ID])
            const log = await query(`SELECT a.ID, a.action, a.summary, a.date_created, au.username AS admin_username FROM admin_log a
                                     LEFT JOIN users au ON au.ID = a.admin_id WHERE a.entity = 'user' AND a.entity_id = ? ORDER BY a.date_created DESC LIMIT 20`, [user.ID])
            res.json({ user: toUser(user), shops: shops || [], log: (log || []).map(l => ({ ...l, ID: String(l.ID) })) })
        },
        middlewares: ADMIN
    },
    {
        /** { suspended: boolean, reason }. Suspending signs the account out everywhere. */
        method: "put",
        path: "/admin/users/:id/status",
        callback: async (req, res) => {
            const suspend = req.body.suspended === true
            const why = reason(req.body.reason)
            if( suspend && why.length < 3 ) return res.status(400).json({message: "Give a reason for the suspension"})
            const user = (await query(`SELECT ID, username, role FROM users WHERE ID = ?`, [req.params.id]) || [])[0]
            if( !user ) return res.status(404).json({message: "Account not found"})
            if( suspend && user.ID === req.user.ID ) return res.status(400).json({message: "You can't suspend your own account"})
            if( suspend && user.role === 'admin' ) return res.status(400).json({message: "Remove admin access first (install/make-admin.js --remove)"})
            await withTransaction(async (q) => {
                if( suspend ) {
                    await q(`UPDATE users SET suspended_at = CURRENT_TIMESTAMP(), suspended_reason = ? WHERE ID = ?`, [why, user.ID])
                    await q(`DELETE FROM user_sessions WHERE user_id = ?`, [user.ID])
                } else {
                    await q(`UPDATE users SET suspended_at = NULL, suspended_reason = NULL WHERE ID = ?`, [user.ID])
                }
            })
            adminLog(req, suspend ? 'user.suspended' : 'user.restored', 'user', user.ID, suspend ? `Suspended ${user.username}: ${why}` : `Restored ${user.username}`)
            const fresh = (await query(`SELECT ${USER_COLUMNS} FROM users u WHERE u.ID = ?`, [user.ID]) || [])[0]
            res.json({ message: suspend ? "Account suspended" : "Account restored", user: toUser(fresh) })
        },
        middlewares: ADMIN
    },
    {
        method: "get",
        path: "/admin/plans",
        callback: async (req, res) => {
            const counts = await query(`SELECT plan_code, COUNT(*) AS n FROM shops GROUP BY plan_code`) || []
            const assigned = Object.fromEntries(counts.map(c => [c.plan_code, Number(c.n)]))
            res.json((await getPlans(true)).map(p => ({ ...p, shops: assigned[p.code] || 0 })))
        },
        middlewares: ADMIN
    },
    {
        /** Create (POST /admin/plans with code) or edit (PUT /admin/plans/:code) a plan */
        method: "put",
        path: "/admin/plans/:code",
        callback: async (req, res) => savePlan(req, res, req.params.code, false),
        middlewares: ADMIN
    },
    {
        method: "post",
        path: "/admin/plans",
        callback: async (req, res) => savePlan(req, res, req.body.code, true),
        middlewares: ADMIN
    },
    {
        method: "get",
        path: "/admin/payments",
        callback: async (req, res) => {
            const { limit, offset } = page(req)
            const rows = await query(`SELECT p.ID, p.shop_id, p.plan_code, p.amount, p.days, p.method, p.status, p.period_end, p.note, p.paid_at, p.date_created,
                                             s.name AS shop_name FROM subscription_payments p INNER JOIN shops s ON s.ID = p.shop_id
                                      ORDER BY p.date_created DESC LIMIT ${limit + 1} OFFSET ${offset}`, [])
            if( !rows ) return res.status(500).json({message: "Could not load payments"})
            res.json({ items: rows.slice(0, limit).map(toPayment), has_more: rows.length > limit })
        },
        middlewares: ADMIN
    },
    {
        method: "get",
        path: "/admin/log",
        callback: async (req, res) => {
            const { limit, offset } = page(req)
            const rows = await query(`SELECT a.ID, a.action, a.entity, a.entity_id, a.summary, a.date_created, u.username AS admin_username
                                      FROM admin_log a LEFT JOIN users u ON u.ID = a.admin_id ORDER BY a.date_created DESC, a.ID DESC LIMIT ${limit + 1} OFFSET ${offset}`, [])
            if( !rows ) return res.status(500).json({message: "Could not load the log"})
            res.json({ items: rows.slice(0, limit).map(l => ({ ...l, ID: String(l.ID) })), has_more: rows.length > limit })
        },
        middlewares: ADMIN
    },
]

async function savePlan(req, res, code, creating) {
    const body = req.body || {}
    if( typeof code !== 'string' || !/^[a-z0-9_-]{2,20}$/.test(code) ) return res.status(400).json({message: "Plan code must be 2 to 20 lowercase letters, numbers, - or _"})
    const existing = await getPlan(code)
    if( creating && existing ) return res.status(400).json({message: "A plan with that code already exists"})
    if( !creating && !existing ) return res.status(404).json({message: "Plan not found"})

    const name = typeof body.name === 'string' ? body.name.trim().replace(/\s+/g, ' ') : (existing && existing.name)
    if( !name || name.length > 50 ) return res.status(400).json({message: "Plan name must be 1 to 50 characters"})
    const description = typeof body.description === 'string' ? body.description.trim().slice(0, 255) : (existing ? existing.description : '')
    const price = body.price === undefined ? (existing ? existing.price : 0) : Number(body.price)
    if( !Number.isFinite(price) || price < 0 || price > 1000000 ) return res.status(400).json({message: "Price must be 0 or more"})
    if( code === 'free' && price !== 0 ) return res.status(400).json({message: "The free plan must stay at ₱0 (it's what shops fall back to)"})
    const period = body.period_days === undefined ? (existing ? existing.period_days : 30) : Number(body.period_days)
    if( !Number.isInteger(period) || period < 1 || period > 366 ) return res.status(400).json({message: "Billing period must be 1 to 366 days"})
    const products = body.max_products === undefined ? { value: existing ? existing.max_products : null } : limitValue(body.max_products, 'Product limit')
    if( products.error ) return res.status(400).json({message: products.error})
    const staff = body.max_staff === undefined ? { value: existing ? existing.max_staff : null } : limitValue(body.max_staff, 'Staff limit')
    if( staff.error ) return res.status(400).json({message: staff.error})
    const flag = (key) => body[key] === undefined ? (existing ? existing[key] : false) : body[key] === true || body[key] === 1
    const sort = Number.isInteger(Number(body.sort)) ? Number(body.sort) : (existing ? existing.sort : 10)

    const values = [name, description || null, Math.round(price * 100) / 100, period, products.value, staff.value,
        flag('online_orders') ? 1 : 0, flag('online_payments') ? 1 : 0, flag('exports') ? 1 : 0, flag('loyalty') ? 1 : 0, sort]
    const result = creating
        ? await query(`INSERT INTO plans (name, description, price, period_days, max_products, max_staff, online_orders, online_payments, exports, loyalty, sort, code)
                       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [...values, code])
        : await query(`UPDATE plans SET name = ?, description = ?, price = ?, period_days = ?, max_products = ?, max_staff = ?,
                       online_orders = ?, online_payments = ?, exports = ?, loyalty = ?, sort = ? WHERE code = ?`, [...values, code])
    if( !result ) return res.status(500).json({message: "Could not save the plan"})
    clearPlanCache()
    adminLog(req, creating ? 'plan.created' : 'plan.updated', 'plan', code, `${creating ? 'Created' : 'Updated'} the ${name} plan`)
    res.status(creating ? 201 : 200).json({ message: creating ? "Plan created" : "Plan saved", plans: await getPlans(true) })
}
